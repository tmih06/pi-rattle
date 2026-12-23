#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include "quickjs.h"
#include "libunicode.h"

typedef void (*receive_fn)(void *, const char *, size_t);
typedef void (*script_call_fn)(void *, const char *, size_t, const char *, size_t, receive_fn, void *);
typedef void (*script_next_fn)(void *, receive_fn, void *);
typedef void (*host_fn)(void *, const char *, size_t, const char *, size_t, receive_fn, void *);

/* What a runtime may hold and how deep it may recurse. */
enum { SCRIPT_MEMORY = 32 * 1024 * 1024, SCRIPT_STACK = 512 * 1024, EXTENSION_MEMORY = 512 * 1024 * 1024 };
/* Milliseconds that an extension may compute without waiting for anything. */
#define EXTENSION_RUN_LIMIT 30000

typedef struct {
    JSRuntime *runtime;
    JSContext *ctx;
    uint64_t deadline;
    JSValue api;
    host_fn ask;
    void *host;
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

typedef struct { JSContext *ctx; JSValue value; } HostReply;

static void host_reply(void *opaque, const char *bytes, size_t size) {
    HostReply *reply = opaque;
    reply->value = JS_ParseJSON(reply->ctx, bytes, size, "<host reply>");
}

/* Asks the program. Its answer is {"value"} or {"error", "code"}. The time it takes is not the extension's. */
static JSValue ask_host(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    Extension *ext = JS_GetContextOpaque(ctx);
    if (argc != 2 || !ext->ask) return JS_ThrowTypeError(ctx, "the program cannot be asked now");
    size_t name_size, args_size;
    const char *name = JS_ToCStringLen(ctx, &name_size, argv[0]);
    const char *args = JS_ToCStringLen(ctx, &args_size, argv[1]);
    HostReply reply = {ctx, JS_UNDEFINED};
    if (name && args) {
        uint64_t started = now_ms();
        uint64_t deadline = ext->deadline;
        ext->ask(ext->host, name, name_size, args, args_size, host_reply, &reply);
        ext->deadline = deadline == UINT64_MAX ? deadline : deadline + (now_ms() - started);
    } else reply.value = JS_EXCEPTION;
    if (name) JS_FreeCString(ctx, name);
    if (args) JS_FreeCString(ctx, args);
    return reply.value;
}

/* The modules that extensions import come from the JavaScript side, as source text. */
static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque) {
    Extension *ext = opaque;
    JSValue asked = JS_NewString(ctx, name);
    JSValue method = JS_GetPropertyStr(ctx, ext->api, "moduleSource");
    JSValue source = JS_Call(ctx, method, ext->api, 1, &asked);
    JS_FreeValue(ctx, method);
    JS_FreeValue(ctx, asked);
    JSModuleDef *module = NULL;
    if (JS_IsString(source)) {
        size_t size;
        const char *text = JS_ToCStringLen(ctx, &size, source);
        JSValue compiled = text ? JS_Eval(ctx, text, size, name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY) : JS_EXCEPTION;
        if (text) JS_FreeCString(ctx, text);
        if (!JS_IsException(compiled)) {
            module = JS_VALUE_GET_PTR(compiled);
            JS_FreeValue(ctx, compiled);
        }
    } else if (!JS_IsException(source)) {
        JS_ThrowReferenceError(ctx, "Cannot find module '%s'", name);
    }
    JS_FreeValue(ctx, source);
    return module;
}

/* The former names of Pi's packages lead to the same modules as the present ones. */
static char *normalize_module(JSContext *ctx, const char *base, const char *name, void *opaque) {
    (void)base;
    (void)opaque;
    static const char former[] = "@mariozechner/", present[] = "@earendil-works/";
    if (strncmp(name, former, sizeof(former) - 1)) return js_strdup(ctx, name);
    const char *rest = name + sizeof(former) - 1;
    size_t size = strlen(rest) + 1;
    char *full = js_malloc(ctx, sizeof(present) - 1 + size);
    if (!full) return NULL;
    memcpy(full, present, sizeof(present) - 1);
    memcpy(full + sizeof(present) - 1, rest, size);
    return full;
}

