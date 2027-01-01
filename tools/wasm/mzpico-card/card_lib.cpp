// MZPico card for mz800emu, in process: the firmware's real UnicardDevice
// (src/mz_devices/unicard.cpp, built as in the firmware's tests/unicard_sim)
// behind three C functions the emulator calls for ports 0x50/0x51.
// sd:/ and flash:/ are host directories (in the browser: the in-memory file
// system). From the documentation screenshot card (mzpico-screens, card.cpp),
// which served the same device over a pipe.
#include "unicard.hpp"
#include "device.hpp"
#include "file.hpp"
#include "config.hpp"
#include "setup_form.hpp"
#include "wifi_secret.hpp"
#include "fdc_dir_source.hpp"
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <strings.h>
#include <string>
#include <vector>
#include <fstream>
#include <unistd.h>

void ffstub_init(const char* sd, const char* fl);
FDCDevice* fdc = nullptr; QDDevice* qd = nullptr;
DEV_ENTRY devices[MAX_DEVICES]; uint8_t device_count = 0;
std::vector<std::pair<std::string, SectionConfig>> picoConfig;
std::string picoConfigPath;

static std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

// [menu] and [explorer] into picoConfig, as device_main1 does at boot
static void load_config(const std::string& ini) {
    std::ifstream f(ini); std::string line, sec;
    while (std::getline(f, line)) {
        line = trim(line);
        if (line.empty() || line[0] == ';' || line[0] == '#') continue;
        if (line[0] == '[') { sec = trim(line.substr(1, line.find(']') - 1)); continue; }
        size_t eq = line.find('=');
        if (eq == std::string::npos || (sec != "menu" && sec != "explorer")) continue;
        auto it = picoConfig.begin();
        for (; it != picoConfig.end(); ++it) if (it->first == sec) break;
        if (it == picoConfig.end()) { picoConfig.push_back({sec, {}}); it = picoConfig.end() - 1; }
        it->second.push_back({trim(line.substr(0, eq)), trim(line.substr(eq + 1))});
    }
}


static UnicardDevice* g_dev = nullptr;
void mzpico_net_pump();   // net_relay_host.cpp: the NET link's socket is the host's

// The card's floppy drives and Quick Disk are stand-ins here (stubs/device.hpp):
// they only remember what is mounted. The emulator has real ones, so every
// change is handed to it (mzpico_card_set_mount_hook): the ROM can then boot
// the disk the menu or the explorer has just mounted.
//   an image file        -> the emulator's drive opens the file
//   a folder, Quick Disk -> the emulator's own virtual Quick Disk serves the
//                           folder (kind 2); what the MZ saves lands in it
//   a folder, floppy     -> the firmware's FDCDirSource builds the disk
//                           (Disk BASIC or CP/M, as on the card) and it is
//                           read out once into a file for the emulator's
//                           drive: a copy made at mount time. What the MZ
//                           writes stays in that copy, not in the folder.
typedef void (*mzpico_mount_fn)(int kind, int drive, const char* host_path);   // kind 0 floppy image (drive 0-3), 1 Quick Disk image, 2 Quick Disk folder; "" = empty
static mzpico_mount_fn g_mount = nullptr;
static std::string g_root_sd, g_root_flash, g_seen_fd[4], g_seen_qd;
static bool g_seen_any = false;

static std::string host_path_of(const std::string& p) {
    if (p.empty()) return "";
    if (!strncasecmp(p.c_str(), "sd:", 3)) return g_root_sd + p.substr(3);
    if (!strncasecmp(p.c_str(), "flash:", 6)) return g_root_flash + p.substr(6);
    return "";
}

