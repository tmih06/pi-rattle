#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include "quickjs.h"
#include "libunicode.h"

typedef int (*thinking_fn)(const char *, size_t, const char *, size_t);
typedef void (*receive_fn)(void *, const char *, size_t);
typedef int (*cancel_fn)(void *);
typedef void (*script_call_fn)(void *, const char *, size_t, const char *, size_t, receive_fn, void *);
typedef void (*script_next_fn)(void *, receive_fn, void *);

typedef struct {
    JSRuntime *runtime;
    JSContext *ctx;
    JSValue handlers;
    JSValue actions;
    JSValue tools;
    JSValue commands;
    JSValue session_requests;
    uint32_t session_requests_len;
    uint32_t handlers_len;
    uint32_t actions_len;
    uint64_t deadline;
    thinking_fn thinking;
    JSValue bash_operations;
    receive_fn bash_chunk;
    cancel_fn bash_cancel;
    void *bash_host;
    uint32_t bash_generation;
} Extension;

#ifdef PI_WITH_EXTENSION_STRIPPER
extern const char pi_embedded_esbuild[], pi_embedded_esbuild_end[];
extern int32_t pi_executable_open(const char *, size_t);

int32_t pi_extension_stripper_open(void) {
    return pi_executable_open(pi_embedded_esbuild, (uintptr_t)pi_embedded_esbuild_end - (uintptr_t)pi_embedded_esbuild);
}
#endif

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
    int supported = !strcmp(name, "session_start") || !strcmp(name, "session_shutdown") ||
        !strcmp(name, "session_before_switch") || !strcmp(name, "session_before_fork") || !strcmp(name, "user_bash");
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

static JSValue register_tool(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "expected tool definition");
    Extension *ext = JS_GetContextOpaque(ctx);
    JSValue name = JS_GetPropertyStr(ctx, argv[0], "name");
    JSValue execute = JS_GetPropertyStr(ctx, argv[0], "execute");
    JSAtom key = JS_IsString(name) && JS_IsFunction(ctx, execute) ? JS_ValueToAtom(ctx, name) : JS_ATOM_NULL;
    JS_FreeValue(ctx, name);
    JS_FreeValue(ctx, execute);
    if (key == JS_ATOM_NULL) return JS_ThrowTypeError(ctx, "expected tool name and execute callback");
    int status = JS_DefinePropertyValue(ctx, ext->tools, key, JS_DupValue(ctx, argv[0]), JS_PROP_C_W_E);
    JS_FreeAtom(ctx, key);
    return status < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

static JSValue register_command(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc != 2 || !JS_IsString(argv[0]) || !JS_IsObject(argv[1]))
        return JS_ThrowTypeError(ctx, "expected command name and definition");
    JSValue handler = JS_GetPropertyStr(ctx, argv[1], "handler");
    if (!JS_IsFunction(ctx, handler)) {
        JS_FreeValue(ctx, handler);
        return JS_ThrowTypeError(ctx, "expected command handler");
    }
    JSAtom key = JS_ValueToAtom(ctx, argv[0]);
    if (key == JS_ATOM_NULL) { JS_FreeValue(ctx, handler); return JS_EXCEPTION; }
    Extension *ext = JS_GetContextOpaque(ctx);
    int status = JS_DefinePropertyValue(ctx, ext->commands, key, handler, JS_PROP_C_W_E);
    JS_FreeAtom(ctx, key);
    return status < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

static JSValue new_session(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    Extension *ext = JS_GetContextOpaque(ctx);
    if (JS_IsUndefined(ext->session_requests))
        return JS_ThrowTypeError(ctx, "no active extension command");
    JSValue request = JS_NewArray(ctx);
    if (JS_IsException(request)) return request;
    JSValue settle_functions[2];
    JSValue promise = JS_NewPromiseCapability(ctx, settle_functions);
    if (JS_IsException(promise)) { JS_FreeValue(ctx, request); return promise; }
    int status = JS_SetPropertyUint32(ctx, request, 0, settle_functions[0]);
    JS_FreeValue(ctx, settle_functions[1]);
    if (status >= 0) status = JS_SetPropertyUint32(ctx, request, 1, argc ? JS_DupValue(ctx, argv[0]) : JS_NULL);
    if (status >= 0) status = JS_SetPropertyUint32(ctx, ext->session_requests, ext->session_requests_len++, request);
    else JS_FreeValue(ctx, request);
    if (status < 0) { JS_FreeValue(ctx, promise); return JS_EXCEPTION; }
    return promise;
}

static JSPromiseStateEnum drain(Extension *ext, JSValue result) {
    JSContext *ctx = ext->ctx;
    int ok = !JS_IsException(result);
    while (ok && JS_IsJobPending(ext->runtime)) {
        JSContext *job_ctx;
        if (interrupted(ext->runtime, ext) || JS_ExecutePendingJob(ext->runtime, &job_ctx) < 0) ok = 0;
    }
    return ok ? JS_PromiseState(ctx, result) : JS_PROMISE_REJECTED;
}

static int settle(Extension *ext, JSValue result) {
    JSPromiseStateEnum state = drain(ext, result);
    JSContext *ctx = ext->ctx;
    JS_FreeValue(ctx, result);
    return state == JS_PROMISE_NOT_A_PROMISE || state == JS_PROMISE_FULFILLED;
}

static JSValue clamp_thinking(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc < 2 || !JS_IsObject(argv[0]) || !JS_IsString(argv[1]))
        return JS_ThrowTypeError(ctx, "expected model and thinking level");
    static const char *levels[] = {"off", "minimal", "low", "medium", "high", "xhigh", "max"};
    Extension *ext = JS_GetContextOpaque(ctx);
    JSValue encoded = JS_JSONStringify(ctx, argv[0], JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(encoded)) return encoded;
    size_t model_size, level_size;
    const char *model = JS_ToCStringLen(ctx, &model_size, encoded);
    const char *level = JS_ToCStringLen(ctx, &level_size, argv[1]);
    int selected = model && level ? ext->thinking(model, model_size, level, level_size) : -1;
    if (model) JS_FreeCString(ctx, model);
    if (level) JS_FreeCString(ctx, level);
    JS_FreeValue(ctx, encoded);
    if (selected < 0 || selected >= (int)(sizeof(levels) / sizeof(levels[0])))
        return JS_ThrowTypeError(ctx, "invalid model or thinking level");
    return JS_NewString(ctx, levels[selected]);
}

static const char models_module[] = "@earendil-works/pi-ai/models";

static char *normalize_module(JSContext *ctx, const char *base, const char *name, void *opaque) {
    (void)base;
    (void)opaque;
    return js_strdup(ctx, !strcmp(name, "@mariozechner/pi-ai/models") ? models_module : name);
}

static int init_models_module(JSContext *ctx, JSModuleDef *module) {
    return JS_SetModuleExport(ctx, module, "clampThinkingLevel", JS_NewCFunction(ctx, clamp_thinking, "clampThinkingLevel", 2));
}

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque) {
    (void)opaque;
    if (strcmp(name, models_module)) {
        JS_ThrowReferenceError(ctx, "cannot load extension module '%s'", name);
        return NULL;
    }
    JSModuleDef *module = JS_NewCModule(ctx, name, init_models_module);
    if (!module || JS_AddModuleExport(ctx, module, "clampThinkingLevel") < 0) return NULL;
    return module;
}

