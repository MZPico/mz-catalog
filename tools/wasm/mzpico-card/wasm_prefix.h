/* Emscripten (musl) defines these as macros in <limits.h>; the firmware has form::PAGE_SIZE and menu_page::NAME_MAX */
#include <limits.h>
#undef PAGE_SIZE
#undef NAME_MAX
