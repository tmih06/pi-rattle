#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "quickjs.h"

typedef struct {
    JSRuntime *runtime;
    JSContext *ctx;
    JSValue handlers;
    JSValue actions;
    uint32_t handlers_len;
    uint32_t actions_len;
    uint64_t deadline;
} Extension;

typedef void (*receive_fn)(void *, const char *, size_t);

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int interrupted(JSRuntime *runtime, void *opaque) {
    (void)runtime;
    return now_ms() >= ((Extension *)opaque)->deadline;
}

static JSValue on(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    Extension *ext = JS_GetContextOpaque(ctx);
    if (argc != 2 || !JS_IsString(argv[0]) || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "expected event name and handler");
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    int supported = !strcmp(name, "session_start") || !strcmp(name, "session_shutdown");
    JS_FreeCString(ctx, name);
    if (!supported) return JS_ThrowTypeError(ctx, "unsupported extension event");
    JSValue handler = JS_NewArray(ctx);
    if (JS_SetPropertyUint32(ctx, handler, 0, JS_DupValue(ctx, argv[0])) < 0 ||
        JS_SetPropertyUint32(ctx, handler, 1, JS_DupValue(ctx, argv[1])) < 0) {
        JS_FreeValue(ctx, handler);
        return JS_EXCEPTION;
    }
    if (JS_SetPropertyUint32(ctx, ext->handlers, ext->handlers_len++, handler) < 0) return JS_EXCEPTION;
    return JS_UNDEFINED;
}

static JSValue append(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    Extension *ext = JS_GetContextOpaque(ctx);
    if (JS_IsUndefined(ext->actions)) return JS_ThrowTypeError(ctx, "no active session event");
    if (argc < 1 || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "expected custom entry type");
    JSValue draft = JS_NewObject(ctx);
    if (JS_SetPropertyStr(ctx, draft, "type", JS_NewString(ctx, "custom")) < 0 ||
        JS_SetPropertyStr(ctx, draft, "customType", JS_DupValue(ctx, argv[0])) < 0 ||
        (argc > 1 && JS_SetPropertyStr(ctx, draft, "data", JS_DupValue(ctx, argv[1])) < 0)) {
        JS_FreeValue(ctx, draft);
        return JS_EXCEPTION;
    }
    if (JS_SetPropertyUint32(ctx, ext->actions, ext->actions_len++, draft) < 0) return JS_EXCEPTION;
    return JS_UNDEFINED;
}

static int settle(Extension *ext, JSValue result) {
    JSContext *ctx = ext->ctx;
    int ok = !JS_IsException(result);
    while (ok && JS_IsJobPending(ext->runtime)) {
        JSContext *job_ctx;
        if (interrupted(ext->runtime, ext) || JS_ExecutePendingJob(ext->runtime, &job_ctx) < 0) ok = 0;
    }
    JSPromiseStateEnum state = ok ? JS_PromiseState(ctx, result) : JS_PROMISE_REJECTED;
    JS_FreeValue(ctx, result);
    return ok && (state == JS_PROMISE_NOT_A_PROMISE || state == JS_PROMISE_FULFILLED);
}

void pi_extension_free(Extension *ext) {
    if (!ext) return;
    JS_FreeValue(ext->ctx, ext->handlers);
    JS_FreeValue(ext->ctx, ext->actions);
    JS_FreeContext(ext->ctx);
    JS_FreeRuntime(ext->runtime);
    free(ext);
}

Extension *pi_extension_load(const char *source, size_t len) {
    Extension *ext = calloc(1, sizeof(*ext));
    if (!ext) return NULL;
    ext->runtime = JS_NewRuntime();
    if (!ext->runtime) { free(ext); return NULL; }
    JS_SetMemoryLimit(ext->runtime, 32 * 1024 * 1024);
    JS_SetMaxStackSize(ext->runtime, 512 * 1024);
    JS_SetInterruptHandler(ext->runtime, interrupted, ext);
    ext->ctx = JS_NewContext(ext->runtime);
    if (!ext->ctx) { JS_FreeRuntime(ext->runtime); free(ext); return NULL; }
    JSContext *ctx = ext->ctx;
    JS_SetContextOpaque(ctx, ext);
    ext->actions = JS_UNDEFINED;
    ext->handlers = JS_NewArray(ctx);
    ext->deadline = now_ms() + 1000;
    JSValue module = JS_Eval(ctx, source, len, "<extension>", JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(module)) goto fail;
    JSModuleDef *definition = JS_VALUE_GET_PTR(module);
    if (!settle(ext, JS_EvalFunction(ctx, module))) goto fail;
    JSValue ns = JS_GetModuleNamespace(ctx, definition);
    if (JS_IsException(ns)) goto fail;
    JSValue factory = JS_GetPropertyStr(ctx, ns, "default");
    JS_FreeValue(ctx, ns);
    JSValue api = JS_NewObject(ctx);
    int ready = JS_IsFunction(ctx, factory) && !JS_IsException(ext->handlers) &&
        JS_SetPropertyStr(ctx, api, "on", JS_NewCFunction(ctx, on, "on", 2)) >= 0 &&
        JS_SetPropertyStr(ctx, api, "appendEntry", JS_NewCFunction(ctx, append, "appendEntry", 2)) >= 0;
    int loaded = ready && settle(ext, JS_Call(ctx, factory, JS_UNDEFINED, 1, &api));
    JS_FreeValue(ctx, api);
    JS_FreeValue(ctx, factory);
    if (loaded) return ext;
fail:
    pi_extension_free(ext);
    return NULL;
}

int pi_extension_event(Extension *ext, const char *payload, size_t len, receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    ext->deadline = now_ms() + 1000;
    JSValue event = JS_ParseJSON(ctx, payload, len, "<event>");
    JSValue type = JS_GetPropertyStr(ctx, event, "type");
    JSValue args[] = { event, JS_NewObject(ctx) };
    ext->actions = JS_NewArray(ctx);
    ext->actions_len = 0;
    int ok = !JS_IsException(event) && !JS_IsException(ext->actions);
    const uint32_t count = ext->handlers_len;
    for (uint32_t i = 0; ok && i < count; i++) {
        JSValue handler = JS_GetPropertyUint32(ctx, ext->handlers, i);
        JSValue name = JS_GetPropertyUint32(ctx, handler, 0);
        if (JS_IsStrictEqual(ctx, name, type)) {
            JSValue callback = JS_GetPropertyUint32(ctx, handler, 1);
            ok = settle(ext, JS_Call(ctx, callback, JS_UNDEFINED, 2, args));
            JS_FreeValue(ctx, callback);
        }
        JS_FreeValue(ctx, handler);
        JS_FreeValue(ctx, name);
    }
    if (ok) {
        JSValue encoded = JS_JSONStringify(ctx, ext->actions, JS_UNDEFINED, JS_UNDEFINED);
        size_t size = 0;
        const char *record = JS_ToCStringLen(ctx, &size, encoded);
        ok = record && size <= 1024 * 1024;
        if (ok) receive(output, record, size);
        if (record) JS_FreeCString(ctx, record);
        JS_FreeValue(ctx, encoded);
    }
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    JS_FreeValue(ctx, type);
    JS_FreeValue(ctx, ext->actions);
    ext->actions = JS_UNDEFINED;
    if (!ok) JS_FreeValue(ctx, JS_GetException(ctx));
    return ok ? 0 : -1;
}