void pi_extension_close(Extension *ext) {
    if (!ext) return;
    JS_FreeValue(ext->ctx, ext->api);
    JS_FreeContext(ext->ctx);
    JS_FreeRuntime(ext->runtime);
    free(ext);
}

/* Hands the exception's message to `receive`. */
static int receive_error(JSContext *ctx, JSValue error, receive_fn receive, void *output) {
    JSValue message = JS_IsError(error) ? JS_GetPropertyStr(ctx, error, "message") : JS_ToString(ctx, error);
    size_t size;
    const char *text = JS_ToCStringLen(ctx, &size, message);
    if (text) {
        receive(output, text, size);
        JS_FreeCString(ctx, text);
    } else JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, message);
    JS_FreeValue(ctx, error);
    return 2;
}

/* Opens the runtime that all extensions share: `runtime` prepares its globals and `api` evaluates to the object with
   `load`, `call` and `moduleSource`. */
Extension *pi_extension_open(const char *runtime, size_t runtime_size, const char *api, size_t api_size, host_fn ask, void *host) {
    Extension *ext = calloc(1, sizeof(*ext));
    if (!ext) return NULL;
    ext->runtime = JS_NewRuntime();
    if (!ext->runtime) { free(ext); return NULL; }
    JS_SetMemoryLimit(ext->runtime, EXTENSION_MEMORY);
    JS_SetMaxStackSize(ext->runtime, SCRIPT_STACK);
    JS_SetInterruptHandler(ext->runtime, interrupted, ext);
    JS_SetModuleLoaderFunc(ext->runtime, normalize_module, load_module, ext);
    JSContext *ctx = ext->ctx = JS_NewContext(ext->runtime);
    if (!ctx) { JS_FreeRuntime(ext->runtime); free(ext); return NULL; }
    JS_SetContextOpaque(ctx, ext);
    ext->api = JS_UNDEFINED;
    ext->ask = ask;
    ext->host = host;
    ext->deadline = now_ms() + EXTENSION_RUN_LIMIT;
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "native", JS_NewCFunction(ctx, ask_host, "native", 2));
    JS_FreeValue(ctx, global);
    JSValue prepared = JS_Eval(ctx, runtime, runtime_size, "<extension runtime>", JS_EVAL_TYPE_GLOBAL);
    if (!JS_IsException(prepared)) ext->api = JS_Eval(ctx, api, api_size, "<extension api>", JS_EVAL_TYPE_GLOBAL);
    JS_FreeValue(ctx, prepared);
    ext->ask = NULL;
    ext->host = NULL;
    if (JS_IsObject(ext->api)) return ext;
    JSValue error = JS_GetException(ctx);
    const char *text = JS_ToCString(ctx, error);
    if (text) { fprintf(stderr, "%s\n", text); JS_FreeCString(ctx, text); }
    JS_FreeValue(ctx, error);
    ext->api = JS_UNDEFINED;
    pi_extension_close(ext);
    return NULL;
}

/* Runs the promise's jobs, and lets the program wait for timers, until it settles. */
static JSPromiseStateEnum drain(Extension *ext, JSValueConst result) {
    JSContext *ctx = ext->ctx;
    JSPromiseStateEnum state;
    while ((state = JS_PromiseState(ctx, result)) == JS_PROMISE_PENDING) {
        if (JS_IsJobPending(ext->runtime)) {
            JSContext *job;
            if (JS_ExecutePendingJob(ext->runtime, &job) < 0) JS_FreeValue(ctx, JS_GetException(ctx));
            continue;
        }
        /* False says that no timer is left that could settle it. */
        JSValue call = JS_GetPropertyStr(ctx, ext->api, "wait");
        JSValue waited = JS_Call(ctx, call, ext->api, 0, NULL);
        int more = JS_ToBool(ctx, waited);
        if (JS_IsException(waited)) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeValue(ctx, waited);
        JS_FreeValue(ctx, call);
        if (more <= 0) break;
        if (ext->deadline != UINT64_MAX) ext->deadline = now_ms() + EXTENSION_RUN_LIMIT;
    }
    return state;
}

