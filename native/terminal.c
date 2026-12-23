#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static struct termios original;
static int active, fullscreen, modify_other_keys;
static volatile sig_atomic_t interrupted;
static const int signals[] = {SIGHUP, SIGINT, SIGTERM};
static struct sigaction previous[sizeof(signals) / sizeof(*signals)];

static void interrupt(int signal) { interrupted = signal; }

void pi_terminal_take_resume_token(void (*receive)(void *, const char *, size_t), void *output) {
    const char *token = getenv("OSC7577_TOKEN");
    if (token && *token) receive(output, token, strlen(token));
    unsetenv("OSC7577_TOKEN");
}

static int terminal_write_bytes(const char *text, size_t left) {
    while (left) {
        ssize_t count = write(STDOUT_FILENO, text, left);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        text += count;
        left -= (size_t)count;
    }
    return 0;
}

static int terminal_write(const char *text) {
    return terminal_write_bytes(text, strlen(text));
}

int32_t pi_terminal_modify_other_keys(int32_t enabled) {
    if (terminal_write(enabled ? "\x1b[>4;2m" : "\x1b[>4;0m") < 0) return -1;
    modify_other_keys = enabled;
    return 0;
}

void pi_terminal_stop(int32_t connected, const char *inline_finish, size_t inline_len) {
    if (!active) return;
    active = 0;
    if (connected) {
        terminal_write("\x1b[<u\x1b[?2004l");
        if (modify_other_keys) terminal_write("\x1b[>4;0m");
        if (fullscreen) terminal_write("\x1b[?1049l\x1b[?25h");
        else if (inline_len) terminal_write_bytes(inline_finish, inline_len);
        else terminal_write("\x1b[?25h");
    }
    modify_other_keys = 0;
    tcsetattr(STDIN_FILENO, TCSAFLUSH, &original);
    for (size_t i = 0; i < sizeof(signals) / sizeof(*signals); i++)
        sigaction(signals[i], &previous[i], NULL);
}

static void terminal_exit(void) { pi_terminal_stop(1, NULL, 0); }

int32_t pi_terminal_start(int32_t alternate) {
    static int exit_registered;
    if (active || tcgetattr(STDIN_FILENO, &original) < 0) return -1;
    if (!exit_registered) {
        if (atexit(terminal_exit) != 0) return -1;
        exit_registered = 1;
    }
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = interrupt;
    sigemptyset(&action.sa_mask);
    interrupted = 0;
    size_t count = 0;
    for (; count < sizeof(signals) / sizeof(*signals); count++) {
        if (sigaction(signals[count], &action, &previous[count]) < 0) break;
    }
    if (count == sizeof(signals) / sizeof(*signals)) {
        struct termios raw = original;
        cfmakeraw(&raw);
        raw.c_cc[VMIN] = 0;
        raw.c_cc[VTIME] = 1;
        if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) == 0) {
            active = 1;
            fullscreen = alternate != 0;
            if (terminal_write(fullscreen ? "\x1b[?1049h\x1b[?2004h\x1b[>7u" : "\x1b[?2004h\x1b[>7u") == 0)
                return 0;
            pi_terminal_stop(1, NULL, 0);
            return -1;
        }
    }
    while (count) {
        count--;
        sigaction(signals[count], &previous[count], NULL);
    }
    return -1;
}

/* Prompts of commands outside the interactive mode take keys one by one, without an echo. */
static struct termios line_original;
static int line_active;

void pi_terminal_line_stop(void) {
    if (!line_active) return;
    line_active = 0;
    tcsetattr(STDIN_FILENO, TCSADRAIN, &line_original);
}

int32_t pi_terminal_line_start(void) {
    static int exit_registered;
    if (line_active || tcgetattr(STDIN_FILENO, &line_original) < 0) return -1;
    if (!exit_registered && atexit(pi_terminal_line_stop) != 0) return -1;
    exit_registered = 1;
    struct termios keys = line_original;
    keys.c_lflag &= ~(tcflag_t)(ICANON | ECHO | ISIG | IEXTEN);
    keys.c_iflag &= ~(tcflag_t)(ICRNL | IXON);
    keys.c_cc[VMIN] = 0;
    keys.c_cc[VTIME] = 0;
    if (tcsetattr(STDIN_FILENO, TCSADRAIN, &keys) < 0) return -1;
    line_active = 1;
    return 0;
}

/* Waits up to `timeout` milliseconds for keys. Returns how many bytes came, or -1 if none can come any more. */
int32_t pi_terminal_line_read(uint8_t *bytes, size_t size, int32_t timeout) {
    struct pollfd input = {STDIN_FILENO, POLLIN, 0};
    int ready = poll(&input, 1, timeout);
    if (ready == 0 || (ready < 0 && errno == EINTR)) return 0;
    if (ready < 0) return -1;
    ssize_t count = read(STDIN_FILENO, bytes, size);
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) return 0;
    return count <= 0 ? -1 : (int32_t)count;
}

int32_t pi_terminal_alternate(int32_t alternate) {
    if (!active || fullscreen == (alternate != 0)) return 0;
    fullscreen = alternate != 0;
    // Each screen has keyboard modes of its own.
    return terminal_write(fullscreen ? "\x1b[<u\x1b[?1049h\x1b[>7u" : "\x1b[<u\x1b[?1049l\x1b[>7u");
}