void pi_extension_free(Extension *ext) {
    if (!ext) return;
    JS_FreeValue(ext->ctx, ext->handlers);
    JS_FreeValue(ext->ctx, ext->actions);
    JS_FreeValue(ext->ctx, ext->tools);
    JS_FreeValue(ext->ctx, ext->commands);
    JS_FreeValue(ext->ctx, ext->session_requests);
    JS_FreeValue(ext->ctx, ext->bash_operations);
    JS_FreeContext(ext->ctx);
    JS_FreeRuntime(ext->runtime);
    free(ext);
}

Extension *pi_extension_load(const char *source, size_t len, thinking_fn thinking) {
    Extension *ext = calloc(1, sizeof(*ext));
    if (!ext) return NULL;
    ext->runtime = JS_NewRuntime();
    if (!ext->runtime) { free(ext); return NULL; }
    JS_SetMemoryLimit(ext->runtime, 32 * 1024 * 1024);
    JS_SetMaxStackSize(ext->runtime, 512 * 1024);
    JS_SetInterruptHandler(ext->runtime, interrupted, ext);
    JS_SetModuleLoaderFunc(ext->runtime, normalize_module, load_module, NULL);
    ext->thinking = thinking;
    ext->ctx = JS_NewContext(ext->runtime);
    if (!ext->ctx) { JS_FreeRuntime(ext->runtime); free(ext); return NULL; }
    JSContext *ctx = ext->ctx;
    JS_SetContextOpaque(ctx, ext);
    ext->actions = JS_UNDEFINED;
    ext->handlers = JS_NewArray(ctx);
    ext->tools = JS_NewObjectProto(ctx, JS_NULL);
    ext->commands = JS_NewObjectProto(ctx, JS_NULL);
    ext->session_requests = JS_UNDEFINED;
    ext->bash_operations = JS_UNDEFINED;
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
    int ready = JS_IsFunction(ctx, factory) && !JS_IsException(ext->handlers) && !JS_IsException(ext->tools) && !JS_IsException(ext->commands) &&
        JS_SetPropertyStr(ctx, api, "on", JS_NewCFunction(ctx, on, "on", 2)) >= 0 &&
        JS_SetPropertyStr(ctx, api, "appendEntry", JS_NewCFunction(ctx, append, "appendEntry", 2)) >= 0 &&
        JS_SetPropertyStr(ctx, api, "registerTool", JS_NewCFunction(ctx, register_tool, "registerTool", 1)) >= 0 &&
        JS_SetPropertyStr(ctx, api, "registerCommand", JS_NewCFunction(ctx, register_command, "registerCommand", 2)) >= 0;
    int loaded = ready && settle(ext, JS_Call(ctx, factory, JS_UNDEFINED, 1, &api));
    JS_FreeValue(ctx, api);
    JS_FreeValue(ctx, factory);
    if (loaded) return ext;
fail:
    pi_extension_free(ext);
    return NULL;
}

static int receive_json(JSContext *ctx, JSValue value, receive_fn receive, void *output);

int pi_extension_event(Extension *ext, const char *payload, size_t len, receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    ext->deadline = now_ms() + 1000;
    JSValue event = JS_ParseJSON(ctx, payload, len, "<event>");
    JSValue type = JS_GetPropertyStr(ctx, event, "type");
    const char *kind = JS_ToCString(ctx, type);
    int cancellable = kind && (!strcmp(kind, "session_before_switch") || !strcmp(kind, "session_before_fork"));
    int bash = kind && !strcmp(kind, "user_bash");
    /* Session cleanup is never cut short; a lost terminal bounds it (pi_terminal_bound_exit). */
    if (kind && !strcmp(kind, "session_shutdown")) ext->deadline = UINT64_MAX;
    if (kind) JS_FreeCString(ctx, kind);
    JSValue args[] = { event, JS_NewObject(ctx) };
    ext->actions = JS_NewArray(ctx);
    ext->actions_len = 0;
    int ok = !JS_IsException(event) && !JS_IsException(ext->actions);
    int cancelled = 0;
    JSValue decision = JS_UNDEFINED;
    JSValue error = JS_UNDEFINED;
    const uint32_t count = ext->handlers_len;
    for (uint32_t i = 0; ok && !cancelled && JS_IsUndefined(decision) && i < count; i++) {
        JSValue handler = JS_GetPropertyUint32(ctx, ext->handlers, i);
        JSValue name = JS_GetPropertyUint32(ctx, handler, 0);
        if (JS_IsStrictEqual(ctx, name, type)) {
            JSValue callback = JS_GetPropertyUint32(ctx, handler, 1);
            JSValue result = JS_Call(ctx, callback, JS_UNDEFINED, 2, args);
            JSPromiseStateEnum state = drain(ext, result);
            ok = state == JS_PROMISE_NOT_A_PROMISE || state == JS_PROMISE_FULFILLED;
            if (bash) {
                if (ok) decision = state == JS_PROMISE_FULFILLED ? JS_PromiseResult(ctx, result) : JS_DupValue(ctx, result);
                else if (JS_IsException(result)) error = JS_GetException(ctx);
                else if (JS_PromiseState(ctx, result) == JS_PROMISE_REJECTED) error = JS_PromiseResult(ctx, result);
            }
            if (ok && cancellable) {
                JSValue value = state == JS_PROMISE_FULFILLED ? JS_PromiseResult(ctx, result) : JS_DupValue(ctx, result);
                if (JS_IsObject(value)) {
                    JSValue cancel = JS_GetPropertyStr(ctx, value, "cancel");
                    ok = !JS_IsException(cancel);
                    cancelled = JS_IsStrictEqual(ctx, cancel, JS_TRUE);
                    JS_FreeValue(ctx, cancel);
                }
                JS_FreeValue(ctx, value);
            }
            JS_FreeValue(ctx, result);
            JS_FreeValue(ctx, callback);
        }
        JS_FreeValue(ctx, handler);
        JS_FreeValue(ctx, name);
    }
    if (bash) {
        JS_FreeValue(ctx, ext->bash_operations);
        ext->bash_operations = JS_UNDEFINED;
        JSValue reply = JS_NewObject(ctx);
        if (ok) {
            if (JS_IsObject(decision)) {
                JSValue operations = JS_GetPropertyStr(ctx, decision, "operations");
                JSValue result = JS_GetPropertyStr(ctx, decision, "result");
                JSValue exec = JS_IsObject(operations) ? JS_GetPropertyStr(ctx, operations, "exec") : JS_UNDEFINED;
                if (JS_IsUndefined(result) && JS_IsFunction(ctx, exec)) {
                    ext->bash_operations = JS_DupValue(ctx, operations);
                    JS_SetPropertyStr(ctx, reply, "hasOperations", JS_TRUE);
                } else {
                    JS_SetPropertyStr(ctx, reply, "decision", JS_DupValue(ctx, decision));
                }
                JS_FreeValue(ctx, operations);
                JS_FreeValue(ctx, result);
                JS_FreeValue(ctx, exec);
            } else {
                JS_SetPropertyStr(ctx, reply, "decision", JS_DupValue(ctx, decision));
            }
            JS_SetPropertyStr(ctx, reply, "actions", JS_DupValue(ctx, ext->actions));
        } else {
            JSValue message = JS_IsObject(error) ? JS_GetPropertyStr(ctx, error, "message") : JS_DupValue(ctx, error);
            JS_SetPropertyStr(ctx, reply, "error", JS_IsUndefined(message)
                ? JS_NewString(ctx, "Extension event handler failed") : JS_ToString(ctx, message));
            JS_FreeValue(ctx, message);
        }
        ok = receive_json(ctx, reply, receive, output) == 0;
        JS_FreeValue(ctx, reply);
    } else if (ok) {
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
    JS_FreeValue(ctx, decision);
    JS_FreeValue(ctx, error);
    JS_FreeValue(ctx, ext->actions);
    ext->actions = JS_UNDEFINED;
    if (!ok) JS_FreeValue(ctx, JS_GetException(ctx));
    return ok ? cancelled : -1;
}

static int receive_json(JSContext *ctx, JSValue value, receive_fn receive, void *output) {
    JSValue encoded = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
    size_t size = 0;
    const char *record = JS_ToCStringLen(ctx, &size, encoded);
    int ok = JS_IsString(encoded) && record && size <= 1024 * 1024;
    if (ok) receive(output, record, size);
    if (record) JS_FreeCString(ctx, record);
    JS_FreeValue(ctx, encoded);
    return ok ? 0 : -1;
}

static int bash_callback_active(JSContext *ctx, Extension *ext, JSValue generation) {
    uint32_t id;
    return ext->bash_host && JS_ToUint32(ctx, &id, generation) == 0 && id == ext->bash_generation;
}

static JSValue bash_on_data(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv,
                            int magic, JSValue *data) {
    (void)self;
    (void)magic;
    Extension *ext = JS_GetContextOpaque(ctx);
    if (!bash_callback_active(ctx, ext, data[0])) return JS_UNDEFINED;
    if (!argc) return JS_ThrowTypeError(ctx, "expected Bash output bytes");
    size_t offset, size, length;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &size, NULL);
    if (JS_IsException(buffer)) return JS_EXCEPTION;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, buffer);
    if (bytes && offset <= length && size <= length - offset)
        ext->bash_chunk(ext->bash_host, (const char *)bytes + offset, size);
    JS_FreeValue(ctx, buffer);
    return JS_UNDEFINED;
}

