#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"
#include "libregexp.h"

/* The engine's memory comes from a runtime of its own, which lives as long as the program. */
static JSContext *regex_context(void) {
    static JSContext *ctx;
    if (!ctx) {
        JSRuntime *runtime = JS_NewRuntime();
        if (!runtime) return NULL;
        ctx = JS_NewContext(runtime);
        if (!ctx) JS_FreeRuntime(runtime);
    }
    return ctx;
}

/* Compiled expressions by number. They are never released. */
static uint8_t **compiled;
static int32_t compiled_count;

/* The number of the JavaScript regular expression, or -1 when it is invalid. */
int32_t pi_regex_compile(const char *pattern, size_t pattern_size, const char *flags, size_t flags_size) {
    JSContext *ctx = regex_context();
    char *source = malloc(pattern_size + 1);
    if (!ctx || !source) { free(source); return -1; }
    memcpy(source, pattern, pattern_size);
    source[pattern_size] = 0;
    int flag_bits = 0;
    for (size_t i = 0; i < flags_size; i++) {
        switch (flags[i]) {
        case 'g': flag_bits |= LRE_FLAG_GLOBAL; break;
        case 'i': flag_bits |= LRE_FLAG_IGNORECASE; break;
        case 'm': flag_bits |= LRE_FLAG_MULTILINE; break;
        case 's': flag_bits |= LRE_FLAG_DOTALL; break;
        case 'y': flag_bits |= LRE_FLAG_STICKY; break;
        case 'u': flag_bits |= LRE_FLAG_UNICODE; break;
        default: free(source); return -1;
        }
    }
    char message[64];
    int length = 0;
    uint8_t *code = lre_compile(&length, message, sizeof(message), source, pattern_size, flag_bits, ctx);
    free(source);
    if (!code) return -1;
    uint8_t **grown = realloc(compiled, (size_t)(compiled_count + 1) * sizeof(*compiled));
    if (!grown) return -1;
    compiled = grown;
    compiled[compiled_count] = code;
    return compiled_count++;
}

/* Looks for a match in UTF-16 text, from `start` on. Writes the start and end of the match and of each of its groups, -1
   for those that took no part, and returns how many pairs there are, or 0 without a match. */
int32_t pi_regex_exec(int32_t regex, const uint16_t *text, size_t length, size_t start, int32_t *found, size_t room) {
    JSContext *ctx = regex_context();
    if (!ctx || regex < 0 || regex >= compiled_count || length > INT32_MAX || start > length) return 0;
    const uint8_t *code = compiled[regex];
    int count = lre_get_capture_count(code);
    if ((size_t)count > room) return 0;
    uint8_t **groups = malloc((size_t)count * 2 * sizeof(*groups));
    if (!groups) return 0;
    /* A pointer even for empty text. */
    static const uint16_t nothing[1];
    const uint8_t *bytes = (const uint8_t *)(length ? text : nothing);
    int matched = lre_exec(groups, code, bytes, (int)start, (int)length, 1, ctx) == 1;
    for (int i = 0; matched && i < count * 2; i++) {
        found[i] = groups[i] && groups[i ^ 1] ? (int32_t)((groups[i] - bytes) / 2) : -1;
    }
    free(groups);
    return matched ? count : 0;
}

/* Whether `text` matches the JavaScript regular expression `pattern`: 1, 0, or -1 when the pattern is invalid. Without
   `flags` it is read as a JSON Schema pattern, with the `u` flag if that is possible. */
int pi_regex_test(const char *pattern, size_t pattern_size, const char *flags, const char *text, size_t text_size) {
    static JSValue test;
    static bool ready;
    JSContext *ctx = regex_context();
    if (!ctx) return -1;
    if (!ready) {
        static const char source[] =
            "(() => { const known = new Map(); return (pattern, flags, text) => {"
            " const key = flags + '/' + pattern; let regex = known.get(key);"
            " if (!regex) { if (flags) regex = new RegExp(pattern, flags);"
            " else try { regex = new RegExp(pattern, 'u'); } catch { regex = new RegExp(pattern); }"
            " known.set(key, regex); }"
            " return regex.test(text); }; })()";
        test = JS_Eval(ctx, source, sizeof(source) - 1, "regex", JS_EVAL_TYPE_GLOBAL);
        ready = true;
    }
    JSValue args[] = {JS_NewStringLen(ctx, pattern, pattern_size), JS_NewString(ctx, flags), JS_NewStringLen(ctx, text, text_size)};
    JSValue result = JS_Call(ctx, test, JS_UNDEFINED, 3, args);
    int matches = JS_IsException(result) ? -1 : JS_ToBool(ctx, result);
    if (matches < 0) JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, result);
    for (size_t i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    return matches;
}