/* Creates a directory of the user's own from a name that ends in XXXXXX. */
int32_t pi_terminal_private_directory(char *name) { return mkdtemp(name) ? 0 : -1; }

/* Runs a program that has the terminal to itself. Returns its exit code, 256 plus the signal that ended it, or -1 if it
   can't be started. */
int32_t pi_terminal_run(const char *packed, size_t length) {
    char *argv[65] = {0};
    size_t count = 0;
    for (size_t offset = 0; offset < length; offset += strlen(packed + offset) + 1) {
        if (count == 64) return -1;
        argv[count++] = (char *)packed + offset;
    }
    if (count == 0) return -1;
    struct sigaction ignore, before[2];
    memset(&ignore, 0, sizeof(ignore));
    ignore.sa_handler = SIG_IGN;
    sigemptyset(&ignore.sa_mask);
    sigaction(SIGINT, &ignore, &before[0]);
    sigaction(SIGQUIT, &ignore, &before[1]);
    posix_spawnattr_t attributes;
    sigset_t defaults;
    sigemptyset(&defaults);
    sigaddset(&defaults, SIGINT);
    sigaddset(&defaults, SIGQUIT);
    sigaddset(&defaults, SIGPIPE);
    pid_t child;
    int status = 0;
    int32_t result = -1;
    if (posix_spawnattr_init(&attributes) == 0) {
        posix_spawnattr_setsigdefault(&attributes, &defaults);
        posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGDEF);
        if (posix_spawnp(&child, argv[0], NULL, &attributes, argv, environ) == 0) {
            pid_t waited;
            while ((waited = waitpid(child, &status, 0)) < 0 && errno == EINTR) {}
            if (waited == child) result = WIFSIGNALED(status) ? 256 + WTERMSIG(status) : WEXITSTATUS(status);
        }
        posix_spawnattr_destroy(&attributes);
    }
    sigaction(SIGINT, &before[0], NULL);
    sigaction(SIGQUIT, &before[1], NULL);
    return result;
}

/* Stops the whole job until the shell continues it. */
void pi_terminal_suspend(void) {
    struct sigaction ignore, before;
    memset(&ignore, 0, sizeof(ignore));
    ignore.sa_handler = SIG_IGN;
    sigemptyset(&ignore.sa_mask);
    sigaction(SIGINT, &ignore, &before);
    kill(0, SIGTSTP);
    sigaction(SIGINT, &before, NULL);
}

int32_t pi_terminal_signal(void) { return interrupted; }

static volatile sig_atomic_t output_failed;

static int output_lost(void) {
    if (output_failed) return 1;
    struct pollfd output = { .fd = STDOUT_FILENO, .events = 0 };
    return poll(&output, 1, 0) > 0 && (output.revents & (POLLERR | POLLHUP)) != 0;
}

int32_t pi_terminal_disconnected(void) {
    struct termios current;
    return (tcgetattr(STDIN_FILENO, &current) < 0 &&
        (errno == EIO || errno == ENOTTY || errno == ENOTCONN)) || output_lost();
}

int32_t pi_terminal_write(const char *text, size_t len) {
    while (len > 0) {
        ssize_t written = write(STDOUT_FILENO, text, len);
        if (written < 0) {
            struct pollfd output = { .fd = STDOUT_FILENO, .events = POLLOUT };
            if (errno == EINTR) continue;
            if (errno == EAGAIN && poll(&output, 1, -1) >= 0) continue;
            if (errno == EIO || errno == EPIPE) output_failed = 1;
            return -1;
        }
        text += written;
        len -= (size_t)written;
    }
    return 0;
}

static void lost_exit(int signal) {
    (void)signal;
    _exit(128 + SIGHUP);
}

/* Ends the process as a hangup unless session cleanup finishes first. */
void pi_terminal_bound_exit(uint32_t seconds) {
    signal(SIGALRM, lost_exit);
    alarm(seconds);
}

static void *watch_cleanup(void *seconds) {
    while (!pi_terminal_disconnected()) poll(NULL, 0, 50);
    pi_terminal_bound_exit((uint32_t)(uintptr_t)seconds);
    return NULL;
}

/* A signal's session cleanup may take its time, unless the terminal goes away meanwhile. */
void pi_terminal_watch_cleanup(uint32_t seconds) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, watch_cleanup, (void *)(uintptr_t)seconds) == 0) pthread_detach(thread);
}

uint32_t pi_terminal_size(void) {
    struct winsize size;
    if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) < 0) return 0;
    return ((uint32_t)size.ws_row << 16) | size.ws_col;
}

int32_t pi_terminal_input_pending(void) {
    struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
    return poll(&input, 1, 0) > 0 && (input.revents & POLLIN) != 0;
}

int32_t pi_terminal_read(uint8_t *byte, int32_t escape_timeout) {
    struct termios current;
    if (interrupted) return -1;
    if (escape_timeout > 0) {
        struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
        int ready = poll(&input, 1, escape_timeout);
        if (ready <= 0) return ready;
    }
    if (output_lost()) return -2;
    ssize_t result = tcgetattr(STDIN_FILENO, &current);
    if (result == 0) result = read(STDIN_FILENO, byte, 1);
    if (result < 0 && (errno == EIO || errno == ENOTTY || errno == ENOTCONN)) return -2;
    return (int32_t)result;
}
