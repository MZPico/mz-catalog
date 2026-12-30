#pragma once
// Screenshot card: a plausible Deluxe Pico W, 2 MB, ini on sd:/, a SanDisk card
#include <cstdint>
#include <cstring>
constexpr unsigned CARD_INFO_SIZE = 64;
inline void put32_(uint8_t* p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
inline int g_restarts = 0;
inline void card_info(uint8_t out[CARD_INFO_SIZE]) {
    memset(out, 0, CARD_INFO_SIZE);
    out[0] = 3; out[1] = 0x81; out[2] = 2; out[3] = 1;
    const uint8_t id[8] = {0xE6, 0x61, 0x18, 0x60, 0x4B, 0x1A, 0x2C, 0x2F}; memcpy(out + 4, id, 8);
    put32_(out + 12, 1234);            // uptime 20 min 34 s
    put32_(out + 16, 168 * 1024);      // free heap
    put32_(out + 20, 1152); put32_(out + 24, 917);          // flash:/ KB
    out[28] = 1; out[29] = 3;
    put32_(out + 30, 30436352); put32_(out + 34, 28704768); // sd:/ KB (29.0 / 27.4 GB)
    out[38] = 0x03; memcpy(out + 39, "SD", 2); memcpy(out + 41, "SC32G", 5); out[46] = 0x80;
    put32_(out + 47, 0x1A2B3C4D); out[51] = 21; out[52] = 7;
    out[53] = 180;
    out[54] = 0x07;                    // sd ini + flash ini + sd bak
    out[55] = (uint8_t)g_restarts;
    out[56] = 2; put32_(out + 57, 300); // clock set by NTP 5 minutes ago
    out[61] = 0;                       // the [clock] timezone was understood
}
inline void card_restart(void) { g_restarts++; }
#include "ff.h"
inline int card_write_default_ini(const char* vol, FIL&) { return (!strcmp(vol, "sd:") || !strcmp(vol, "flash:")) ? 0 : 6; }
