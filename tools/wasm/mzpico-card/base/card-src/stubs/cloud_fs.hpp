#pragma once
// Screenshot card: a Pico W connected to "HomeNet", with a scan list
#include <cstdint>
#include <cstring>
#include "wifi_secret.hpp"
enum class CloudWifiState : uint8_t { INIT = 0, STARTING, CONNECTING, CONNECTED, DISCONNECTED, ERROR, NOT_SUPPORTED };
inline char g_demo_ssid[33] = "HomeNet";
#include <cstdlib>
inline CloudWifiState cloud_wifi_state(void) { if (getenv("NOWIFI")) return CloudWifiState::NOT_SUPPORTED; return wifi_secret::unreadable() ? CloudWifiState::ERROR : CloudWifiState::CONNECTED; }
inline void cloud_wifi_ip(uint8_t out[4]) { const bool up = !wifi_secret::unreadable(); out[0] = up ? 192 : 0; out[1] = up ? 168 : 0; out[2] = up; out[3] = up ? 42 : 0; }
inline void cloud_wifi_ssid(char *out, unsigned n) { if (n) { strncpy(out, g_demo_ssid, n - 1); out[n - 1] = 0; } }
inline bool cloud_wifi_change(const char *ssid, const char *) { strncpy(g_demo_ssid, ssid, 32); g_demo_ssid[32] = 0; return true; }
inline char g_demo_old[33];
inline bool cloud_wifi_remember(const char *ssid, const char *) { strncpy(g_demo_old, ssid, 32); return true; }
inline void cloud_wifi_revert(void) { strcpy(g_demo_ssid, g_demo_old); }
constexpr unsigned CLOUD_SSID_MAX = 32, CLOUD_PASS_MAX = 63;
enum { CLOUD_ERR_NOT_CONNECTED = 1, CLOUD_ERR_TIMEOUT = 2, CLOUD_ERR_FAILED = 3, CLOUD_ERR_TOO_LARGE = 4, CLOUD_ERR_BUSY = 5, CLOUD_ERR_NO_MEMORY = 6, CLOUD_ERR_INVALID = 7 };
#include <cstddef>
struct CloudDirSink { void *ctx; void (*add)(void *ctx, const char *name, size_t name_len, bool is_dir, uint32_t size); };
constexpr uint32_t CLOUD_SEG_SHIFT = 10;
constexpr uint32_t CLOUD_SEG_SIZE = 1u << CLOUD_SEG_SHIFT;
struct CloudFileSink { uint8_t *buffer; uint32_t capacity; uint32_t length; uint8_t *const *segs; };
typedef void (*CloudCompleteFn)(void *ctx, int result, const char *msg);
// card_lib.cpp: handed to the host of the card (the page fetches), false without one
bool cloud_submit_dir(const char *, CloudDirSink *, CloudCompleteFn, void *);
bool cloud_submit_file(const char *, CloudFileSink *, CloudCompleteFn, void *);
struct CloudRawSink { uint8_t *buffer; uint32_t capacity; uint32_t length; };
// v0.8.0 firmware update (fw_fetch.cpp): a plain GET of a small answer. card_lib.cpp: handed to
// the host of the card like the two above, false without one
bool cloud_submit_raw(const char *, CloudRawSink *, CloudCompleteFn, void *);
struct CloudScanResult { char ssid[33]; int8_t rssi; uint8_t auth; uint8_t channel; };
constexpr int CLOUD_SCAN_MAX = 16;
inline const CloudScanResult g_demo_scan[] = {
    {"HomeNet", -41, 4, 6}, {"MZ-800 Club", -55, 4, 1}, {"Neighbour_5G", -63, 4, 11},
    {"CafeFree", -70, 0, 3}, {"Printer-DIRECT", -76, 4, 6}, {"Garden", -84, 4, 9},
};
inline bool cloud_wifi_scan(CloudCompleteFn done, void *ctx) { if (done) done(ctx, 0, ""); return true; }
inline int cloud_wifi_scan_results(const CloudScanResult **out) { *out = g_demo_scan; return 6; }
