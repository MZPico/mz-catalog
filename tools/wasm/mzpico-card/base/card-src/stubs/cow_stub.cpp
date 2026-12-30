// Screenshot card: no COW RAM disk, nothing to lend
#include <cstdint>
bool cow_loan(uint8_t**, uint32_t) { return false; }
void cow_unloan(uint8_t* const*, uint32_t) {}
bool cow_abandon_loan(uint8_t* const*, uint32_t, const volatile bool*) { return false; }
void cow_reap_abandoned(void) {}
uint32_t cow_lendable(void) { return 0; }
