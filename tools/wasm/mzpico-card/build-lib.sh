#!/usr/bin/env bash
# Build the in-process MZPico card library: build-lib.sh <name> <firmware tree> <manager tree>
#   env: CXX, CC, AR (the Emscripten ones for the browser), EXTRA (flags, e.g. -pthread);
#   MGR_BUILT=<dir with menu/explorer/setup.mzf> skips the z88dk build
#   <name>/manager/build/*.mzf (z88dk) and <name>/card2/libmzpicocard.a (mzpico_card_init/read/write)
set -euo pipefail
CXX=${CXX:-c++}; CC=${CC:-cc}; AR=${AR:-ar}; EXTRA=${EXTRA:-}
# names the emulator has too (its own copy of the Sharp character tables): the card keeps its own
EXTRA="$EXTRA -Dsharpmz_cnv_from=mzpico_sharpmz_cnv_from -Dsharpmz_cnv_to=mzpico_sharpmz_cnv_to"
T="$(cd "$(dirname "$0")" && pwd)"
W="$T/$1"; FW="$2"; MGR="$3"
export PATH=$PATH:/snap/bin
rm -rf "$W/fw" "$W/manager" "$W/card2"
mkdir -p "$W/fw" "$W/manager" "$W/card2/obj"
cp -r "$FW/src" "$W/fw/src"
# NEW_LAST=1: the Drives, RAMdisks and Menu pages after Options, so the walks written before them navigate as they did
[ -n "${NEW_LAST:-}" ] && python3 - "$W" <<'PY2'
import sys
p=sys.argv[1]+"/fw/src/setup_form.cpp"
s=open(p).read().split("\n")
mv=[l for l in s if '{ K_FORM, "Drives", 0 }' in l or "rdpage::PAGE, 0 }" in l or "menu_page::LIST, 0 }" in l]
assert len(mv)==3
s=[l for l in s if l not in mv]
j=[k for k,l2 in enumerate(s) if "K_FORM, DEVICES, 0" in l2 or 'K_OPTIONS' in l2][-1]
s[j+1:j+1]=mv
open(p,"w").write("\n".join(s))
PY2
cp "$MGR"/*.c "$MGR"/*.h "$MGR"/CMakeLists.txt "$MGR"/check_tail.cmake "$W/manager/"
if [ -n "${MGR_BUILT:-}" ]; then mkdir -p "$W/manager/build" && cp "$MGR_BUILT"/*.mzf "$W/manager/build/"; else
( cd "$W/manager" && mkdir -p build && cd build && cmake .. > cfg.log && make -j4 > make.log 2>&1 ) || { tail -30 "$W/manager/build/make.log"; exit 1; }
fi
cp "$T/card_lib.cpp" "$T/net_relay_host.cpp" "$W/card2/" && cp -r "$T/base/card-src/stubs" "$W/card2/stubs"
[ -d "$T/stubs-extra" ] && cp -r "$T/stubs-extra/." "$W/card2/stubs/"
python3 - "$W" <<'PY'
import sys
W = sys.argv[1]
out = ['#pragma once', '#include <cstdint>', '// Screenshot card: the real menu, explorer and setup programs']
for n in ('menu', 'explorer', 'setup'):
    b = open(f'{W}/manager/build/{n}.mzf', 'rb').read()
    out.append(f'static const uint8_t mzf_{n}[{len(b)}] = {{{",".join(str(x) for x in b)}}};')
out.append('#include "../../fw/src/mzf_basic.hpp"')
open(f'{W}/card2/stubs/embedded_mzf.hpp', 'w').write('\n'.join(out) + '\n')
PY
cd "$W/card2"
R=../fw/src
DR=""; [ -f $R/mz_devices/unicard_draft.cpp ] && { DR="-DDRAFT"; cp "$FW/tests/unicard_sim/stubs/device.hpp" "$FW/tests/unicard_sim/stubs/clock.hpp" stubs/; }
cp "$FW/tests/unicard_sim/stubs/ff.h" "$FW/tests/unicard_sim/stubs/iniparser.h" stubs/
# the firmware's mbedtls (signature check of the Update page): its pico-sdk submodule, or MBEDTLS=<dir>
MB=${MBEDTLS:-$FW/external/pico-sdk/lib/mbedtls}
[ -f "$MB/library/ecdsa.c" ] || { echo "mbedtls not found in $MB: set MBEDTLS=<pico-sdk>/lib/mbedtls"; exit 1; }
C="$CXX $EXTRA $DR -std=c++17 -O1 -w -I $MB/include -DMBEDTLS_CONFIG_FILE=\"fw_mbedtls.h\" -DPICO_FLASH_SIZE_BYTES=2097152 -DMZPICO_FS_BASE=0xE0000 -DWIFI_SECRET_SIM -DUNICARD_HOST_SIM -DBOARD_DELUXE -DMZPICO_VERSION=\"v0.8.0\" -I stubs -I $R -I $R/mz_devices -I $R/byte_source"
$C -DUSE_PICO_W -c $R/mz_devices/unicard.cpp -o obj/unicard.o
$C -DUSE_PICO_W -c $R/ini_catalog.cpp -o obj/ini_catalog.o
[ -f $R/setup_form.cpp ] && $C -DUSE_PICO_W -c $R/setup_form.cpp -o obj/setup_form.o
[ -f $R/dev_ports.cpp ] && $C -c $R/dev_ports.cpp -o obj/dev_ports.o
[ -f $R/setup_picker.cpp ] && $C -DUSE_PICO_W -c $R/setup_picker.cpp -o obj/setup_picker.o
for f in $R/setup_page_*.cpp $R/setup_changes.cpp; do [ -f "$f" ] && $C -DUSE_PICO_W -c "$f" -o "obj/$(basename "$f").o"; done
[ -f $R/setup_page_ramdisks.cpp ] && $C -c "$T/rd_heap.cpp" -o obj/rd_heap.o
[ -f $R/mz_devices/setup_drives_live.cpp ] && $C -c $R/mz_devices/setup_drives_live.cpp -o obj/setup_drives_live.o
if [ -f $R/ini_check.cpp ]; then
  cp "$FW/tests/unicard_sim/stubs/ff_posix.cpp" stubs/ff_posix.cpp
  for f in ini_check ini_check_run; do $C -DUSE_PICO_W -c $R/$f.cpp -o obj/$f.o; done
  $C -c "$T/chk_env.cpp" -o obj/chk_env.o
fi
if [ -f $R/default_ini.h ]; then { echo '#include "default_ini.h"'; sed -n '/^const char mzpico_default_ini\[\] =/,/^    "\\r\\n";/p' $R/fatfs_disk.c; } > stubs/default_ini.cpp; $C -c stubs/default_ini.cpp -o obj/default_ini.o; fi
for f in ini_edit mz_devices/unicard_draft; do [ -f $R/$f.cpp ] && $C -DUSE_PICO_W -c $R/$f.cpp -o obj/$(basename $f).o; done
sed -i 's/^FRESULT f_write([^{]*{/& if (getenv("DEMO_FULL") \&\& access(getenv("DEMO_FULL"), 0) == 0) { *bw = 0; return FR_OK; }/; 1i #include <unistd.h>\n#include <cstdlib>' stubs/ff_posix.cpp
for f in ini_move wifi_secret mz_devices/unicard_wifi; do $C -c $R/$f.cpp -o obj/$(basename $f).o; done
for f in card_lib.cpp stubs/ff_posix.cpp stubs/posix_dir.cpp stubs/cow_stub.cpp $R/mz_devices/unicard_net.cpp net_relay_host.cpp $R/byte_source/cached_source.cpp $R/byte_source/fdc_dir_source.cpp; do   # net_relay_host.cpp includes the firmware's net_relay.cpp
    $C -c "$f" -o "obj/$(basename "$f").o"
done
$CC $EXTRA -O1 -w -I $R/byte_source -c $R/byte_source/sharpmz_ascii.c -o obj/sharpmz.o
[ -f $R/tz.c ] && $CC $EXTRA -O1 -w -I $R -c $R/tz.c -o obj/tz.o
# v0.8.0: the firmware update and receive pages (tests/unicard_sim/run.sh, UNICARD), with the firmware's mbedtls files
for f in mz_devices/unicard_update mz_devices/unicard_receive fw_image fw_session fw_sign fw_fetch piece_file receive fw_mark; do
    [ -f $R/$f.cpp ] && [ ! -f obj/$(basename $f).o ] && $C -DUSE_PICO_W -c $R/$f.cpp -o obj/$(basename $f).o
done
if [ -f "$FW/tests/unicard_sim/fw_stub.cpp" ]; then
    # the update's clock is the host's: the test stub counts 5 ms a call, and "the server does not
    # answer" after 30 s would take minutes
    sed 's|^uint32_t fw_update_ms(void) { return g_fw_ms += 5; }$|#include <chrono>\nuint32_t fw_update_ms(void) { return (uint32_t) std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }|' "$FW/tests/unicard_sim/fw_stub.cpp" > stubs/fw_stub.cpp
    grep -q steady_clock stubs/fw_stub.cpp || { echo "fw_stub.cpp: fw_update_ms not found"; exit 1; }
    $C -c stubs/fw_stub.cpp -o obj/fw_stub.o
fi
if [ -f $R/fw_mbedtls.h ]; then
    for f in sha256 ecdsa ecp ecp_curves bignum bignum_core platform_util constant_time asn1parse asn1write; do
        $CC $EXTRA -O2 -w -I $MB/include -DMBEDTLS_CONFIG_FILE=\"fw_mbedtls.h\" -I $R -c $MB/library/$f.c -o obj/mb_$f.o
    done
fi
rm -f libmzpicocard.a; $AR rcs libmzpicocard.a obj/*.o
echo "built $W/card2/libmzpicocard.a"
