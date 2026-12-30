# Building the browser emulator (mz800emu → WebAssembly)

Offline, one-time recipe (not part of the site build). Requires Emscripten
≥ 6.0 (`~/src/emsdk`), meson, ninja, cmake, and source trees under `~/src/`:
`SDL3-3.4.14`, `SDL3_image-3.4.4`, `minizip-ng`, `libffi-3.8.0`,
`glib-2.82.5`, `json-glib-1.10.6`, and the `mzpico-card` branch of mz800emu
(the `wasm` branch plus the MZPico card bridge).

1. Apply `sdl3-emscripten-audio-buffer.patch` and
   `sdl3-emscripten-host-fullscreen.patch` to the SDL3 tree (the second one
   stops SDL exiting a fullscreen that belongs to the hosting page).
2. Compile the stub archives once into the sysroot:
   `emcc -pthread -O2 -c stubs/resolv_stub.c && emar rcs $SYS/lib/libresolv.a resolv_stub.o`
   (same for `spawn_stub.c` → `libmzwasmstubs.a`).
3. Apply `deps-patches/glib-2.82.5-wasm-callback-types.patch` to the glib
   tree (see below), then `./build-wasm-deps.sh` — zlib, SDL3, SDL3_image,
   minizip-ng, glib, json-glib (libffi first:
   `emconfigure ./configure --host=wasm32-unknown-emscripten`).
4. `./build-mz800emu-wasm.sh` — emits `mz800emu.{js,wasm,data}`; copy them to
   `site/public/play/emu/`.

Testing: `coop-server.py <dir> <port>` serves with the COOP/COEP headers the
pthread build needs; drive a headful Chromium (`--remote-debugging-port=9222
--autoplay-policy=no-user-gesture-required`) with `cdp-play.mjs` /
`cdp-probe.mjs`. Headless Chromium does not deliver animation frames to the
emulator — it only looks hung. `cdp-worker-profile.mjs` CPU-profiles the
pthread workers (build with `--profiling-funcs` for symbol names). Snap-packaged
Chromium: add `--ignore-gpu-blocklist --enable-unsafe-swiftshader` (WSLg's GPU
is blocklisted for WebGL2 and the emulator would never draw), and keep files
you hand to it (e.g. a `.mzs` for the import test) under `~`, not `/tmp` —
the snap has its own `/tmp`.

## glib patch (`deps-patches/`)

WebAssembly checks the type of every indirect call, and glib 2.82 calls some
callbacks through a wider function type than they have: `g_slist_free_full`,
`g_list_free_full` and `g_queue_free_full` call a one-argument
`GDestroyNotify` as a two-argument `GFunc`, and `g_array_sort`,
`g_ptr_array_sort`, `g_list_sort`, `g_slist_sort`, the `*_insert_sorted`
calls and `g_tree_new` call a two-argument `GCompareFunc` as a three-argument
`GCompareDataFunc`. Natively that is harmless; in the browser it traps
("unreachable" / "function signature mismatch"). It first bit the snapshot
loader (XML parsing, then the checksum's sorted entry list).
`glib-2.82.5-wasm-callback-types.patch` calls the destroy notifiers directly
and routes the comparators through a small adapter that carries them in
`user_data`. glib is LGPL; this patch is the complete change to it.

## Emulator patch series (`patches/`)

The shipped `mz800emu.{js,wasm,data}` are built from upstream
[mz800emu](https://github.com/michalhucik/mz800emu) at commit `706a74e5`
(2026-12-30, five commits after v2.0.9) plus the patches in `patches/`, in order (`git am patches/*.patch`
on a checkout of that commit reproduces the `mzpico-card` branch, which is also
published at https://github.com/MZPico/mz800emu/tree/mzpico-card; its first 32
patches are the `wasm` branch). The last four are the MZPico card bridge: the
card's own firmware answers ports 0x50/0x51 when the build links its code
(`-DMZ_MZPICO_CARD_LIB`, see `mzpico-card/README.md`), which the shipped build
does. They contain the
Emscripten port (main loop, GLES 3.0 context, no curl/version check,
screen-upload changes, ImGui backend tweaks), `--kiosk`,
`--cmthack-autofile`, the 8255 PA7/556 cursor-timer fix, a
fixed-size SDL window (the Emscripten backend would follow browser resize
events and shrink the GL buffer to the CSS size) and an attribute-less GL
screen blit (`MZ_WASM_IMGUI_QUAD=1` restores ImGui's quad, which a Samsung
Xclipse 940 / ANGLE-Vulkan driver renders half-corrupted).

The series was rebased from upstream `cfe2bb3acd19` (2026-08-24) in December
2026. Upstream had by then taken over what four audio-callback patches and
the `--run-mzf` bootstrap patches did (its bootstrap reproduces the monitor
ROM's program-entry state itself; a program is entered with interrupts
disabled, as after a tape load), so those patches are gone, and so are
`MZ800EMU_REALTIME` (headless runs are paced in real time upstream) and the
`regions_list` limit fix. The tracepoint pipe commands are now
`tracepoint_add` / `tracepoint_clear` / `tracepoint_read` /
`tracepoint_config` (upstream has its own `trace_read`). The build preloads
the fonts of upstream's new UI (Inter, JetBrains Mono, Lucide, DroidSans;
not the 16 MB NotoSansJP).

Native debugging recipe used for the bootstrap work: build natively
(`cmake --build build --target mz800emu`), run the GUI under WSLg with
`--kiosk --mcp-tcp-port 23800` (kiosk avoids modal dialogs that block the
MCP channel; delete `mz800-breakpoints.bpt` between runs — breakpoints
persist), load through the real ROM with `--cmthack-autofile <mzf>` + key
`C`, `bp_add` at the exec address, then compare `get_periph_*`,
`get_cpu_interrupt_bus`, `mem_read` and the VRAM snapshot written by
`trace_start cputrack` + `trace_save` against a `--run-mzf` run.
