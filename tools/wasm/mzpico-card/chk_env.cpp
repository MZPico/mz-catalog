// INICHECK's build: deluxe 2M W
#include "ini_check.hpp"
#include <cstring>
void ini_check_env(IniCheckEnv& e) {
    e = IniCheckEnv();
    e.deluxe = true; e.wifi = true; e.heap_total = 176144; e.heap_fixed = 16392;
    const uint16_t sizes[INIDEV_COUNT] = { 308, 848, 392, 316, 324, 4512, 412, 6800 };
    memcpy(e.obj_size, sizes, sizeof(sizes));
    e.file_source_size = 664; e.menu_size = 12042; e.explorer_size = 23029;
}