static JSValue bash_aborted(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv,
                            int magic, JSValue *data) {
    (void)self;
    (void)argc;
    (void)argv;
    (void)magic;
    Extension *ext = JS_GetContextOpaque(ctx);
    return JS_NewBool(ctx, bash_callback_active(ctx, ext, data[0]) && ext->bash_cancel(ext->bash_host));
}

int pi_extension_bash(Extension *ext, const char *command, size_t command_size, const char *cwd,
                      size_t cwd_size, receive_fn chunk, cancel_fn cancel, void *host,
                      receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    JSValue operations = ext->bash_operations;
    ext->bash_operations = JS_UNDEFINED;
    ext->deadline = now_ms() + 1000;
    ext->bash_chunk = chunk;
    ext->bash_cancel = cancel;
    ext->bash_host = host;
    JSValue generation = JS_NewUint32(ctx, ++ext->bash_generation);
    JSValue options = JS_NewObject(ctx);
    JSValue signal = JS_NewObject(ctx);
    JSAtom aborted = JS_NewAtom(ctx, "aborted");
    JS_DefinePropertyGetSet(ctx, signal, aborted, JS_NewCFunctionData(ctx, bash_aborted, 0, 0, 1, &generation),
                           JS_UNDEFINED, JS_PROP_ENUMERABLE);
    JS_FreeAtom(ctx, aborted);
    JS_SetPropertyStr(ctx, options, "signal", signal);
    JS_SetPropertyStr(ctx, options, "onData", JS_NewCFunctionData(ctx, bash_on_data, 1, 0, 1, &generation));
    JS_FreeValue(ctx, generation);
    JSValue args[] = {JS_NewStringLen(ctx, command, command_size), JS_NewStringLen(ctx, cwd, cwd_size), options};
    JSValue fn = JS_GetPropertyStr(ctx, operations, "exec");
    JSValue result = JS_Call(ctx, fn, operations, 3, args);
    JSPromiseStateEnum state = drain(ext, result);
    int status = -1;
    if (state == JS_PROMISE_FULFILLED || state == JS_PROMISE_NOT_A_PROMISE) {
        JSValue value = state == JS_PROMISE_FULFILLED ? JS_PromiseResult(ctx, result) : JS_DupValue(ctx, result);
        status = receive_json(ctx, value, receive, output);
        JS_FreeValue(ctx, value);
    } else {
        JSValue error = JS_IsException(result) ? JS_GetException(ctx)
            : JS_PromiseState(ctx, result) == JS_PROMISE_REJECTED ? JS_PromiseResult(ctx, result) : JS_UNDEFINED;
        if (!JS_IsUndefined(error)) {
            JSValue reply = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, reply, "error", JS_ToString(ctx, error));
            status = receive_json(ctx, reply, receive, output);
            JS_FreeValue(ctx, reply);
        }
        JS_FreeValue(ctx, error);
    }
    ext->bash_host = NULL;
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, operations);
    for (size_t i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    if (status < 0) JS_FreeValue(ctx, JS_GetException(ctx));
    return status;
}

typedef int (*replace_session_fn)(void *, const char *, size_t);

int pi_extension_command(Extension *ext, const char *name, const char *arguments,
                         replace_session_fn replace, void *host) {
    JSContext *ctx = ext->ctx;
    JSValue fn = JS_GetPropertyStr(ctx, ext->commands, name);
    if (JS_IsUndefined(fn)) return 1;
    ext->deadline = now_ms() + 1000;
    uint64_t deadline = ext->deadline;
    ext->session_requests = JS_NewArray(ctx);
    ext->session_requests_len = 0;
    JSValue args[] = { JS_NewString(ctx, arguments), JS_NewObject(ctx) };
    int ok = !JS_IsException(ext->session_requests) && !JS_IsException(args[0]) &&
        JS_SetPropertyStr(ctx, args[1], "newSession", JS_NewCFunction(ctx, new_session, "newSession", 1)) >= 0;
    JSValue result = ok ? JS_Call(ctx, fn, JS_UNDEFINED, 2, args) : JS_EXCEPTION;
    uint32_t processed = 0;
    while (!JS_IsException(result)) {
        if (interrupted(ext->runtime, ext)) break;
        if (processed < ext->session_requests_len) {
            JSValue request = JS_GetPropertyUint32(ctx, ext->session_requests, processed++);
            JSValue resolve = JS_GetPropertyUint32(ctx, request, 0);
            JSValue options = JS_GetPropertyUint32(ctx, request, 1);
            JSValue encoded = JS_JSONStringify(ctx, options, JS_UNDEFINED, JS_UNDEFINED);
            size_t length = 0;
            const char *bytes = JS_ToCStringLen(ctx, &length, encoded);
            int status = bytes && length <= 1024 * 1024 ? replace(host, bytes, length) : -1;
            ext->deadline = deadline;
            if (bytes) JS_FreeCString(ctx, bytes);
            JS_FreeValue(ctx, encoded);
            JS_FreeValue(ctx, options);
            JS_FreeValue(ctx, request);
            JSValue reply = JS_NewObject(ctx);
            if (status >= 0 && JS_SetPropertyStr(ctx, reply, "cancelled", JS_NewBool(ctx, status)) >= 0) {
                JSValue resolved = JS_Call(ctx, resolve, JS_UNDEFINED, 1, &reply);
                if (JS_IsException(resolved)) status = -1;
                JS_FreeValue(ctx, resolved);
            } else status = -1;
            JS_FreeValue(ctx, reply);
            JS_FreeValue(ctx, resolve);
            if (status < 0) break;
        } else if (JS_IsJobPending(ext->runtime)) {
            JSContext *job_ctx;
            if (JS_ExecutePendingJob(ext->runtime, &job_ctx) < 0) break;
        } else {
            JSPromiseStateEnum state = JS_PromiseState(ctx, result);
            ok = state == JS_PROMISE_FULFILLED || state == JS_PROMISE_NOT_A_PROMISE;
            goto done;
        }
    }
    ok = 0;
done:
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, ext->session_requests);
    ext->session_requests = JS_UNDEFINED;
    if (!ok) JS_FreeValue(ctx, JS_GetException(ctx));
    return ok ? 0 : -1;
}

