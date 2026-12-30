#pragma once
#include <stdint.h>
#include <string>
#include <strings.h>
#include <vector>
#include <utility>
#include "common.hpp"
#include "iniparser.h"
#define REGISTER_MZ_DEVICE(CLASS)
constexpr uint8_t MAX_DEVICE_PORTS = 16;
constexpr int E_DEVICE_NO_MEMORY = 250;
class MZDevice {
public:
    struct ReadPortMapping { uint8_t port; int (*fn)(MZDevice*, uint8_t, uint8_t*, uint8_t); };
    struct WritePortMapping { uint8_t port; int (*fn)(MZDevice*, uint8_t, uint8_t, uint8_t); };
    virtual ~MZDevice() {}
    virtual int init() = 0;
    virtual int isInterrupt() = 0;
    virtual bool needsExwait() const = 0;
    virtual std::vector<uint8_t> getReadPorts() const = 0;
    virtual std::vector<uint8_t> getWritePorts() const = 0;
    virtual std::pair<std::vector<uint8_t>, std::vector<uint8_t>> applyBasePort(uint8_t) const { return {getReadPorts(), getWritePorts()}; }
    virtual int readConfig(dictionary*) = 0;
    virtual int flush() = 0;
    virtual void softReset() {}
    virtual bool supportedOnBoard() const { return true; }
    virtual int setAudioLevel(uint8_t, uint8_t) { return -1; }
    virtual int audioLevel(uint8_t) const { return -1; }
    const ReadPortMapping* getReadMappings() const { return readMappings; }
    const WritePortMapping* getWriteMappings() const { return writeMappings; }
    uint8_t getReadCount() const { return readPortCount; }
    uint8_t getWriteCount() const { return writePortCount; }
    std::string getDevID() const { return devID; }
    bool isEnabled() const { return enabled; }
    void Disable() { enabled = false; }
    void Enable() { enabled = true; }
    void initializePortMappings(const std::vector<uint8_t>& r, const std::vector<uint8_t>& w) {
        readPortCount = r.size(); for (uint8_t i = 0; i < readPortCount; ++i) readMappings[i].port = r[i];
        writePortCount = w.size(); for (uint8_t i = 0; i < writePortCount; ++i) writeMappings[i].port = w[i];
    }
protected:
    ReadPortMapping readMappings[MAX_DEVICE_PORTS]{};
    WritePortMapping writeMappings[MAX_DEVICE_PORTS]{};
    uint8_t readPortCount = 0, writePortCount = 0;
    std::string devID = "unicard";
    bool enabled = true;
};
// Screenshot card: psg and ctc are running sound devices (AUDIOSET accepted)
struct DemoSnd : MZDevice {
    explicit DemoSnd(const char* id) { devID = id; }
    int init() override { return 0; }
    int isInterrupt() override { return 0; }
    bool needsExwait() const override { return false; }
    std::vector<uint8_t> getReadPorts() const override { return {}; }
    std::vector<uint8_t> getWritePorts() const override { return {}; }
    int readConfig(dictionary*) override { return 0; }
    int flush() override { return 0; }
    uint8_t lv[8] = {20, 20, 80, 40, 60};
    int setAudioLevel(uint8_t c, uint8_t v) override { lv[c & 7] = v; return 0; }
    int audioLevel(uint8_t c) const override { return lv[c & 7]; }
};
class MZDeviceManager {
public:
    static inline MZDevice* candidate = nullptr;
    static MZDevice* findRunning(const char* id) {
        static DemoSnd psg("psg"), ctc("ctc");
        if (!strcasecmp(id, "psg")) return &psg;
        if (!strcasecmp(id, "ctc")) return &ctc;
        return nullptr;
    }
};