/* Settles `result` and hands its value as JSON to `receive`. Returns 0, or 2 with the message of an error. */
static int finish(Extension *ext, JSValue result, receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    if (JS_IsException(result)) return receive_error(ctx, JS_GetException(ctx), receive, output);
    JSPromiseStateEnum state = drain(ext, result);
    int status;
    if (state == JS_PROMISE_REJECTED) status = receive_error(ctx, JS_PromiseResult(ctx, result), receive, output);
    else if (state == JS_PROMISE_PENDING) {
        static const char message[] = "The extension waits for something that never happens";
        receive(output, message, sizeof(message) - 1);
        status = 2;
    } else {
        JSValue value = state == JS_PROMISE_FULFILLED ? JS_PromiseResult(ctx, result) : JS_DupValue(ctx, result);
        JSValue encoded = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);
        if (JS_IsException(encoded)) status = receive_error(ctx, JS_GetException(ctx), receive, output);
        else {
            size_t size = 0;
            const char *text = JS_IsString(encoded) ? JS_ToCStringLen(ctx, &size, encoded) : NULL;
            if (text) { receive(output, text, size); JS_FreeCString(ctx, text); }
            else receive(output, "null", 4);
            status = 0;
        }
        JS_FreeValue(ctx, encoded);
        JS_FreeValue(ctx, value);
    }
    JS_FreeValue(ctx, result);
    return status;
}

typedef struct { uint64_t deadline; host_fn ask; void *host; } Outer;

/* A call can come while another one waits for the program. */
static Outer enter(Extension *ext, host_fn ask, void *host, int unlimited) {
    Outer outer = {ext->deadline, ext->ask, ext->host};
    ext->ask = ask;
    ext->host = host;
    ext->deadline = unlimited ? UINT64_MAX : now_ms() + EXTENSION_RUN_LIMIT;
    JS_UpdateStackTop(ext->runtime);
    return outer;
}

static void leave(Extension *ext, Outer outer) {
    ext->deadline = outer.deadline;
    ext->ask = outer.ask;
    ext->host = outer.host;
}

int pi_extension_load(Extension *ext, const char *path, const char *source, size_t size, host_fn ask, void *host,
                      receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    Outer outer = enter(ext, ask, host, 0);
    int status;
    JSValue module = JS_Eval(ctx, source, size, path, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(module)) status = receive_error(ctx, JS_GetException(ctx), receive, output);
    else {
        JSModuleDef *definition = JS_VALUE_GET_PTR(module);
        JSValue meta = JS_GetImportMeta(ctx, definition);
        const char *slash = strrchr(path, '/');
        char url[4200];
        snprintf(url, sizeof(url), "file://%s", path);
        JS_SetPropertyStr(ctx, meta, "url", JS_NewString(ctx, url));
        JS_SetPropertyStr(ctx, meta, "filename", JS_NewString(ctx, path));
        JS_SetPropertyStr(ctx, meta, "dirname", JS_NewStringLen(ctx, path, slash && slash != path ? (size_t)(slash - path) : 1));
        JS_FreeValue(ctx, meta);
        JSValue evaluated = JS_EvalFunction(ctx, module);
        JSPromiseStateEnum state = JS_IsException(evaluated) ? JS_PROMISE_NOT_A_PROMISE : drain(ext, evaluated);
        if (JS_IsException(evaluated)) status = receive_error(ctx, JS_GetException(ctx), receive, output);
        else if (state == JS_PROMISE_REJECTED) status = receive_error(ctx, JS_PromiseResult(ctx, evaluated), receive, output);
        else {
            JSValue space = JS_GetModuleNamespace(ctx, definition);
            JSValue args[] = {JS_NewString(ctx, path), JS_GetPropertyStr(ctx, space, "default")};
            JSValue load = JS_GetPropertyStr(ctx, ext->api, "load");
            status = finish(ext, JS_Call(ctx, load, ext->api, 2, args), receive, output) ? 3 : 0;
            JS_FreeValue(ctx, load);
            JS_FreeValue(ctx, args[0]);
            JS_FreeValue(ctx, args[1]);
            JS_FreeValue(ctx, space);
        }
        JS_FreeValue(ctx, evaluated);
    }
    leave(ext, outer);
    return status;
}

