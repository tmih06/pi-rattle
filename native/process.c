#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
typedef void (*pi_process_chunk)(void *, const char *, size_t);
typedef int32_t (*pi_process_cancel)(void *);

enum { EXIT_STDIO_GRACE_MS = 100 };

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return -1;
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int32_t pi_process_run(const char *packed, size_t length, int32_t timeout_ms,
                       pi_process_chunk chunk, pi_process_cancel cancel, void *context,
                       int32_t *exit_code, int64_t *exit_ms) {
    if (length == 0 || packed[length - 1] != 0) return -EINVAL;
    char *copy = malloc(length);
    char *argv[65] = {0};
    if (!copy) return -ENOMEM;
    memcpy(copy, packed, length);
    size_t count = 0;
    for (size_t offset = 0; offset < length; offset += strlen(copy + offset) + 1) {
        if (count == 64) { free(copy); return -E2BIG; }
        argv[count++] = copy + offset;
    }
    if (!argv[0][0]) { free(copy); return -EINVAL; }

    int fds[2] = {-1, -1};
    if (pipe2(fds, O_CLOEXEC) != 0) { free(copy); return -errno; }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    int error = posix_spawn_file_actions_init(&actions);
    int actions_ready = !error;
    if (!error) error = posix_spawnattr_init(&attrs);
    int attrs_ready = !error;
    if (!error) error = posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fds[1], STDOUT_FILENO);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fds[1], STDERR_FILENO);
    if (!error) error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP);
    if (!error) error = posix_spawnattr_setpgroup(&attrs, 0);
    pid_t pid;
    if (!error) error = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, environ);
    if (attrs_ready) posix_spawnattr_destroy(&attrs);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    free(copy);
    close(fds[1]);
    if (error) { close(fds[0]); return -error; }

    int64_t start = monotonic_ms();
    int64_t deadline = timeout_ms > 0 ? start + timeout_ms : 0;
    int status = 0;
    int finished = 0;
    int64_t idle_deadline = 0;
    struct pollfd output = {fds[0], POLLIN, 0};
    while (!finished || output.fd >= 0) {
        if (cancel && cancel(context)) { error = ECANCELED; break; }
        if (!finished) {
            pid_t waited = waitpid(pid, &status, WNOHANG);
            if (waited == pid) {
                finished = 1;
                int64_t exited = monotonic_ms();
                idle_deadline = exited + EXIT_STDIO_GRACE_MS;
                if (WIFEXITED(status)) {
                    *exit_code = WEXITSTATUS(status);
                    *exit_ms = exited - start;
                }
            }
            if (waited < 0 && errno != EINTR) { error = errno; break; }
        }
        if (finished && output.fd < 0) break;
        int wait = !finished ? 25 : -1;
        int64_t now = monotonic_ms();
        if (finished && (!deadline || idle_deadline < deadline)) {
            int64_t remaining = idle_deadline - now;
            if (remaining <= 0) break;
            wait = (int)remaining;
        }
        if (deadline) {
            int64_t remaining = deadline - now;
            if (remaining <= 0) { error = ETIMEDOUT; break; }
            if (wait < 0 || remaining < wait) wait = remaining > INT_MAX ? INT_MAX : (int)remaining;
        }
        if (cancel && (wait < 0 || wait > 25)) wait = 25;
        int ready = poll(&output, 1, wait);
        if (ready < 0) {
            if (errno == EINTR) continue;
            error = errno;
            break;
        }
        if (ready > 0) {
            char bytes[8192];
            ssize_t size = read(output.fd, bytes, sizeof(bytes));
            if (size > 0) {
                if (finished) idle_deadline = monotonic_ms() + EXIT_STDIO_GRACE_MS;
                chunk(context, bytes, (size_t)size);
            }
            else if (size == 0) { close(output.fd); output.fd = -1; }
            else if (errno != EINTR) { error = errno; break; }
        }
    }
    if (output.fd >= 0) close(output.fd);
    if (error) {
        kill(-pid, SIGKILL);
        if (!finished) while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
        if (error == ECANCELED) return -257;
        return error == ETIMEDOUT ? -256 : -error;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
