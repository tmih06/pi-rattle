#include <curl/curl.h>
#include <openssl/crypto.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint8_t (*pi_http_chunk)(void *, const char *, size_t, int32_t);
typedef uint8_t (*pi_http_continue)(void *);

struct stream {
    CURL *curl;
    pi_http_chunk chunk;
    pi_http_continue keep_going;
    void *context;
};

static size_t write_chunk(char *bytes, size_t size, size_t count, void *context) {
    struct stream *stream = context;
    size_t length = size * count;
    long response = 0;
    if (curl_easy_getinfo(stream->curl, CURLINFO_RESPONSE_CODE, &response) != CURLE_OK) return 0;
    return stream->chunk(stream->context, bytes, length, (int32_t)response) ? length : 0;
}

static pthread_once_t curl_once = PTHREAD_ONCE_INIT;
static CURLcode curl_initialization;

static void initialize_curl(void) {
    curl_initialization = curl_global_init(CURL_GLOBAL_DEFAULT);
}

// Like curl_easy_perform, but asks often enough whether to go on that the caller can keep a screen moving meanwhile.
static CURLcode perform(CURL *curl, struct stream *stream) {
    CURLM *multi = curl_multi_init();
    if (!multi) return CURLE_OUT_OF_MEMORY;
    CURLcode result = CURLE_OK;
    int running = 1;
    CURLMcode state = curl_multi_add_handle(multi, curl);
    while (state == CURLM_OK) {
        state = curl_multi_perform(multi, &running);
        if (state != CURLM_OK || !running) break;
        if (!stream->keep_going(stream->context)) {
            result = CURLE_ABORTED_BY_CALLBACK;
            break;
        }
        state = curl_multi_poll(multi, NULL, 0, 20, NULL);
    }
    if (state != CURLM_OK) result = state == CURLM_OUT_OF_MEMORY ? CURLE_OUT_OF_MEMORY : CURLE_FAILED_INIT;
    int left = 0;
    for (CURLMsg *message; (message = curl_multi_info_read(multi, &left));) {
        if (message->msg == CURLMSG_DONE && result == CURLE_OK) result = message->data.result;
    }
    curl_multi_remove_handle(multi, curl);
    curl_multi_cleanup(multi);
    return result;
}

static int32_t request(const char *url, size_t url_length, const char *body, size_t body_length,
                     const char *headers, size_t headers_length, pi_http_chunk chunk, void *context,
                     pi_http_continue keep_going, pi_http_chunk header, int32_t *status, int get, int64_t idle_ms) {
    if (url_length == 0 || url_length == SIZE_MAX || memchr(url, 0, url_length) ||
        memchr(headers, 0, headers_length) || memchr(headers, '\r', headers_length)) {
        return CURLE_BAD_FUNCTION_ARGUMENT;
    }
    if (pthread_once(&curl_once, initialize_curl) != 0) return CURLE_FAILED_INIT;
    CURLcode result = curl_initialization;
    if (result != CURLE_OK) return result;
    CURL *curl = curl_easy_init();
    char *target = malloc(url_length + 1);
    struct curl_slist *list = NULL;
    struct stream receiver = {curl, chunk, keep_going, context};
    long response = 0;
    if (!curl || !target) {
        result = CURLE_OUT_OF_MEMORY;
        goto done;
    }
    memcpy(target, url, url_length);
    target[url_length] = 0;
    while (headers_length) {
        const char *end = memchr(headers, '\n', headers_length);
        size_t length = end ? (size_t)(end - headers) : headers_length;
        if (!length || !memchr(headers, ':', length)) {
            result = CURLE_BAD_FUNCTION_ARGUMENT;
            goto done;
        }
        char *line = malloc(length + 1);
        if (!line) {
            result = CURLE_OUT_OF_MEMORY;
            goto done;
        }
        memcpy(line, headers, length);
        line[length] = 0;
        struct curl_slist *next = curl_slist_append(list, line);
        free(line);
        if (!next) {
            result = CURLE_OUT_OF_MEMORY;
            goto done;
        }
        list = next;
        if (!end) break;
        headers = end + 1;
        headers_length -= length + 1;
    }
#define SET(option, value) do { \
    result = curl_easy_setopt(curl, option, value); \
    if (result != CURLE_OK) goto done; \
} while (0)
    SET(CURLOPT_URL, target);
#if LIBCURL_VERSION_NUM >= 0x075500
    SET(CURLOPT_PROTOCOLS_STR, "http,https");
#else
    SET(CURLOPT_PROTOCOLS, (long)(CURLPROTO_HTTP | CURLPROTO_HTTPS));
#endif
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    SET(CURLOPT_SSL_VERIFYPEER, 1L);
    SET(CURLOPT_SSL_VERIFYHOST, 2L);
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_HTTPHEADER, list);
    if (get) {
        SET(CURLOPT_CONNECTTIMEOUT_MS, 10000L);
        SET(CURLOPT_HTTPGET, 1L);
    } else if (body) {
        SET(CURLOPT_CONNECTTIMEOUT_MS, 10000L);
        // A model may write for a long time, so a stream ends only when it goes quiet.
        if (idle_ms == 0) SET(CURLOPT_TIMEOUT_MS, 120000L);
        else if (idle_ms > 0) {
            SET(CURLOPT_LOW_SPEED_LIMIT, 1L);
            SET(CURLOPT_LOW_SPEED_TIME, (long)((idle_ms + 999) / 1000));
        }
        SET(CURLOPT_POSTFIELDS, body);
        SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)body_length);
    } else {
        SET(CURLOPT_TIMEOUT_MS, 1000L);
        SET(CURLOPT_CUSTOMREQUEST, "DELETE");
    }
    SET(CURLOPT_WRITEFUNCTION, write_chunk);
    SET(CURLOPT_WRITEDATA, &receiver);
    struct stream header_receiver = {curl, header, keep_going, context};
    if (header) {
        SET(CURLOPT_HEADERFUNCTION, write_chunk);
        SET(CURLOPT_HEADERDATA, &header_receiver);
    }
#undef SET
    result = perform(curl, &receiver);
    if (result == CURLE_OK) result = curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response);
    else curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response);
done:
    *status = (int32_t)response;
    curl_easy_cleanup(curl);
    curl_slist_free_all(list);
    free(target);
    // Rattle's join can return before pthread TLS destructors run.
    OPENSSL_thread_stop();
    return result;
}

int32_t pi_http_stream(const char *url, size_t url_length, const char *body, size_t body_length,
                       const char *headers, size_t headers_length, pi_http_chunk chunk, void *context,
                       pi_http_continue keep_going, pi_http_chunk header, int32_t *status, int64_t idle_ms) {
    return request(url, url_length, body, body_length, headers, headers_length, chunk, context,
                   keep_going, header, status, 0, idle_ms);
}

int32_t pi_http_exchange(const char *url, size_t url_length, const char *body, size_t body_length,
                         const char *headers, size_t headers_length, pi_http_chunk chunk, void *context,
                         pi_http_continue keep_going, pi_http_chunk header, int32_t *status) {
    return request(url, url_length, body, body_length, headers, headers_length, chunk, context,
                keep_going, header, status, 0, 0);
}

int32_t pi_http_get(const char *url, size_t url_length, const char *headers, size_t headers_length,
                    pi_http_chunk chunk, void *context, pi_http_continue keep_going,
                    pi_http_chunk header, int32_t *status) {
    return request(url, url_length, NULL, 0, headers, headers_length, chunk, context,
                   keep_going, header, status, 1, 0);
}
