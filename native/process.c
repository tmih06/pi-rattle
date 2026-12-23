#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <openssl/evp.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
typedef void (*pi_process_chunk)(void *, const char *, size_t);
typedef int32_t (*pi_process_cancel)(void *);

int32_t pi_executable_open(const char *bytes, size_t length) {
    int fd = memfd_create("pi-rattle-tool", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) return -errno;
    while (length) {
        ssize_t count = write(fd, bytes, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { close(fd); return -EIO; }
        bytes += count;
        length -= (size_t)count;
    }
    if (fchmod(fd, 0500) || fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) < 0) {
        int error = errno;
        close(fd);
        return -error;
    }
    return fd;
}

void pi_executable_close(int32_t fd) { close(fd); }

extern const char pi_embedded_fd[], pi_embedded_fd_end[], pi_embedded_rg[], pi_embedded_rg_end[];

int32_t pi_search_tool_open(int32_t fd) {
    const char *start = fd ? pi_embedded_fd : pi_embedded_rg;
    const char *end = fd ? pi_embedded_fd_end : pi_embedded_rg_end;
    return pi_executable_open(start, (uintptr_t)end - (uintptr_t)start);
}

static char managed_bin[PATH_MAX];

void pi_configure_managed_bin(const char *path, size_t length) {
    if (length >= sizeof(managed_bin)) return;
    memcpy(managed_bin, path, length);
    managed_bin[length] = 0;
}

size_t pi_managed_bin(char *path, size_t capacity) {
    size_t length = strlen(managed_bin);
    if (length > capacity) return 0;
    memcpy(path, managed_bin, length);
    return length;
}

enum { EXIT_STDIO_GRACE_MS = 100 };

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return -1;
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int32_t pi_process_clipboard(const char *packed, size_t length, const char *data, size_t size) {
    if (!length || packed[length - 1] != 0) return 0;
    char *copy = malloc(length);
    if (!copy) return 0;
    memcpy(copy, packed, length);
    char *argv[8] = {0};
    size_t argc = 0;
    for (size_t offset = 0; offset < length; offset += strlen(copy + offset) + 1) {
        if (argc == 7) { free(copy); return 0; }
        argv[argc++] = copy + offset;
    }
    int fd = memfd_create("pi-clipboard", MFD_CLOEXEC);
    if (fd < 0) { free(copy); return 0; }
    while (size) {
        ssize_t count = write(fd, data, size);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { close(fd); free(copy); return 0; }
        data += count;
        size -= (size_t)count;
    }
    if (lseek(fd, 0, SEEK_SET) < 0) { close(fd); free(copy); return 0; }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    int error = posix_spawn_file_actions_init(&actions);
    int actions_ready = !error;
    if (!error) error = posix_spawnattr_init(&attrs);
    int attrs_ready = !error;
    if (!error) error = posix_spawn_file_actions_addchdir_np(&actions, "/");
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fd, STDIN_FILENO);
    if (!error) error = posix_spawn_file_actions_addopen(&actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, STDOUT_FILENO, STDERR_FILENO);
    if (!error) error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETSID);
    pid_t pid;
    if (!error) error = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, environ);
    if (attrs_ready) posix_spawnattr_destroy(&attrs);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    free(copy);
    close(fd);
    if (error) return 0;
    int64_t deadline = monotonic_ms() + 5000;
    while (monotonic_ms() < deadline) {
        int status;
        pid_t waited = waitpid(pid, &status, WNOHANG);
        if (waited == pid) return WIFEXITED(status) && WEXITSTATUS(status) == 0;
        if (waited < 0 && errno != EINTR) return 0;
        struct timespec interval = {0, 10000000};
        nanosleep(&interval, NULL);
    }
    kill(pid, SIGKILL);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    return 0;
}

/* The environment with `overrides` applied: `KEY=value` sets a variable and `KEY` removes it. */
static char **changed_env(const char *overrides, size_t length) {
    size_t base = 0, extra = 0;
    while (environ[base]) base++;
    for (size_t i = 0; i < length; i += strlen(overrides + i) + 1) extra++;
    char **env = calloc(base + extra + 1, sizeof(*env));
    if (!env) return NULL;
    memcpy(env, environ, base * sizeof(*env));
    for (size_t i = 0; i < length; i += strlen(overrides + i) + 1) {
        const char *entry = overrides + i;
        const char *equals = strchr(entry, '=');
        size_t key_length = equals ? (size_t)(equals - entry) : strlen(entry);
        size_t index = 0;
        while (env[index] && (strncmp(env[index], entry, key_length) || env[index][key_length] != '=')) index++;
        if (equals) env[index] = (char *)entry;
        else for (; env[index]; index++) env[index] = env[index + 1];
    }
    return env;
}