int pi_extension_tools(Extension *ext, receive_fn receive, void *output) {
    ext->deadline = now_ms() + 1000;
    return receive_json(ext->ctx, ext->tools, receive, output);
}

/* Runs the tool `name`, or without an `id` only its prepareArguments. Returns 1 when there is none and 2 with the
   message of an error that it throws. */
int pi_extension_tool(Extension *ext, const char *name, const char *id, const char *payload,
                      size_t len, receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    ext->deadline = now_ms() + 1000;
    JSValue tool = JS_GetPropertyStr(ctx, ext->tools, name);
    if (JS_IsUndefined(tool)) return 1;
    JSValue fn = JS_GetPropertyStr(ctx, tool, id ? "execute" : "prepareArguments");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, tool);
        return 1;
    }
    JSValue args[] = { id ? JS_NewString(ctx, id) : JS_UNDEFINED, JS_ParseJSON(ctx, payload, len, "<tool arguments>") };
    JSValue result = id ? JS_Call(ctx, fn, tool, 2, args) : JS_Call(ctx, fn, tool, 1, args + 1);
    JSPromiseStateEnum state = id ? drain(ext, result) : JS_PROMISE_NOT_A_PROMISE;
    int status = -1;
    int threw = JS_IsException(result) || (state == JS_PROMISE_REJECTED && JS_PromiseState(ctx, result) == state);
    if (threw) {
        JSValue error = JS_IsException(result) ? JS_GetException(ctx) : JS_PromiseResult(ctx, result);
        JSValue message = JS_IsError(error) ? JS_GetPropertyStr(ctx, error, "message") : JS_ToString(ctx, error);
        size_t size;
        const char *text = JS_ToCStringLen(ctx, &size, message);
        if (text) {
            receive(output, text, size);
            JS_FreeCString(ctx, text);
            status = 2;
        }
        JS_FreeValue(ctx, message);
        JS_FreeValue(ctx, error);
    } else if (state == JS_PROMISE_FULFILLED || state == JS_PROMISE_NOT_A_PROMISE) {
        JSValue value = state == JS_PROMISE_FULFILLED ? JS_PromiseResult(ctx, result) : JS_DupValue(ctx, result);
        status = receive_json(ctx, value, receive, output);
        JS_FreeValue(ctx, value);
    }
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, tool);
    if (status < 0) JS_FreeValue(ctx, JS_GetException(ctx));
    return status;
}

typedef struct {
    JSValue values;
    JSValue changes;
    uint32_t count;
    JSValue text;
    JSValue console;
    JSValue images;
    uint32_t text_count;
    uint32_t console_count;
    uint32_t image_count;
    size_t output_bytes;
    int overflow;
    script_call_fn call;
    script_next_fn next;
    void *host;
    Extension *execution;
    JSValue waiting;
    uint32_t waiting_count;
    int unlimited;
    int exited;
} ScriptStore;

typedef struct { JSContext *ctx; JSValue value; } ScriptReply;

/* Image references of models.generateImages() travel as call arguments. */
#define SCRIPT_CALL_LIMIT (32 * 1024 * 1024)
/* Milliseconds a script without `timeout_ms` may run itself. */
#define SCRIPT_RUN_LIMIT 60000

static void script_call_reply(void *opaque, const char *bytes, size_t size) {
    ScriptReply *reply = opaque;
    reply->value = JS_ParseJSON(reply->ctx, bytes, size, "<tool result>");
}

/* Resolves or rejects a call's promise with the host's {"value"} or {"error"} reply. */
static void script_settle(JSContext *ctx, JSValueConst resolve, JSValueConst reject, JSValueConst reply) {
    JSValue error = JS_GetPropertyStr(ctx, reply, "error");
    JSValue value;
    int failed = !JS_IsUndefined(error);
    if (failed) {
        value = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, value, "message", error);
    } else {
        value = JS_GetPropertyStr(ctx, reply, "value");
    }
    JSValue done = JS_Call(ctx, failed ? reject : resolve, JS_UNDEFINED, 1, &value);
    if (JS_IsException(done)) JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, done);
    JS_FreeValue(ctx, value);
}

/* A script without a timeout is only limited by the time it runs itself, not by the calls it waits for. */
static void script_waited(ScriptStore *store, uint64_t started) {
    if (store->unlimited) store->execution->deadline += now_ms() - started;
}

