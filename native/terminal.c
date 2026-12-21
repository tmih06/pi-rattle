#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

static struct termios original;
static volatile sig_atomic_t interrupted;
static const int signals[] = {SIGHUP, SIGINT, SIGTERM};
static struct sigaction previous[sizeof(signals) / sizeof(*signals)];

static void interrupt(int signal) { interrupted = signal; }

int32_t pi_terminal_start(void) {
    if (tcgetattr(STDIN_FILENO, &original) < 0) return -1;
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
        if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) == 0) return 0;
    }
    while (count) {
        count--;
        sigaction(signals[count], &previous[count], NULL);
    }
    return -1;
}

void pi_terminal_stop(void) {
    tcsetattr(STDIN_FILENO, TCSAFLUSH, &original);
    for (size_t i = 0; i < sizeof(signals) / sizeof(*signals); i++)
        sigaction(signals[i], &previous[i], NULL);
}

int32_t pi_terminal_signal(void) { return interrupted; }

int32_t pi_terminal_disconnected(void) {
    struct termios current;
    return tcgetattr(STDIN_FILENO, &current) < 0 &&
        (errno == EIO || errno == ENOTTY || errno == ENOTCONN);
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

int32_t pi_terminal_read(uint8_t *byte) {
    struct termios current;
    if (interrupted) return -1;
    ssize_t result = tcgetattr(STDIN_FILENO, &current);
    if (result == 0) result = read(STDIN_FILENO, byte, 1);
    if (result < 0 && (errno == EIO || errno == ENOTTY || errno == ENOTCONN)) return -2;
    return (int32_t)result;
}