/* Runs a program in `cwd`, or in the current directory when it is empty. Its errors arrive with its output, or, when
   `errors` is a buffer, are kept apart: the first `*errors_length` bytes, and how many were written. */
int32_t pi_process_run(const char *packed, size_t length, const char *cwd, int32_t timeout_ms,
                       pi_process_chunk chunk, pi_process_cancel cancel, void *context,
                       const char *overrides, size_t env_length,
                       char *errors, size_t *errors_length,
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

    char **env = env_length ? changed_env(overrides, env_length) : environ;
    if (!env) { free(copy); return -ENOMEM; }
    int error;
    int fds[2] = {-1, -1};
    if (pipe2(fds, O_CLOEXEC) != 0) { error = errno; free(copy); if (env_length) free(env); return -error; }
    int errors_fd = errors ? memfd_create("pi-errors", MFD_CLOEXEC) : -1;
    if (errors && errors_fd < 0) {
        error = errno;
        free(copy);
        if (env_length) free(env);
        close(fds[0]);
        close(fds[1]);
        return -error;
    }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    error = posix_spawn_file_actions_init(&actions);
    int actions_ready = !error;
    if (!error) error = posix_spawnattr_init(&attrs);
    int attrs_ready = !error;
    if (!error) error = posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fds[1], STDOUT_FILENO);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, errors ? errors_fd : fds[1], STDERR_FILENO);
    if (!error && *cwd) error = posix_spawn_file_actions_addchdir_np(&actions, cwd);
    if (!error) error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP);
    if (!error) error = posix_spawnattr_setpgroup(&attrs, 0);
    pid_t pid;
    if (!error) error = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, env);
    if (attrs_ready) posix_spawnattr_destroy(&attrs);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    free(copy);
    if (env_length) free(env);
    close(fds[1]);
    if (error) { close(fds[0]); if (errors) close(errors_fd); return -error; }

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
    if (errors) {
        ssize_t size = pread(errors_fd, errors, *errors_length, 0);
        *errors_length = size > 0 ? (size_t)size : 0;
        close(errors_fd);
    }
    if (error) {
        kill(-pid, SIGKILL);
        if (!finished) while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
        if (error == ECANCELED) return -257;
        return error == ETIMEDOUT ? -256 : -error;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

int32_t pi_duplex_open(const char *packed, size_t length, const char *cwd,
                       const char *overrides, size_t env_length, int32_t *child) {
    if (!length || packed[length - 1] || !packed[0]) return -1;
    char *argv[65] = {0};
    size_t count = 0;
    for (size_t i = 0; i < length; i += strlen(packed + i) + 1) {
        if (count == 64) return -1;
        argv[count++] = (char *)packed + i;
    }
    int fds[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds)) return -1;
    char **env = env_length ? changed_env(overrides, env_length) : environ;
    if (!env) { close(fds[0]); close(fds[1]); return -1; }
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    int error = posix_spawn_file_actions_init(&actions);
    int actions_ready = !error;
    if (!error) error = posix_spawnattr_init(&attrs);
    int attrs_ready = !error;
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fds[1], STDIN_FILENO);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, fds[1], STDOUT_FILENO);
    if (!error) error = posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    if (!error && *cwd) error = posix_spawn_file_actions_addchdir_np(&actions, cwd);
    if (!error) error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP);
    if (!error) error = posix_spawnattr_setpgroup(&attrs, 0);
    pid_t pid;
    if (!error) error = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, env);
    if (attrs_ready) posix_spawnattr_destroy(&attrs);
    if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    close(fds[1]);
    if (env_length) free(env);
    if (error) { close(fds[0]); return -error; }
    *child = pid;
    return fds[0];
}