static JSValue script_call(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv,
                           int magic, JSValue *data) {
    (void)self;
    ScriptStore *store = JS_GetContextOpaque(ctx);
    JSValue functions[2];
    JSValue promise = JS_NewPromiseCapability(ctx, functions);
    if (JS_IsException(promise)) return promise;
    size_t name_size = 0, args_size = 0;
    const char *name = JS_ToCStringLen(ctx, &name_size, data[0]);
    JSValue input = argc ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    if (magic) {
        JS_FreeValue(ctx, input);
        input = JS_NewArray(ctx);
        for (int i = 0; i < argc; i++) JS_SetPropertyUint32(ctx, input, i, JS_DupValue(ctx, argv[i]));
    }
    JSValue args = JS_JSONStringify(ctx, input, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, input);
    const char *bytes = JS_IsString(args) ? JS_ToCStringLen(ctx, &args_size, args) : NULL;
    ScriptReply reply = {ctx, JS_UNDEFINED};
    if (name && bytes && args_size <= SCRIPT_CALL_LIMIT) {
        uint64_t started = now_ms();
        store->call(store->host, name, name_size, bytes, args_size, script_call_reply, &reply);
        script_waited(store, started);
    }
    if (name) JS_FreeCString(ctx, name);
    if (bytes) JS_FreeCString(ctx, bytes);
    if (JS_IsException(args) || JS_IsException(reply.value) || !JS_IsObject(reply.value)) {
        JSValue thrown = JS_HasException(ctx) ? JS_GetException(ctx) : JS_UNDEFINED;
        if (JS_IsUndefined(thrown)) {
            JS_ThrowTypeError(ctx, "Invalid tool call");
            thrown = JS_GetException(ctx);
        }
        JS_FreeValue(ctx, JS_Call(ctx, functions[1], JS_UNDEFINED, 1, &thrown));
        JS_FreeValue(ctx, thrown);
    } else {
        JSValue pending = JS_GetPropertyStr(ctx, reply.value, "pending");
        uint32_t index = 0;
        if (JS_IsNumber(pending) && JS_ToUint32(ctx, &index, pending) == 0) {
            JSValue waiting = JS_NewArray(ctx);
            JS_SetPropertyUint32(ctx, waiting, 0, JS_DupValue(ctx, functions[0]));
            JS_SetPropertyUint32(ctx, waiting, 1, JS_DupValue(ctx, functions[1]));
            if (JS_SetPropertyUint32(ctx, store->waiting, index, waiting) >= 0) store->waiting_count++;
        } else {
            script_settle(ctx, functions[0], functions[1], reply.value);
        }
        JS_FreeValue(ctx, pending);
    }
    JS_FreeValue(ctx, args);
    JS_FreeValue(ctx, reply.value);
    JS_FreeValue(ctx, functions[0]);
    JS_FreeValue(ctx, functions[1]);
    return promise;
}

/* Waits for one of the calls the script has in flight and settles its promise. */
static int script_next(JSContext *ctx, ScriptStore *store) {
    ScriptReply reply = {ctx, JS_UNDEFINED};
    uint64_t started = now_ms();
    store->next(store->host, script_call_reply, &reply);
    script_waited(store, started);
    uint32_t index = 0;
    JSValue call = JS_IsObject(reply.value) ? JS_GetPropertyStr(ctx, reply.value, "call") : JS_UNDEFINED;
    int found = JS_IsNumber(call) && JS_ToUint32(ctx, &index, call) == 0;
    JS_FreeValue(ctx, call);
    if (found) {
        store->waiting_count--;
        JSValue waiting = JS_GetPropertyUint32(ctx, store->waiting, index);
        JSValue resolve = JS_GetPropertyUint32(ctx, waiting, 0);
        JSValue reject = JS_GetPropertyUint32(ctx, waiting, 1);
        script_settle(ctx, resolve, reject, reply.value);
        JS_FreeValue(ctx, resolve);
        JS_FreeValue(ctx, reject);
        JS_FreeValue(ctx, waiting);
        JS_SetPropertyUint32(ctx, store->waiting, index, JS_UNDEFINED);
    }
    JS_FreeValue(ctx, reply.value);
    return found;
}

static JSValue script_exit(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    (void)argc;
    (void)argv;
    ScriptStore *store = JS_GetContextOpaque(ctx);
    store->exited = 1;
    JS_ThrowInternalError(ctx, "exit");
    JSValue error = JS_GetException(ctx);
    JS_SetUncatchableError(ctx, error);
    return JS_Throw(ctx, error);
}

static JSPromiseStateEnum script_drain(JSContext *ctx, ScriptStore *store, JSValueConst result) {
    Extension *execution = store->execution;
    for (;;) {
        if (store->exited) return JS_PROMISE_FULFILLED;
        if (JS_IsException(result)) return JS_PROMISE_REJECTED;
        while (!store->exited && JS_IsJobPending(execution->runtime)) {
            JSContext *job;
            if (interrupted(execution->runtime, execution)) return JS_PROMISE_REJECTED;
            if (JS_ExecutePendingJob(execution->runtime, &job) < 0 && !store->exited) return JS_PROMISE_REJECTED;
        }
        if (store->exited) continue;
        JSPromiseStateEnum state = JS_PromiseState(ctx, result);
        if (state != JS_PROMISE_PENDING || !store->waiting_count) return state;
        if (interrupted(execution->runtime, execution) || !script_next(ctx, store)) return JS_PROMISE_REJECTED;
    }
}

static JSValue script_output(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int console) {
    (void)self;
    ScriptStore *store = JS_GetContextOpaque(ctx);
    if (store->overflow) return JS_ThrowRangeError(ctx, "Script output exceeded its limits");
    JSValue line = console ? JS_NewArray(ctx) : JS_UNDEFINED;
    if (JS_IsException(line)) return line;
    for (int i = 0; i < (console ? argc : 1); i++) {
        JSValueConst value = i < argc ? argv[i] : JS_UNDEFINED;
        JSValue part = JS_IsObject(value) ? JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED) : JS_UNDEFINED;
        if (console && JS_IsException(part)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            part = JS_UNDEFINED;
        }
        if (JS_IsUndefined(part)) part = JS_ToString(ctx, value);
        if (JS_IsException(part)) { JS_FreeValue(ctx, line); return part; }
        size_t length;
        const char *bytes = JS_ToCStringLen(ctx, &length, part);
        if (!bytes) { JS_FreeValue(ctx, part); JS_FreeValue(ctx, line); return JS_EXCEPTION; }
        JS_FreeCString(ctx, bytes);
        length += i != 0;
        if (length > 1024 * 1024 - store->output_bytes) {
            store->overflow = 1;
            JS_FreeValue(ctx, part);
            JS_FreeValue(ctx, line);
            return JS_ThrowRangeError(ctx, "Script output exceeded its limits");
        }
        store->output_bytes += length;
        if (!console) line = part;
        else if (JS_SetPropertyUint32(ctx, line, (uint32_t)i, part) < 0) {
            JS_FreeValue(ctx, line);
            return JS_EXCEPTION;
        }
    }
    if (store->text_count + store->console_count + store->image_count >= 100000) {
        store->overflow = 1;
        JS_FreeValue(ctx, line);
        return JS_ThrowRangeError(ctx, "Script output exceeded its limits");
    }
    int status = console ? JS_SetPropertyUint32(ctx, store->console, store->console_count++, line)
        : JS_SetPropertyUint32(ctx, store->text, store->text_count++, line);
    return status < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

