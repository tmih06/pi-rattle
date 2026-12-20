#include <stdint.h>
#include <stdio.h>

uint8_t pi_write_banner(void) {
    return puts("pi-rattle: Phase 1 native skeleton") == EOF ? 1 : 0;
}