static int duplex_ready(int fd, short events, int64_t deadline) {
    struct pollfd pollfd = {fd, events, 0};
    for (;;) {
        int64_t remaining = deadline - monotonic_ms();
        if (remaining <= 0) return 0;
        int result = poll(&pollfd, 1, (int)remaining);
        if (result < 0 && errno == EINTR) continue;
        return result > 0;
    }
}

int32_t pi_duplex_write(int32_t fd, const char *bytes, size_t size) {
    int64_t deadline = monotonic_ms() + 10000;
    while (size && duplex_ready(fd, POLLOUT, deadline)) {
        ssize_t sent = send(fd, bytes, size, MSG_DONTWAIT | MSG_NOSIGNAL);
        if (sent < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (sent <= 0) return -1;
        bytes += sent;
        size -= (size_t)sent;
    }
    return size ? -1 : 0;
}

int32_t pi_duplex_read(int32_t fd, char *bytes, size_t size) {
    int64_t deadline = monotonic_ms() + 10000;
    while (duplex_ready(fd, POLLIN, deadline)) {
        ssize_t count = recv(fd, bytes, size, MSG_DONTWAIT);
        if (count < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        return (int32_t)count;
    }
    return -1;
}

int32_t pi_duplex_try_read(int32_t fd, char *bytes, size_t size) {
    ssize_t count;
    do { count = recv(fd, bytes, size, MSG_DONTWAIT); } while (count < 0 && errno == EINTR);
    return count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) ? 0 : (int32_t)count;
}

void pi_duplex_close(int32_t fd, int32_t child) {
    close(fd);
    kill(-child, SIGKILL);
    while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
}

/* Whether this process may use `path` in `mode` (access(2)): 0 or the error number. */
int32_t pi_path_access(const char *path, int32_t mode) {
    return access(path, mode) ? errno : 0;
}

typedef void (*pi_capture_chunk)(void *, const char *, size_t, int32_t);

/* Splits `packed`, whose strings end in NUL, into a list that ends in NULL. */
static char **unpack(const char *packed, size_t length) {
    size_t count = 0;
    for (size_t i = 0; i < length; i += strlen(packed + i) + 1) count++;
    char **list = calloc(count + 1, sizeof(*list));
    if (!list) return NULL;
    count = 0;
    for (size_t i = 0; i < length; i += strlen(packed + i) + 1) list[count++] = (char *)packed + i;
    return list;
}

/* Runs a program for an extension, with `input` to read, or with this process's streams when `inherit` is set. Hands out
   its output (0) and its errors (1) apart. `env` replaces the environment unless it is NULL. Returns the exit code, 256
   and the signal that ended it, or an error number below 0. `*killed` says that the time or `cancel` ended it. */
int32_t pi_process_capture(const char *packed, size_t length, const char *cwd, const char *env, size_t env_length,
                           const char *input, size_t input_length, int64_t timeout_ms, int32_t inherit,
                           pi_capture_chunk chunk, pi_process_cancel cancel, void *context, int32_t *killed) {
    if (!length || packed[length - 1] || !packed[0]) return -EINVAL;
    char **argv = unpack(packed, length);
    char **variables = env ? unpack(env, env_length) : environ;
    int in = -1, out[2] = {-1, -1}, err[2] = {-1, -1};
    int error = argv && variables ? 0 : ENOMEM;
    if (!error && !inherit) {
        in = memfd_create("pi-input", MFD_CLOEXEC);
        if (in < 0 || pipe2(out, O_CLOEXEC) || pipe2(err, O_CLOEXEC)) error = errno;
        for (size_t at = 0; !error && at < input_length;) {
            ssize_t count = write(in, input + at, input_length - at);
            if (count > 0) at += (size_t)count;
            else if (errno != EINTR) error = errno;
        }
        if (!error && lseek(in, 0, SEEK_SET) < 0) error = errno;
    }
    pid_t pid = -1;
    if (!error) {
        posix_spawn_file_actions_t actions;
        posix_spawnattr_t attrs;
        error = posix_spawn_file_actions_init(&actions);
        int actions_ready = !error;
        if (!error) error = posix_spawnattr_init(&attrs);
        int attrs_ready = !error;
        if (!error && !inherit) error = posix_spawn_file_actions_adddup2(&actions, in, STDIN_FILENO);
        if (!error && !inherit) error = posix_spawn_file_actions_adddup2(&actions, out[1], STDOUT_FILENO);
        if (!error && !inherit) error = posix_spawn_file_actions_adddup2(&actions, err[1], STDERR_FILENO);
        if (!error && *cwd) error = posix_spawn_file_actions_addchdir_np(&actions, cwd);
        if (!error && !inherit) error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP);
        if (!error && !inherit) error = posix_spawnattr_setpgroup(&attrs, 0);
        if (!error) error = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, variables);
        if (attrs_ready) posix_spawnattr_destroy(&attrs);
        if (actions_ready) posix_spawn_file_actions_destroy(&actions);
    }
    free(argv);
    if (env) free(variables);
    if (in >= 0) close(in);
    if (out[1] >= 0) close(out[1]);
    if (err[1] >= 0) close(err[1]);
    if (error) {
        if (out[0] >= 0) close(out[0]);
        if (err[0] >= 0) close(err[0]);
        return -error;
    }
    int64_t deadline = timeout_ms > 0 ? monotonic_ms() + timeout_ms : INT64_MAX;
    int64_t idle_deadline = INT64_MAX;
    int status = 0, finished = 0;
    struct pollfd streams[2] = {{out[0], POLLIN, 0}, {err[0], POLLIN, 0}};
    while (!finished || streams[0].fd >= 0 || streams[1].fd >= 0) {
        int64_t now = monotonic_ms();
        if (!finished && (now >= deadline || (cancel && cancel(context)))) {
            /* It may clean up first, and what ignores that is killed. */
            kill(inherit ? pid : -pid, *killed ? SIGKILL : SIGTERM);
            deadline = *killed ? INT64_MAX : now + 5000;
            cancel = NULL;
            *killed = 1;
        }
        if (!finished && waitpid(pid, &status, WNOHANG) == pid) {
            finished = 1;
            idle_deadline = now + EXIT_STDIO_GRACE_MS;
        }
        if (now >= idle_deadline) break;
        int ready = poll(streams, 2, finished ? (int)(idle_deadline - now) : 10);
        for (int i = 0; ready > 0 && i < 2; i++) {
            if (streams[i].fd < 0 || !streams[i].revents) continue;
            char bytes[8192];
            ssize_t size = read(streams[i].fd, bytes, sizeof(bytes));
            if (size > 0) {
                chunk(context, bytes, (size_t)size, i);
                if (finished) idle_deadline = monotonic_ms() + EXIT_STDIO_GRACE_MS;
            } else if (size == 0 || errno != EINTR) {
                close(streams[i].fd);
                streams[i].fd = -1;
            }
        }
    }
    for (int i = 0; i < 2; i++) if (streams[i].fd >= 0) close(streams[i].fd);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 256 + WTERMSIG(status);
}

