# The MZPico card's firmware inside the browser emulator

The card's own code - the MZPico firmware's `src/mz_devices/unicard.cpp` with
the Settings pages - built as a static library and linked into mz800emu, so
the real menu, explorer and setup programs (MZPico-800-Manager) run in the
browser against the same code that answers them on the card. Ports 0x50/0x51
go to it instead of the emulated Unicard.

Status: a first working build (December 2026). The menu and Setup run in
Chromium; starting a program from the menu does not work yet (the card's
other devices are stubs, see below).

## Pieces

- `card_lib.cpp` - three C functions around the firmware's `UnicardDevice`:
  `mzpico_card_init(sd_dir, flash_dir)`, `mzpico_card_read(port)`,
  `mzpico_card_write(port, data)`. From the documentation screenshot card
  (mzpico-screens), which served the same device to the emulator over a pipe.
- `base/card-src/stubs/`, `stubs-extra/`, `rd_heap.cpp`, `chk_env.cpp` - what
  stands in for the hardware: FatFS over host directories, a Deluxe board
  with a Pico W, a WiFi network and scan list, a demo SD card identity, no
  cloud and no update server. They are a demo, not the card.
- `build-lib.sh <name> <firmware tree> <manager tree>` - compiles the firmware
  sources and the stubs into `<name>/card2/libmzpicocard.a` and builds the
  manager's `menu.mzf`, `explorer.mzf`, `setup.mzf` with z88dk (they are
  embedded in the library, as in the firmware). `MGR_BUILT=<dir>` reuses
  built `.mzf` files. For the browser: `CXX=em++ CC=emcc AR=emar
  EXTRA="-pthread -include $PWD/wasm_prefix.h"` (`wasm_prefix.h`: musl
  defines `PAGE_SIZE` and `NAME_MAX` as macros, the firmware has constants of
  those names). The firmware's mbedtls is needed (`MBEDTLS=<pico-sdk>/lib/mbedtls`
  when the firmware tree has no submodules checked out).
- `make_demo.py [custom]` - writes the demo card: `demo/sd` and `demo/flash`.

The snap z88dk sees its own `/tmp`: build under the home directory.

## Building

    FW=<MZPico-firmware at v0.8.0>   MGR=<MZPico-800-Manager at the commit the firmware pins>
    ./build-lib.sh native $FW $MGR                       # g++: for a native emulator, to compare with the card
    CXX=em++ CC=emcc AR=emar EXTRA="-pthread -include $PWD/wasm_prefix.h" \
        MGR_BUILT=native/manager/build ./build-lib.sh wasm $FW $MGR
    ../build-mz800emu-wasm.sh -DMZ_MZPICO_CARD_LIB=$PWD/wasm/card2/libmzpicocard.a

The emulator needs the `mzpico-card` branch of MZPico/mz800emu (the
`MZ_MZPICO_CARD_LIB` option; `wasm` plus two commits). At run time the card is
on when the environment variables `MZPICO_CARD_SD` and `MZPICO_CARD_FLASH` name
the two directories (in the page: `ENV` in `preRun`, the directories in the
in-memory file system); without them the build behaves as the plain one.

Checked natively with firmware v0.8.0 (manager 0ef3315): the 21 screenshots of
the documentation capture are pixel-identical between this library in process
and the same code as an external process.

## Known gaps

- A program picked in the menu or the explorer does not start: on the card the
  launch resets the MZ and serves the program through its floppy, Quick Disk
  or ROM devices, which are stubs here.
- WiFi, cloud and the firmware update are canned or absent.
- Nothing the visitor changes is kept: the card's files live in memory.

Licences: the firmware and the manager are Apache-2.0, the emulator GPL.
