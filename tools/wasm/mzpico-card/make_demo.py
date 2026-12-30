#!/usr/bin/env python3
"""Demo sd:/ and flash:/ for the screenshot card (re-runnable)."""
import os, shutil, struct, random, sys
W = os.path.dirname(os.path.abspath(__file__))
D = os.path.join(W, 'demo')
shutil.rmtree(D, ignore_errors=True)
sd, fl = os.path.join(D, 'sd'), os.path.join(D, 'flash')
random.seed(800)

def mzf(path, name, size, load=0x1200, exe=0x1200, attr=1):
    hdr = bytearray(128); hdr[0] = attr
    n = name.upper().encode()[:16]; hdr[1:1 + len(n)] = n; hdr[1 + len(n):18] = b'\r' * (17 - len(n))
    struct.pack_into('<HHH', hdr, 18, size, load, exe)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'wb').write(bytes(hdr) + bytes(random.randrange(256) for _ in range(size)))

def dsk(path, tracks=80, sides=2):
    h = bytearray(256)
    h[0:34] = b'EXTENDED CPC DSK File\r\nDisk-Info\r\n'
    h[0x22:0x30] = b'MZPico demo   '
    h[0x30] = tracks; h[0x31] = sides
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'wb').write(bytes(h) + bytes(4096))

ini = """; MZPico configuration
[menu]
MENU_ENTRIES
[sramdisk]
image=@menu

[fdc]
image_disk1=sd:/disks/cpm.dsk
image_disk2=sd:/disks/basic.dsk

[qd]
image=sd:/qd/demo.mzq

[pico_rd]
image=flash:/pico_rd.img

[pico_mgr]

[psg]
volume=20

[ctc]
volume=20
pan=50

[clock]
timezone=CET-1CEST,M3.5.0,M10.5.0/3

[cloud]
wifi_ssid=HomeNet
wifi_password=secret1234
"""
# [menu]: "default" = exactly the firmware's built-in default ini
# (src/fatfs_disk.c mzpico_default_ini), "custom" = with your own entries
DEFAULT_MENU = "key_b=Basic|@basic\nkey_e=Explorer|@explorer\n;key_1=My game|sd:/games/game.mzf\n"
CUSTOM_MENU = ("key_b=Basic|@basic\nkey_e=Explorer|@explorer\nkey_1=Flappy|sd:/games/flappy.mzf\n"
               "key_2=CP/M 2.2|sd:/disks/cpm.dsk\nkey_3=Quick Disk demo|sd:/qd/demo.mzq\n")
ini = ini.replace("MENU_ENTRIES", DEFAULT_MENU if (sys.argv[1:] or ["custom"])[0] == "default" else CUSTOM_MENU)
os.makedirs(sd); os.makedirs(fl)
open(os.path.join(sd, 'mzpico.ini'), 'w', newline='\r\n').write(ini)
open(os.path.join(sd, 'mzpico.bak'), 'w', newline='\r\n').write(ini)
open(os.path.join(fl, 'mzpico.ini'), 'w', newline='\r\n').write(ini)
for n, s in [('Flappy', 9216), ('Galaxians', 14080), ('Hero Run', 23552), ('Lunar Lander', 7168),
             ('Pacman 800', 18944), ('Space Invaders', 12288), ('Tetris', 6400), ('Zaxxon', 31232)]:
    mzf(os.path.join(sd, 'games', n.lower().replace(' ', '_') + '.mzf'), n, s)
mzf(os.path.join(sd, 'games', 'Boulder Dash.mzf'), 'Boulder Dash', 20480)
for n, s in [('Hello', 512), ('Sprites', 2304)]:
    mzf(os.path.join(sd, 'basic', n.lower() + '.mzf'), n, s, load=0x0000, exe=0x0000, attr=2)
dsk(os.path.join(sd, 'disks', 'cpm.dsk')); dsk(os.path.join(sd, 'disks', 'basic.dsk'), 40)
os.makedirs(os.path.join(sd, 'qd')); open(os.path.join(sd, 'qd', 'demo.mzq'), 'wb').write(bytes(82958))
os.makedirs(os.path.join(sd, 'tools')); mzf(os.path.join(sd, 'tools', 'monitor.mzf'), 'Monitor', 4096)
open(os.path.join(sd, 'readme.txt'), 'w').write('MZPico demo card\n')
open(os.path.join(fl, 'pico_rd.img'), 'wb').write(bytes(65536))
mzf(os.path.join(fl, 'welcome.mzf'), 'Welcome', 1024)
# explorer state (MZX1): last location and recent launches, as the explorer writes it
def fixed(t, n): b = t.encode()[:n - 1]; return b + bytes(n - len(b))
recent = ['sd:/games/galaxians.mzf', 'sd:/disks/cpm.dsk', 'sd:/games/tetris.mzf', 'sd:/qd/demo.mzq', 'sd:/games/flappy.mzf']
sav = b'MZX1' + fixed('sd:/games', 128) + fixed('galaxians.mzf', 32) + b''.join(fixed(r, 64) for r in recent) + bytes(64 * (8 - len(recent)))
assert len(sav) == 676
open(os.path.join(sd, 'mzpico.sav'), 'wb').write(sav)
print(D)