static std::string folder_disk(int d, const std::string& p) {
    const uint8_t cfg = fdc->fs_cfg[d];
    const FDCDirSource::Fs fs = cfg == 1 ? FDCDirSource::Fs::BASIC : cfg == 2 ? FDCDirSource::Fs::CPM : FDCDirSource::detectFs(p);
    fdc->fs_now[d] = fs == FDCDirSource::Fs::BASIC ? 1 : 2;       // what the Drives page shows
    FDCDirSource src(p, fs, 512);
    if (!src.valid()) return "";
    const char* tmp = getenv("TMPDIR");
    const std::string out = std::string(tmp && *tmp ? tmp : "/tmp") + "/mzpico-card-" + std::to_string((int) getpid()) + "-folder" + char('1' + d) + ".dsk";
    FILE* f = fopen(out.c_str(), "wb");
    if (!f) return "";
    uint8_t buf[512];
    uint32_t left = src.size();
    bool ok = src.seek(0) == 0;
    while (ok && left) {
        uint32_t n = 0;
        ok = src.get(buf, left < sizeof buf ? left : (uint32_t) sizeof buf, n) == 0 && n && fwrite(buf, 1, n, f) == n;
        left -= ok ? n : 0;
    }
    fclose(f);
    if (!ok) { remove(out.c_str()); return ""; }
    return out;
}

static void sync_mounts(bool all) {
    if (!g_mount || !fdc || !qd) return;
    for (int d = 0; d < 4; d++) {
        const std::string& p = fdc->currentImage(d);
        const std::string key = (fdc->dir[d] ? "D" : "F") + p;
        if (!all && key == g_seen_fd[d]) continue;
        g_seen_fd[d] = key;
        g_mount(0, d, (fdc->dir[d] ? folder_disk(d, p) : host_path_of(p)).c_str());
    }
    const bool qdir = qd->isDirMount();
    const std::string key = (qdir ? "D" : "F") + (qd->hasDisk() ? qd->currentImage() : std::string());
    if (all || key != g_seen_qd) { g_seen_qd = key; g_mount(qdir ? 2 : 1, 0, host_path_of(key.substr(1)).c_str()); }
    g_seen_any = true;
}

extern "C" void mzpico_card_set_mount_hook(mzpico_mount_fn fn) { g_mount = fn; sync_mounts(true); }

// ---- the cloud: cloud:/ in the explorer ----
// On the card core 0 fetches a folder list or a file from api.mzpico.com and
// calls back when it has it. Here the host of the card does the fetching (in
// the browser: the page) and this file keeps the firmware's side of it:
// cloud_submit_dir/file take a request and hand it to the host
// (mzpico_card_set_cloud_hook), the host answers with mzpico_card_cloud_done
// from any thread, and the answer is delivered to the firmware's sink and
// callback on the emulation thread, at the next access of the card's ports
// (the MZ program polls them while it waits). One request at a time, as on
// the card. Without a host hook the requests are refused (cloud busy).
#include <mutex>
typedef void (*mzpico_cloud_fn)(int id, int kind, const char* path);   // kind 0 = folder list, 1 = file, 2 = a plain GET (the firmware update); path as the card sends it to the server ("/mz-800", "/firmware/latest?board=deluxe_2m_w")
static mzpico_cloud_fn g_cloud = nullptr;
static struct { int id; int kind; CloudDirSink* dir; CloudFileSink* file; CloudCompleteFn done; void* ctx; bool busy; bool root; CloudRawSink* raw; } g_creq = {};
static int g_creq_ids = 0;
static std::mutex g_cloud_mx;
static bool g_cloud_ready = false;
static int g_cloud_result = 0;
static std::vector<uint8_t> g_cloud_data;

// cloud_fs.cpp normalize_cloud_path: without the device prefix, with a leading slash
static std::string cloud_path(const char* path) {
    const char* p = path ? path : "/";
    const char* colon = strchr(p, ':'); const char* slash = strchr(p, '/');
    if (colon && (!slash || colon < slash)) p = colon + 1;
    if (!*p) p = "/";
    return *p == '/' ? std::string(p) : "/" + std::string(p);
}