static JSValue script_image(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    ScriptStore *store = JS_GetContextOpaque(ctx);
    JSValue value = argc ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    int block = 0;
    if (JS_IsObject(value) && !JS_IsArray(value)) {
        JSValue property = JS_GetPropertyStr(ctx, value, "image_url");
        if (JS_IsUndefined(property)) {
            JSValue type = JS_GetPropertyStr(ctx, value, "type");
            const char *name = JS_IsString(type) ? JS_ToCString(ctx, type) : NULL;
            block = name && !strcmp(name, "image");
            if (name) JS_FreeCString(ctx, name);
            JS_FreeValue(ctx, type);
            if (block) property = JS_GetPropertyStr(ctx, value, "data");
        }
        JS_FreeValue(ctx, value);
        value = property;
    }
    size_t length;
    const char *url = JS_IsString(value) ? JS_ToCStringLen(ctx, &length, value) : NULL;
    JS_FreeValue(ctx, value);
    if (!url) return JS_ThrowTypeError(ctx, "image expects an image URL or image block");
    const char *error = "invalid image output. Pass a base64 data URI instead";
    const char *data = url;
    JSValue result = JS_EXCEPTION;
    char *clean = NULL;
    if (!strncasecmp(url, "data:", 5)) {
        const char *comma = strchr(url + 5, ',');
        if (!comma) goto end;
        const char *part = url + 5;
        int base64 = 0;
        while ((part = memchr(part, ';', (size_t)(comma - part)))) {
            part++;
            if (comma - part >= 6 && !strncasecmp(part, "base64", 6) &&
                (part + 6 == comma || part[6] == ';')) base64 = 1;
        }
        if (!base64) goto end;
        data = comma + 1;
    } else if (!block) {
        if (!strncasecmp(url, "http:", 5) || !strncasecmp(url, "https:", 6))
            error = "remote image URLs are not supported in tool outputs. Pass a base64 data URI instead";
        goto end;
    }
    size_t remaining = length - (size_t)(data - url);
    clean = malloc(remaining + 1);
    if (!clean) { error = "Could not allocate image output"; goto end; }
    size_t n = 0, padding = 0;
    error = "invalid image output. The image data is not valid base64 (truncated or corrupted?)";
    for (size_t i = 0; i < remaining; i++) {
        unsigned char c = data[i];
        if (isspace(c)) continue;
        if (c == '=') { if (++padding > 2) goto end; }
        else if (padding || !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
            (c >= '0' && c <= '9') || c == '+' || c == '/')) goto end;
        clean[n++] = (char)c;
    }
    if (!n || n % 4) goto end;
    clean[n] = 0;
    const char *mime = n >= 10 && !memcmp(clean, "iVBORw0KGg", 10) ? "image/png" :
        n >= 5 && !memcmp(clean, "/9j/", 4) && clean[4] != '9' ? "image/jpeg" :
        n >= 8 && !memcmp(clean, "R0lGOD", 6) && (clean[6] == 'd' || clean[6] == 'l') && clean[7] == 'h' ? "image/gif" :
        n >= 16 && !memcmp(clean, "UklG", 4) && !memcmp(clean + 12, "RUJQ", 4) ? "image/webp" : NULL;
    error = "invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image";
    if (!mime) goto end;
    if (store->overflow || n > 1024 * 1024 - store->output_bytes ||
        store->text_count + store->console_count + store->image_count >= 100000) {
        store->overflow = 1;
        error = "Script output exceeded its limits";
        goto end;
    }
    store->output_bytes += n;
    error = NULL;
    JSValue image = JS_NewObject(ctx);
    if (JS_IsException(image)) goto end;
    if (JS_SetPropertyStr(ctx, image, "data", JS_NewStringLen(ctx, clean, n)) < 0 ||
        JS_SetPropertyStr(ctx, image, "mimeType", JS_NewString(ctx, mime)) < 0 ||
        JS_SetPropertyStr(ctx, image, "afterText", JS_NewUint32(ctx, store->text_count)) < 0) {
        JS_FreeValue(ctx, image);
        goto end;
    }
    if (JS_SetPropertyUint32(ctx, store->images, store->image_count++, image) >= 0) result = JS_UNDEFINED;
end:
    free(clean);
    JS_FreeCString(ctx, url);
    return error ? JS_ThrowTypeError(ctx, "%s", error) : result;
}

static JSValue script_load(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (!argc || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "Expected store key");
    JSAtom key = JS_ValueToAtom(ctx, argv[0]);
    if (key == JS_ATOM_NULL) return JS_EXCEPTION;
    ScriptStore *store = JS_GetContextOpaque(ctx);
    JSValue value = JS_GetProperty(ctx, store->values, key);
    JS_FreeAtom(ctx, key);
    if (JS_IsUndefined(value) || JS_IsException(value)) return value;
    size_t size = 0;
    const char *json = JS_ToCStringLen(ctx, &size, value);
    JS_FreeValue(ctx, value);
    if (!json) return JS_EXCEPTION;
    JSValue result = JS_ParseJSON(ctx, json, size, "<stored value>");
    JS_FreeCString(ctx, json);
    return result;
}

static JSValue script_store(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (!argc || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "Expected store key");
    ScriptStore *store = JS_GetContextOpaque(ctx);
    JSAtom key = JS_ValueToAtom(ctx, argv[0]);
    if (key == JS_ATOM_NULL) return JS_EXCEPTION;
    JSValueConst value = argc > 1 ? argv[1] : JS_UNDEFINED;
    JSValue encoded = JS_IsUndefined(value) ? JS_UNDEFINED : JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(encoded) || (!JS_IsUndefined(value) && JS_IsUndefined(encoded))) {
        JS_FreeAtom(ctx, key);
        if (JS_IsException(encoded)) return encoded;
        return JS_ThrowTypeError(ctx, "Store value is not JSON-serializable");
    }
    JSValue change = JS_NewArray(ctx);
    int ok = !JS_IsException(change) &&
        JS_SetPropertyUint32(ctx, change, 0, JS_DupValue(ctx, argv[0])) >= 0 &&
        (JS_IsUndefined(value) || JS_SetPropertyUint32(ctx, change, 1, JS_DupValue(ctx, encoded)) >= 0) &&
        JS_SetProperty(ctx, store->values, key, JS_DupValue(ctx, encoded)) >= 0;
    JS_FreeValue(ctx, encoded);
    JS_FreeAtom(ctx, key);
    if (!ok) { JS_FreeValue(ctx, change); return JS_EXCEPTION; }
    return JS_SetPropertyUint32(ctx, store->changes, store->count++, change) >= 0 ? JS_UNDEFINED : JS_EXCEPTION;
}

