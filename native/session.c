#define _POSIX_C_SOURCE 200809L
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <time.h>

size_t pi_session_timestamp(uint64_t millis, char *buffer, size_t capacity) {
    if (capacity < 25) return 0;
    time_t seconds = (time_t)(millis / 1000);
    struct tm utc;
    if (!gmtime_r(&seconds, &utc)) return 0;
    if (strftime(buffer, capacity, "%Y-%m-%dT%H:%M:%S", &utc) != 19) return 0;
    if (snprintf(buffer + 19, capacity - 19, ".%03uZ", (unsigned)(millis % 1000)) != 5) return 0;
    return 24;
}

int32_t pi_session_local_time(uint64_t millis, int32_t *fields) {
    time_t seconds = (time_t)(millis / 1000);
    struct tm local;
    if (!localtime_r(&seconds, &local)) return -1;
    fields[0] = local.tm_year + 1900;
    fields[1] = local.tm_mon + 1;
    fields[2] = local.tm_mday;
    fields[3] = local.tm_hour;
    fields[4] = local.tm_min;
    return 0;
}