static bool cloud_submit(int kind, const char* path, CloudDirSink* dir, CloudFileSink* file, CloudCompleteFn done, void* ctx) {
    if (!g_cloud || g_creq.busy) return false;
    { std::lock_guard<std::mutex> l(g_cloud_mx); g_cloud_ready = false; g_cloud_data.clear(); }
    const std::string p = cloud_path(path);
    g_creq = { ++g_creq_ids, kind, dir, file, done, ctx, true, p == "/", nullptr };
    g_cloud(g_creq.id, kind, p.c_str());
    return true;
}
// The firmware update's question (fw_fetch.cpp): the address and its query as they are, the answer's
// body as it comes. On the card this is the update server at api.mzpico.com.
bool cloud_submit_raw(const char* url, CloudRawSink* sink, CloudCompleteFn done, void* ctx) {
    if (!g_cloud || g_creq.busy || !url || !sink) return false;
    { std::lock_guard<std::mutex> l(g_cloud_mx); g_cloud_ready = false; g_cloud_data.clear(); }
    g_creq = { ++g_creq_ids, 2, nullptr, nullptr, done, ctx, true, false, sink };
    g_cloud(g_creq.id, 2, url);
    return true;
}
bool cloud_submit_dir(const char* path, CloudDirSink* sink, CloudCompleteFn done, void* ctx) { return cloud_submit(0, path, sink, nullptr, done, ctx); }
bool cloud_submit_file(const char* path, CloudFileSink* sink, CloudCompleteFn done, void* ctx) { return cloud_submit(1, path, nullptr, sink, done, ctx); }

// The host's answer: result 0 or a CLOUD_ERR_ code. A folder list is text, a
// line an entry: "D<name>\n" a folder, "F<name>\t<size>\n" a file. A file is
// its bytes. Any thread.
extern "C" void mzpico_card_cloud_done(int id, int result, const uint8_t* data, uint32_t len) {
    std::lock_guard<std::mutex> l(g_cloud_mx);
    if (!g_creq.busy || id != g_creq.id) return;
    g_cloud_data.assign(data, data + (data ? len : 0));
    g_cloud_result = result;
    g_cloud_ready = true;
}

// On the emulation thread: deliver a finished request to the firmware.
static void cloud_pump() {
    if (!g_creq.busy) return;
    std::vector<uint8_t> data; int rc;
    {
        std::lock_guard<std::mutex> l(g_cloud_mx);
        if (!g_cloud_ready) return;
        g_cloud_ready = false; data.swap(g_cloud_data); rc = g_cloud_result;
    }
    g_creq.busy = false;
    if (g_creq.kind == 2) {
        // as cloud_submit_raw on the card: the body, cut at the buffer; length says how much there was
        CloudRawSink* s = g_creq.raw;
        if (rc == 0) {
            s->length = (uint32_t) data.size();
            if (!data.empty()) memcpy(s->buffer, data.data(), data.size() < s->capacity ? data.size() : s->capacity);
        }
    } else if (rc == 0 && g_creq.kind == 0) {
        // as cloud_fs.cpp parse_cloud_directory_json: ".." first in every folder but the root
        if (!g_creq.root) g_creq.dir->add(g_creq.dir->ctx, "..", 2, true, 0);
        const char* p = (const char*) data.data(); const char* end = p + data.size();
        while (p < end) {
            const char* nl = (const char*) memchr(p, '\n', end - p); if (!nl) nl = end;
            if (nl - p >= 2 && (*p == 'D' || *p == 'F')) {
                const char* name = p + 1; const char* tab = (const char*) memchr(name, '\t', nl - name);
                const size_t n = (tab ? tab : nl) - name;
                const uint32_t size = tab ? (uint32_t) strtoul(std::string(tab + 1, nl).c_str(), nullptr, 10) : 0;
                if (n > 0) g_creq.dir->add(g_creq.dir->ctx, name, n, *p == 'D', size);
            }
            p = nl + 1;
        }
    } else if (rc == 0) {
        // as cloud_download: an MZF, its header and the body length the header announces
        CloudFileSink* s = g_creq.file;
        if (data.size() < 128) rc = CLOUD_ERR_INVALID;
        else {
            const uint32_t total = 128 + (data[18] | (data[19] << 8));
            if (data.size() < total) rc = CLOUD_ERR_INVALID;
            else if (total > s->capacity) rc = CLOUD_ERR_TOO_LARGE;
            else {
                if (!s->segs) memcpy(s->buffer, data.data(), total);
                else for (uint32_t off = 0; off < total; off += CLOUD_SEG_SIZE)
                    memcpy(s->segs[off >> CLOUD_SEG_SHIFT], data.data() + off, total - off < CLOUD_SEG_SIZE ? total - off : CLOUD_SEG_SIZE);
                s->length = total;
            }
        }
    }
    if (g_creq.done) g_creq.done(g_creq.ctx, rc, "");
}

