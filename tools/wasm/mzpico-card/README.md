# The MZPico card's firmware inside the browser emulator

The card's own code - the MZPico firmware's `src/mz_devices/unicard.cpp` with
the Settings pages - built as a static library and linked into mz800emu, so
the real menu, explorer and setup programs (MZPico-800-Manager) run in the
browser against the same code that answers them on the card. Ports 0x50/0x51
go to it instead of the emulated Unicard.

Status (December 2026): the menu, the explorer and Setup run in Chromium, and
programs start from them: a tape file is read through the card's ports, a
floppy or Quick Disk image (or a folder mounted as one) is put into the
emulator's own drive and booted by the ROM.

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
- `net_relay_host.cpp` - the card's NET link (multiplayer over the relay). It
  includes the firmware's `net_relay.cpp` for core 1's half (the queues, the
  records, the open and close between the cores) and plays core 0 itself:
  the socket belongs to the host. In the browser `cardfw.ts` (`attachCardNet`)
  opens the WebSocket to the site's relay and passes the lines both ways.
- `make_demo.py [custom]` - the demo card of the documentation screenshots
  (made-up files): `demo/sd` and `demo/flash`.
- `make_live_demo.py <catalog root> <out dir>` - the card of the live page:
  programs from the catalog (the titles shown on the site that need no special
  machine, and Bloxorz), a Quick Disk image made of two of them, the
  explorer's state, `demo.json` for the page.

The snap z88dk sees its own `/tmp`: build under the home directory.

## Building

    FW=<MZPico-firmware at v0.8.0>   MGR=<MZPico-800-Manager at the commit the firmware pins>
    ./build-lib.sh native $FW $MGR                       # g++: for a native emulator, to compare with the card
    CXX=em++ CC=emcc AR=emar EXTRA="-pthread -include $PWD/wasm_prefix.h" \
        MGR_BUILT=native/manager/build ./build-lib.sh wasm $FW $MGR
    ../build-mz800emu-wasm.sh -DMZ_MZPICO_CARD_LIB=$PWD/wasm/card2/libmzpicocard.a

The emulator needs the `mzpico-card` branch of MZPico/mz800emu (the
`MZ_MZPICO_CARD_LIB` option; `wasm` plus the card bridge commits). At run time the card is
on when the environment variables `MZPICO_CARD_SD` and `MZPICO_CARD_FLASH` name
the two directories (in the page: `ENV` in `preRun`, the directories in the
in-memory file system); without them the build behaves as the plain one.

Checked natively with firmware v0.8.0 (manager 0ef3315): the 21 screenshots of
the documentation capture are pixel-identical between this library in process
and the same code as an external process.

## On the site

- `site/public/play/card/` - the demo card (`make_live_demo.py . site/public/play/card`,
  with `menu.mzf` from the manager build beside it) as static files.
- `site/src/lib/mz/cardfw.ts` - fetches the card and lays it out for the
  emulator: the two environment variables, the directories, the menu program.
- The Studio: the MZPico card switched on ("Behave as an MZPico") is this
  firmware; the visitor's files are in `sd:/studio`, and the machine starts in
  the card's menu when no program was chosen. The emulated Unicard is then
  left unplugged (`toIni(machine, { firmware: true })`).
- The Card page: a live demo, started on request.
- The play pages are unchanged: their MZPico card is still the emulator's own
  imitation (`mzpico_mode`), with its own bridge to the relay (`mznet.ts`).
- Network play works with the firmware too (BomberNet is on the demo card):
  the relay is the site's, at the same origin. A browser cannot send the
  card's User-Agent, so the relay does not see `netq/1` and paces its input
  lines as for an old card.

## Known gaps

- The card's floppy and Quick Disk are stand-ins: what the card mounts goes
  to the emulator's drive through `mzpico_card_set_mount_hook`. An image file
  is opened by the emulator's drive. A folder as the Quick Disk is served by
  the emulator's own virtual Quick Disk (not the firmware's `QDDirSource`):
  programs load from it and what the MZ saves lands in the folder. A folder in
  a floppy drive is built by the firmware's `FDCDirSource` (Disk BASIC or
  CP/M, as on the card) and read out once into a temporary image: a copy made
  at mount time, so what the MZ writes to that disk does not reach the folder.
- The card's RAM disks, SRAM disk and sound devices are not there (the
  emulator's own RAM disk and sound are).
- WiFi is canned (a network called HomeNet, a made-up scan list). The cloud
  is real in the browser: the card's requests go to the page through
  `Module.mzpicoCloud` and `cardfw.ts` answers them - a folder list and a
  file from `/legacy-api.json`, the file api.mzpico.com answers real cards
  from, and the firmware update's question "which version is the latest"
  (Setup, Update) from `/firmware/latest` of the site itself, where the site's
  Worker runs the update server's own code (`workers/api-shim/firmware.js`).
  The update's file is not handed out: a browser has nothing to install it
  into, and Download ends with "The server does not answer" after the
  firmware's 30 s. Natively nobody answers and `cloud:/` is not there.
- Nothing the visitor changes is kept: the card's files live in memory.

Licences: the firmware and the manager are Apache-2.0, the emulator GPL.