int32_t pi_kill(int32_t pid, int32_t number) { return kill(pid, number) ? errno : 0; }

int32_t pi_random(uint8_t *bytes, size_t size) {
    while (size) {
        ssize_t count = getrandom(bytes, size, 0);
        if (count < 0 && errno != EINTR) return errno;
        if (count > 0) { bytes += count; size -= (size_t)count; }
    }
    return 0;
}

/* The digest of `data`, whose size is returned, or 0 for an unknown algorithm. `digest` holds 64 bytes. */
int32_t pi_hash(const char *algorithm, const uint8_t *data, size_t size, uint8_t *digest) {
    const EVP_MD *kind = EVP_get_digestbyname(algorithm);
    unsigned int length = 0;
    return kind && EVP_MD_get_size(kind) <= 64 && EVP_Digest(data, size, digest, &length, kind, NULL) ? (int32_t)length : 0;
}

size_t pi_uname(int32_t field, char *text, size_t capacity) {
    struct utsname names;
    if (uname(&names)) return 0;
    const char *value = field == 0 ? names.release : field == 1 ? names.nodename : names.version;
    size_t length = strlen(value);
    if (length > capacity) return 0;
    memcpy(text, value, length);
    return length;
}

// Tells the programs that this one starts who started them.
void pi_name_agent(void) {
    setenv("PI_CODING_AGENT", "true", 1);
    setenv("AI_AGENT", "pi", 1);
}

int32_t pi_chmod(const char *path, int32_t mode) { return chmod(path, (mode_t)mode) ? errno : 0; }
