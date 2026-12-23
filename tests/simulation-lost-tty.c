#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

/* Fails one kind of terminal call, named by PI_FAULT_CALL, with the error number in
 * PI_FAULT_ERRNO once the file named by PI_FAULT_FILE exists. */
static int failing(const char *call) {
    const char *file = getenv("PI_FAULT_FILE"), *name = getenv("PI_FAULT_CALL"), *code = getenv("PI_FAULT_ERRNO");
    int saved = errno;
    if (!file || !name || !code || strcmp(name, call) != 0 || access(file, F_OK) != 0) {
        errno = saved;
        return 0;
    }
    errno = atoi(code);
    return 1;
}

int tcgetattr(int fd, struct termios *settings) {
    int (*real)(int, struct termios *) = dlsym(RTLD_NEXT, "tcgetattr");
    return failing("tcgetattr") ? -1 : real(fd, settings);
}

ssize_t read(int fd, void *bytes, size_t len) {
    ssize_t (*real)(int, void *, size_t) = dlsym(RTLD_NEXT, "read");
    return fd == STDIN_FILENO && failing("read") ? -1 : real(fd, bytes, len);
}

ssize_t write(int fd, const void *bytes, size_t len) {
    ssize_t (*real)(int, const void *, size_t) = dlsym(RTLD_NEXT, "write");
    return fd == STDOUT_FILENO && failing("write") ? -1 : real(fd, bytes, len);
}
