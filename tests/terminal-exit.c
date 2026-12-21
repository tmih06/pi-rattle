#include <stdint.h>
#include <stdlib.h>
#include <string.h>

int32_t pi_terminal_start(int32_t alternate);
void pi_terminal_stop(int32_t connected, const char *inline_finish, size_t inline_len);

int main(int argc, char **argv) {
    if (argc != 2 || pi_terminal_start(1) != 0) return 1;
    if (strcmp(argv[1], "stop") == 0) pi_terminal_stop(1, NULL, 0);
    exit(0);
}
