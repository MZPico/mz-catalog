// The screenshot card's heap for the RAM disks page: the Card page's 168 KB
#include <cstdint>
#include <cstdlib>
namespace rdpage { extern uint32_t rd_sim_ram_free; }
static struct Init { Init() { rdpage::rd_sim_ram_free = (getenv("RD_HEAP_KB") ? atoi(getenv("RD_HEAP_KB")) : 168) * 1024; } } g_init;
