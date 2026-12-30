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
#include <cstdio>
#include <cstring>
#include <string>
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

extern "C" int mzpico_card_init(const char* sd_dir, const char* flash_dir) {
    if (g_dev) return 0;
    if (!sd_dir || !flash_dir) return 2;
    ffstub_init(sd_dir, flash_dir);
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
    // as the demo ini configures them
    fdcdev.setDriveConfig(0, "sd:/disks/cpm.dsk", 0, false); fdcdev.setDriveContent(0, "sd:/disks/cpm.dsk");
    fdcdev.setDriveConfig(1, "sd:/disks/basic.dsk", 0, false); fdcdev.setDriveContent(1, "sd:/disks/basic.dsk");
#ifdef DRAFT
    qddev.setConfig("sd:/qd/demo.mzq", false);
#else
    qddev.setConfigPath("sd:/qd/demo.mzq");
#endif
    qddev.setDriveContent("sd:/qd/demo.mzq");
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
    if (g_dev) g_dev->getReadMappings()[port & 1].fn(g_dev, (uint8_t) port, &v, (uint8_t) (port >> 8));
    return v;
}

extern "C" void mzpico_card_write(uint16_t port, uint8_t data) {
    if (g_dev) g_dev->getWriteMappings()[port & 1].fn(g_dev, (uint8_t) port, data, (uint8_t) (port >> 8));
}