int pi_extension_call(Extension *ext, const char *method, const char *payload, size_t size, int unlimited, host_fn ask, void *host,
                      receive_fn receive, void *output) {
    JSContext *ctx = ext->ctx;
    Outer outer = enter(ext, ask, host, unlimited);
    JSValue args[] = {JS_NewString(ctx, method), JS_ParseJSON(ctx, payload, size, "<arguments>")};
    JSValue call = JS_GetPropertyStr(ctx, ext->api, "call");
    int status = finish(ext, JS_IsException(args[1]) ? JS_EXCEPTION : JS_Call(ctx, call, ext->api, 2, args), receive, output);
    JS_FreeValue(ctx, call);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    leave(ext, outer);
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

typedef HostReply ScriptReply;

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
    JS_SetMemoryLimit(execution.runtime, SCRIPT_MEMORY);
    JS_SetMaxStackSize(execution.runtime, SCRIPT_STACK);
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
        JSValue search = JS_NewString(ctx, "#searchTools");
        JSValue describe = JS_NewString(ctx, "#describeTool");
        JSValue describe_namespace = JS_NewString(ctx, "#describeNamespace");
        JSValue api = JS_NewString(ctx, "#api");
        struct { const char *name; JSValue value; } globals[] = {
            {"load", JS_NewCFunction(ctx, script_load, "load", 1)}, {"store", JS_NewCFunction(ctx, script_store, "store", 2)},
            {"text", JS_NewCFunctionMagic(ctx, script_output, "text", 1, JS_CFUNC_generic_magic, 0)}, {"console", JS_DupValue(ctx, console)},
            {"image", JS_NewCFunction(ctx, script_image, "image", 1)}, {"tools", JS_DupValue(ctx, tools)}, {"ALL_TOOLS", JS_DupValue(ctx, list)},
            {"searchTools", JS_NewCFunctionData(ctx, script_call, 2, 1, 1, &search)},
            {"describeTool", JS_NewCFunctionData(ctx, script_call, 1, 1, 1, &describe)},
            {"describeNamespace", JS_NewCFunctionData(ctx, script_call, 1, 1, 1, &describe_namespace)},
            {"api", JS_NewCFunctionData(ctx, script_call, 0, 1, 1, &api)},
            {"exit", JS_NewCFunction(ctx, script_exit, "exit", 0)}, {"models", script_models(ctx, catalog)}};
        JS_FreeValue(ctx, search);
        JS_FreeValue(ctx, describe);
        JS_FreeValue(ctx, describe_namespace);
        JS_FreeValue(ctx, api);
        JSValue global = JS_GetGlobalObject(ctx);
        int defined = 1;
        for (size_t i = 0; i < sizeof(globals) / sizeof(globals[0]); i++) {
            /* A script without models has no `models`. */
            if (JS_IsUndefined(globals[i].value)) continue;
            defined = JS_DefinePropertyValueStr(ctx, global, globals[i].name, globals[i].value, JS_PROP_ENUMERABLE) >= 0 && defined;
        }
        JS_FreeValue(ctx, global);
        JSValue fn = defined ? JS_Eval(ctx, source, size, "codemode.js", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT) : JS_EXCEPTION;
        if (JS_IsFunction(ctx, fn)) result = JS_Call(ctx, fn, JS_UNDEFINED, 0, NULL);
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