static const char script_tool_members[] =
    "(function(tools, failed, callFailed, pending, callPending) {"
    " const comparable = name => name.toLowerCase().replace(/[^a-z0-9]/g, '');"
    " const segments = name => name.split('__').map(comparable);"
    " const entries = Object.keys(tools).map(name => [name, segments(name)]);"
    " const unresolved = [...failed.map(name => [name, segments(name), callFailed]),"
    "   ...pending.map(name => [name, segments(name), callPending])].sort((a, b) => b[1].length - a[1].length);"
    " const namespaces = new Map();"
    " function namespace(prefix) {"
    "   if (namespaces.has(prefix)) return namespaces.get(prefix);"
    "   const parts = segments(prefix);"
    "   const keys = [];"
    "   const label = 'tools.' + prefix;"
    "   const members = () => {"
    "     throw new TypeError(label + ' is a namespace, not a tool: call one of its tools, ' +"
    "       label + '.' + keys[0] + '(args). await api(' + JSON.stringify(prefix) + ') shows them.');"
    "   };"
    "   for (const [name, path] of entries) {"
    "     if (path.length > parts.length && parts.every((part, i) => part === path[i])) {"
    "       const key = name.split('__').slice(parts.length).join('__');"
    "       if (keys.includes(key)) continue;"
    "       keys.push(key);"
    "       Object.defineProperty(members, key, { value: tools[name], enumerable: true });"
    "     }"
    "   }"
    "   let value;"
    "   if (keys.length) value = guard(members, keys, prefix);"
    "   else {"
    "     const below = unresolved.find(([, path]) => parts.length > path.length && path.every((part, i) => part === parts[i]));"
    "     if (below || unresolved.some(([, path]) => parts.every((part, i) => part === path[i]))) {"
    "       const target = below ? args => below[2]([below[0], ...prefix.split('__').slice(below[1].length)].join('__'), args ?? {}) : members;"
    "       value = guard(target, keys, prefix);"
    "     }"
    "   }"
    "   namespaces.set(prefix, value);"
    "   return value;"
    " }"
    " function guard(target, keys, prefix) {"
    "   const label = prefix ? 'tools.' + prefix : 'tools';"
    "   const names = keys.map(key => [key, comparable(key)]);"
    "   return new Proxy(Object.freeze(target), { get(object, key, receiver) {"
    "     if (typeof key !== 'string' || key in object || key in Object.prototype ||"
    "         key === 'then' || key === 'toJSON') return Reflect.get(object, key, receiver);"
    "     const wanted = comparable(key);"
    "     const exact = names.filter(([, name]) => name === wanted);"
    "     if (exact.length === 1) return object[exact[0][0]];"
    "     const qualified = prefix ? prefix + '__' + key : key;"
    "     const found = namespace(qualified);"
    "     if (found !== undefined) return found;"
    "     const close = exact.length ? exact : names.filter(([, name]) =>"
    "       wanted && (name.includes(wanted) || wanted.includes(name)));"
    "     let message = label + '.' + key + ' does not exist.';"
    "     if (close.length) message += ' Did you mean ' + close.slice(0, 5).map(([name]) => label + '.' + name).join(', ') + '?';"
    "     else if (keys.length <= 20) message += ' Available: ' + keys.join(', ') + '.';"
    "     throw new TypeError(message + ' await api(' + JSON.stringify(qualified) + ') shows the APIs it may mean.' +"
    "       ' Check for a member with ' + JSON.stringify(key) + ' in ' + label + '.');"
    "   } });"
    " }"
    " return guard(tools, Object.keys(tools), '');"
    "})";

/* The `models` global, when the session has a model catalog. */
static JSValue script_models(JSContext *ctx, JSValueConst catalog) {
    static const char *methods[] = {"getModelsOfType", "getAvailableOfType", "getModelOfType", "classify", "generateImages"};
    JSValue enabled = JS_GetPropertyStr(ctx, catalog, "models");
    int declared = JS_ToBool(ctx, enabled);
    JS_FreeValue(ctx, enabled);
    if (declared <= 0) return JS_UNDEFINED;
    JSValue models = JS_NewObject(ctx);
    for (size_t i = 0; i < sizeof(methods) / sizeof(methods[0]); i++) {
        char name[32];
        snprintf(name, sizeof(name), "models.%s", methods[i]);
        JSValue data = JS_NewString(ctx, name);
        JS_SetPropertyStr(ctx, models, methods[i], JS_NewCFunctionData(ctx, script_call, 2, 1, 1, &data));
        JS_FreeValue(ctx, data);
    }
    JS_FreezeObject(ctx, models);
    return models;
}