// With a host that fetches, the card has its third volume, as a card on WiFi has.
extern "C" void mzpico_card_set_cloud_hook(mzpico_cloud_fn fn) {
    g_cloud = fn;
    if (!fn) return;
    for (uint8_t i = 0; i < device_count; i++) if (!strcmp(devices[i].name, "cloud")) return;
    if (device_count < MAX_DEVICES) strcpy(devices[device_count++].name, "cloud");
}

extern "C" int mzpico_card_init(const char* sd_dir, const char* flash_dir) {
    if (g_dev) return 0;
    if (!sd_dir || !flash_dir) return 2;
    ffstub_init(sd_dir, flash_dir);
    g_root_sd = sd_dir; g_root_flash = flash_dir;
    strcpy(devices[0].name, "sd"); strcpy(devices[1].name, "flash"); device_count = 2;
    if (getenv("NOSD")) { strcpy(devices[0].name, "flash"); device_count = 1; }
    const bool on_flash = getenv("NOSD") || access((std::string(sd_dir) + "/mzpico.ini").c_str(), 0) != 0;   // as boot looks for it
    picoConfigPath = on_flash ? "flash:/mzpico.ini" : "sd:/mzpico.ini";
    load_config(std::string(on_flash ? flash_dir : sd_dir) + "/mzpico.ini");
    {   // the WiFi password, as boot and core 0's first join read it (boot keeps no [cloud] in picoConfig)
        std::string plain, enc, a, v; bool in = false;
        std::ifstream f(std::string(sd_dir) + "/mzpico.ini"); std::string l;
        while (std::getline(f, l)) {
            const int t = form::ini_line(l.data(), l.data() + l.size(), a, v);
            if (t == 1) in = a == "cloud";
            else if (t == 2 && in) { if (a == "wifi_password") plain = v; if (a == "wifi_password_enc") enc = v; }
        }
        char pass[64] = "";
        wifi_secret::boot(plain.c_str(), enc.c_str());
        wifi_secret::boot_resolve(pass, sizeof(pass));
    }
    static FDCDevice fdcdev; static QDDevice qddev; fdc = &fdcdev; qd = &qddev;
    {   // the drives as the ini configures them: [fdc] image_disk1..4, [qd] image
        std::string a, v, sec, l;
        std::ifstream f(std::string(on_flash ? flash_dir : sd_dir) + "/mzpico.ini");
        while (std::getline(f, l)) {
            const int t = form::ini_line(l.data(), l.data() + l.size(), a, v);
            if (t == 1) { sec = a; continue; }
            if (t != 2 || v.empty()) continue;
            if (sec == "fdc" && a.size() == 11 && a.compare(0, 10, "image_disk") == 0 && a[10] >= '1' && a[10] <= '4') {
                const uint8_t d = a[10] - '1';
                fdcdev.setDriveConfig(d, v.c_str(), 0, false); fdcdev.setDriveContent(d, v.c_str());
            } else if (sec == "qd" && a == "image") {
#ifdef DRAFT
                qddev.setConfig(v, false);
#else
                qddev.setConfigPath(v);
#endif
                qddev.setDriveContent(v);
            }
        }
    }
    g_dev = new UnicardDevice();
    g_dev->init();
    g_dev->readConfig(nullptr);
    // the demo clock (as NTP set it): RTCSETD 21.12.2026, RTCSETT 10:24:00
    auto w = [&](uint8_t port, uint8_t v) { g_dev->getWriteMappings()[port & 1].fn(g_dev, port, v, 0); };
    w(0x50, 0x60); w(0x51, 21); w(0x51, 12); w(0x51, 2026 - 1980);
    w(0x50, 0x61); w(0x51, 10); w(0x51, 24); w(0x51, 0);
    return 0;
}

extern "C" uint8_t mzpico_card_read(uint16_t port) {
    uint8_t v = 0xFF;
    if (!g_dev) return v;
    cloud_pump(); mzpico_net_pump();
    g_dev->getReadMappings()[port & 1].fn(g_dev, (uint8_t) port, &v, (uint8_t) (port >> 8));
    return v;
}

extern "C" void mzpico_card_write(uint16_t port, uint8_t data) {
    if (!g_dev) return;
    cloud_pump(); mzpico_net_pump();
    g_dev->getWriteMappings()[port & 1].fn(g_dev, (uint8_t) port, data, (uint8_t) (port >> 8));
    sync_mounts(false);
}
