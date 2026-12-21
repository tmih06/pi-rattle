#define _GNU_SOURCE
#include <locale.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#include <wchar.h>

static struct termios original;
static volatile sig_atomic_t interrupted;
static locale_t width_locale;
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
        if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) == 0) {
            width_locale = newlocale(LC_CTYPE_MASK, "C.UTF-8", (locale_t)0);
            return 0;
        }
    }
    while (count) {
        count--;
        sigaction(signals[count], &previous[count], NULL);
    }
    return -1;
}

void pi_terminal_stop(void) {
    if (width_locale) freelocale(width_locale);
    width_locale = (locale_t)0;
    tcsetattr(STDIN_FILENO, TCSAFLUSH, &original);
    for (size_t i = 0; i < sizeof(signals) / sizeof(*signals); i++)
        sigaction(signals[i], &previous[i], NULL);
}

int32_t pi_terminal_signal(void) { return interrupted; }

uint32_t pi_terminal_size(void) {
    struct winsize size;
    if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) < 0) return 0;
    return ((uint32_t)size.ws_row << 16) | size.ws_col;
}

uint32_t pi_terminal_char_width(uint32_t codepoint) {
    if (codepoint < 128 || !width_locale) return 1;
    locale_t old = uselocale(width_locale);
    int width = wcwidth((wchar_t)codepoint);
    uselocale(old);
    return width < 0 ? 1 : (uint32_t)width;
}

int32_t pi_terminal_read(uint8_t *byte) {
    struct termios current;
    if (interrupted || tcgetattr(STDIN_FILENO, &current) < 0) return -1;
    return (int32_t)read(STDIN_FILENO, byte, 1);
}