int pi_script_run(const char *source, size_t size, const char *state, size_t state_size,
                  uint32_t timeout, receive_fn receive, void *output, const char *names, size_t names_size,
                  script_call_fn call, script_next_fn next, void *host) {
    Extension execution = {0};
    execution.runtime = JS_NewRuntime();
    if (!execution.runtime) return -1;
    JS_SetMemoryLimit(execution.runtime, 32 * 1024 * 1024);
    JS_SetMaxStackSize(execution.runtime, 512 * 1024);
    execution.deadline = now_ms() + (timeout ? timeout : SCRIPT_RUN_LIMIT);
    JS_SetInterruptHandler(execution.runtime, interrupted, &execution);
    JSContext *ctx = execution.ctx = JS_NewContext(execution.runtime);
    if (!ctx) { JS_FreeRuntime(execution.runtime); return -1; }
    ScriptStore store = {.values = JS_ParseJSON(ctx, state, state_size, "<store>"), .changes = JS_NewArray(ctx),
        .text = JS_NewArray(ctx), .console = JS_NewArray(ctx), .images = JS_NewArray(ctx), .call = call,
        .next = next, .host = host, .execution = &execution, .waiting = JS_NewArray(ctx), .unlimited = !timeout};
    JS_SetContextOpaque(ctx, &store);
    JSValue result = JS_EXCEPTION;
    JSValue console = JS_NewObject(ctx);
    JSValue tools = JS_NewObjectProto(ctx, JS_NULL);
    static const char *levels[] = {"log", "info", "warn", "error", "debug"};
    int ready = !JS_IsException(console) && !JS_IsException(tools);
    JSValue catalog = JS_ParseJSON(ctx, names, names_size, "<tool names>");
    JSValue list = JS_GetPropertyStr(ctx, catalog, "tools");
    JSValue length = JS_GetPropertyStr(ctx, list, "length");
    uint32_t count = 0;
    ready = ready && JS_ToUint32(ctx, &count, length) == 0;
    JS_FreeValue(ctx, length);
    for (uint32_t i = 0; ready && i < count; i++) {
        JSValue tool = JS_GetPropertyUint32(ctx, list, i);
        JSValue name = JS_GetPropertyStr(ctx, tool, "name");
        const char *property = JS_ToCString(ctx, name);
        ready = property && JS_SetPropertyStr(ctx, tools, property,
            JS_NewCFunctionData(ctx, script_call, 1, 0, 1, &name)) >= 0;
        if (property) JS_FreeCString(ctx, property);
        JS_FreeValue(ctx, name);
        JS_FreeValue(ctx, tool);
    }
    if (ready) {
        JSValue factory = JS_Eval(ctx, script_tool_members, sizeof(script_tool_members) - 1,
            "<codemode tools>", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT);
        JSValue failure = JS_NewString(ctx, "#failed");
        JSValue pending = JS_NewString(ctx, "#pending");
        JSValue member_args[] = {tools, JS_GetPropertyStr(ctx, catalog, "failed"),
            JS_NewCFunctionData(ctx, script_call, 2, 1, 1, &failure), JS_GetPropertyStr(ctx, catalog, "pending"),
            JS_NewCFunctionData(ctx, script_call, 2, 1, 1, &pending)};
        JSValue members = JS_IsException(factory) ? factory : JS_Call(ctx, factory, JS_UNDEFINED, 5, member_args);
        JS_FreeValue(ctx, failure);
        JS_FreeValue(ctx, pending);
        JS_FreeValue(ctx, member_args[1]);
        JS_FreeValue(ctx, member_args[2]);
        JS_FreeValue(ctx, member_args[3]);
        JS_FreeValue(ctx, member_args[4]);
        JS_FreeValue(ctx, factory);
        JS_FreeValue(ctx, tools);
        tools = members;
        ready = !JS_IsException(tools);
    }
    for (size_t i = 0; ready && i < sizeof(levels) / sizeof(levels[0]); i++) {
        ready = JS_SetPropertyStr(ctx, console, levels[i], JS_NewCFunctionMagic(ctx, script_output,
            levels[i], 1, JS_CFUNC_generic_magic, 1)) >= 0;
    }
    if (ready && JS_IsObject(store.values) && !JS_IsException(store.changes) && !JS_IsException(store.text) &&
        !JS_IsException(store.console) && !JS_IsException(store.images) && JS_SetPrototype(ctx, store.values, JS_NULL) >= 0) {
        JSValue fn = JS_Eval(ctx, source, size, "codemode.js", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT);
        if (JS_IsFunction(ctx, fn)) {
            JSValue search = JS_NewString(ctx, "#searchTools");
            JSValue describe = JS_NewString(ctx, "#describeTool");
            JSValue describe_namespace = JS_NewString(ctx, "#describeNamespace");
            JSValue api = JS_NewString(ctx, "#api");
            JSValue args[] = {JS_NewCFunction(ctx, script_load, "load", 1), JS_NewCFunction(ctx, script_store, "store", 2),
                JS_NewCFunctionMagic(ctx, script_output, "text", 1, JS_CFUNC_generic_magic, 0), JS_DupValue(ctx, console),
                JS_NewCFunction(ctx, script_image, "image", 1), JS_DupValue(ctx, tools), JS_DupValue(ctx, list),
                JS_NewCFunctionData(ctx, script_call, 2, 1, 1, &search),
                JS_NewCFunctionData(ctx, script_call, 1, 1, 1, &describe),
                JS_NewCFunctionData(ctx, script_call, 1, 1, 1, &describe_namespace),
                JS_NewCFunctionData(ctx, script_call, 0, 1, 1, &api),
                JS_NewCFunction(ctx, script_exit, "exit", 0), script_models(ctx, catalog)};
            JS_FreeValue(ctx, search);
            JS_FreeValue(ctx, describe);
            JS_FreeValue(ctx, describe_namespace);
            JS_FreeValue(ctx, api);
            result = JS_Call(ctx, fn, JS_UNDEFINED, sizeof(args) / sizeof(args[0]), args);
            for (size_t i = 0; i < sizeof(args) / sizeof(args[0]); i++) JS_FreeValue(ctx, args[i]);
        }
        if (JS_IsException(fn)) result = JS_EXCEPTION;
        JS_FreeValue(ctx, fn);
    }
    JSPromiseStateEnum settled = script_drain(ctx, &store, result);
    int status = interrupted(execution.runtime, &execution) ? -2 : store.overflow ? -3 : -1;
    int fulfilled = settled == JS_PROMISE_FULFILLED && status == -1;
    int ok = 1;
    JSValue envelope = JS_NewObject(ctx);
    if (fulfilled) {
        ok = JS_SetPropertyStr(ctx, envelope, "value",
                 store.exited ? JS_UNDEFINED : JS_PromiseResult(ctx, result)) >= 0 &&
             JS_SetPropertyStr(ctx, envelope, "changes", JS_DupValue(ctx, store.changes)) >= 0;
    } else {
        JSValue error = JS_IsException(result) ? JS_GetException(ctx)
            : JS_PromiseState(ctx, result) == JS_PROMISE_REJECTED ? JS_PromiseResult(ctx, result) : JS_UNDEFINED;
        if (status == -1 && !JS_IsUndefined(error)) {
            ok = JS_SetPropertyStr(ctx, envelope, "error", JS_ToString(ctx, error)) >= 0;
            if (ok && JS_IsObject(error)) ok = JS_SetPropertyStr(ctx, envelope, "stack", JS_GetPropertyStr(ctx, error, "stack")) >= 0;
        }
        JS_FreeValue(ctx, error);
    }
    ok = ok && JS_SetPropertyStr(ctx, envelope, "text", JS_DupValue(ctx, store.text)) >= 0 &&
             JS_SetPropertyStr(ctx, envelope, "console", JS_DupValue(ctx, store.console)) >= 0 &&
             JS_SetPropertyStr(ctx, envelope, "images", JS_DupValue(ctx, store.images)) >= 0;
    if (ok) {
        JSValue encoded = JS_JSONStringify(ctx, envelope, JS_UNDEFINED, JS_UNDEFINED);
        size_t length = 0;
        const char *line = JS_ToCStringLen(ctx, &length, encoded);
        if (fulfilled && interrupted(execution.runtime, &execution)) status = -2;
        else if (line && length <= 1024 * 1024) { receive(output, line, length); if (fulfilled) status = 0; }
        if (line) JS_FreeCString(ctx, line);
        JS_FreeValue(ctx, encoded);
    }
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, envelope);
    JS_FreeValue(ctx, store.values);
    JS_FreeValue(ctx, store.changes);
    JS_FreeValue(ctx, store.text);
    JS_FreeValue(ctx, store.console);
    JS_FreeValue(ctx, store.images);
    JS_FreeValue(ctx, store.waiting);
    JS_FreeValue(ctx, console);
    JS_FreeValue(ctx, tools);
    JS_FreeValue(ctx, list);
    JS_FreeValue(ctx, catalog);
    JS_FreeContext(ctx);
    JS_FreeRuntime(execution.runtime);
    return status;
}

static void *unicode_realloc(void *opaque, void *data, size_t size) {
    (void)opaque;
    if (size) return realloc(data, size);
    free(data);
    return NULL;
}

/* `text` in a normalization form (0 NFC, 1 NFD, 2 NFKC, 3 NFKD), as code points that
   pi_unicode_free releases. Returns how many there are, or -1. */
int32_t pi_unicode_normalize(const uint32_t *text, int32_t length, int32_t form, uint32_t **normalized) {
    return unicode_normalize(normalized, text, length, (UnicodeNormalizationEnum)form, NULL, unicode_realloc);
}

void pi_unicode_free(uint32_t *text) { free(text); }

/* Whether `text` matches the JavaScript regular expression `pattern`: 1, 0, or -1 when the pattern is invalid. Without
   `flags` it is read as a JSON Schema pattern, with the `u` flag if that is possible. */
int pi_regex_test(const char *pattern, size_t pattern_size, const char *flags, const char *text, size_t text_size) {
    static JSContext *ctx;
    static JSValue test;
    if (!ctx) {
        static const char source[] =
            "(() => { const known = new Map(); return (pattern, flags, text) => {"
            " const key = flags + '/' + pattern; let regex = known.get(key);"
            " if (!regex) { if (flags) regex = new RegExp(pattern, flags);"
            " else try { regex = new RegExp(pattern, 'u'); } catch { regex = new RegExp(pattern); }"
            " known.set(key, regex); }"
            " return regex.test(text); }; })()";
        JSRuntime *runtime = JS_NewRuntime();
        if (!runtime) return -1;
        ctx = JS_NewContext(runtime);
        if (!ctx) { JS_FreeRuntime(runtime); return -1; }
        test = JS_Eval(ctx, source, sizeof(source) - 1, "regex", JS_EVAL_TYPE_GLOBAL);
    }
    JSValue args[] = {JS_NewStringLen(ctx, pattern, pattern_size), JS_NewString(ctx, flags), JS_NewStringLen(ctx, text, text_size)};
    JSValue result = JS_Call(ctx, test, JS_UNDEFINED, 3, args);
    int matches = JS_IsException(result) ? -1 : JS_ToBool(ctx, result);
    if (matches < 0) JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, result);
    for (size_t i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    return matches;
}
