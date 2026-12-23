#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"

/* highlight.js in a runtime of its own, which starts with the first use and lives as long as the program. */
static JSValue highlighter;
static JSContext *highlight_context(const char *library, size_t library_size) {
    static JSContext *ctx;
    static int failed;
    if (ctx || failed) return ctx;
    failed = 1;
    JSRuntime *runtime = JS_NewRuntime();
    if (!runtime) return NULL;
    ctx = JS_NewContext(runtime);
    if (!ctx) { JS_FreeRuntime(runtime); return NULL; }
    static const char call[] =
        "(code, language) => hljs.getLanguage(language) && hljs.highlight(code, { language, ignoreIllegals: true }).value";
    JSValue loaded = JS_Eval(ctx, library, library_size, "highlight.js", JS_EVAL_TYPE_GLOBAL);
    highlighter = JS_IsException(loaded) ? JS_EXCEPTION : JS_Eval(ctx, call, sizeof(call) - 1, "highlight", JS_EVAL_TYPE_GLOBAL);
    JS_FreeValue(ctx, loaded);
    if (JS_IsException(highlighter)) {
        JS_FreeContext(ctx);
        JS_FreeRuntime(runtime);
        ctx = NULL;
    }
    return ctx;
}

/* The code as HTML with a span for each part, or NULL when the language is unknown. `library` is highlight.js, which has
   to end with a zero byte after its `library_size` bytes. Release the result with pi_highlight_release(). */
char *pi_highlight(const char *library, size_t library_size, const char *code, size_t code_size,
                   const char *language, size_t language_size, size_t *size) {
    JSContext *ctx = highlight_context(library, library_size);
    if (!ctx) return NULL;
    JSValue args[] = {JS_NewStringLen(ctx, code, code_size), JS_NewStringLen(ctx, language, language_size)};
    JSValue result = JS_Call(ctx, highlighter, JS_UNDEFINED, 2, args);
    if (JS_IsException(result)) JS_FreeValue(ctx, JS_GetException(ctx));
    char *copy = NULL;
    const char *html = JS_IsString(result) ? JS_ToCStringLen(ctx, size, result) : NULL;
    if (html && (copy = malloc(*size + 1))) memcpy(copy, html, *size);
    JS_FreeCString(ctx, html);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    return copy;
}

void pi_highlight_release(char *html) { free(html); }
