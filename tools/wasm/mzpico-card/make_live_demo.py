#!/usr/bin/env python3
"""The card of the live page: make_live_demo.py <catalog root> <out dir>

sd:/ and flash:/ of a demo MZPico card filled from the catalog: every title
shown on the site (web: true) that needs no special machine (no hardware: or
warp: in its meta.yaml), and Bloxorz, its tape files in sd:/games and its disks in
sd:/disks. The menu gets Flappy, Nakamoto and Cybernoid when they are there
(Bloxorz is the disk in drive 1, what F: Floppy disk boots). sd:/qd/games.mzq
is a Quick Disk made here from Flappy and Nakamoto, the image in the Quick
Disk drive (what Q: Quick disk boots: its first program). Writes
<out>/demo/{sd,flash} and <out>/demo.json (the directories and files, for the
page to put into the emulator's file system, and a stamp of their content)."""
import os, sys, json, shutil, re

root, out = sys.argv[1], sys.argv[2]
D = os.path.join(out, 'demo'); shutil.rmtree(D, ignore_errors=True)
sd, fl = os.path.join(D, 'sd'), os.path.join(D, 'flash')
for d in (os.path.join(sd, 'games'), os.path.join(sd, 'disks'), fl): os.makedirs(d)

# also on the card although not listed on the site / never on the card
ALSO, NEVER = {'bloxorz'}, set()
have = {}
for slug in sorted(os.listdir(os.path.join(root, 'titles'))):
    meta = os.path.join(root, 'titles', slug, 'meta.yaml')
    if not os.path.isfile(meta) or slug in NEVER: continue
    text = open(meta, encoding='utf-8').read()
    if slug not in ALSO and (not re.search(r'^web:\s*true', text, re.M) or re.search(r'^(hardware|warp):', text, re.M)): continue
    block = re.search(r'^files:\n((?:[ \t]+.*\n)+)', text, re.M)     # the title's own files, not the downloads of other platforms
    for name in re.findall(r'^\s*-\s*path:\s*(\S+)', block.group(1), re.M) if block else []:
        ext = name.lower().rsplit('.', 1)[-1]
        if ext not in ('mzf', 'm12', 'dsk'): continue
        sub = 'disks' if ext == 'dsk' else 'games'
        shutil.copy(os.path.join(os.path.dirname(meta), name), os.path.join(sd, sub, name))
        have[name.lower()] = f'sd:/{sub}/{name}'

# a Quick Disk image of tape files: a block is 00 16 16 A5, its content and three bytes for the CRC
# (the image format of mz800emu: the CRC is not kept); a count block, then a header and a body block a file
def mzq(paths):
    blk = lambda c: bytes([0, 0x16, 0x16, 0xA5]) + c + b'CRC'
    d = blk(bytes([2 * len(paths)]))
    for f in paths:
        m = open(f, 'rb').read(); h = bytearray(64); h[0:18] = m[0:18]; h[0x14:0x1A] = m[18:24]
        body = m[128:128 + int.from_bytes(m[18:20], 'little')]
        d += blk(bytes([0, 0x40, 0]) + bytes(h)) + blk(bytes([5]) + len(body).to_bytes(2, 'little') + body)
    assert len(d) <= 82958, 'the programs do not fit a Quick Disk'
    return d + bytes(82958 - len(d))
QD = [n for n in ('flappy.mzf', 'nakamot1.mzf') if n in have]
if QD:
    os.makedirs(os.path.join(sd, 'qd'))
    open(os.path.join(sd, 'qd', 'games.mzq'), 'wb').write(mzq([os.path.join(sd, 'games', n) for n in QD]))

menu = ['key_b=Basic|@basic', 'key_e=Explorer|@explorer']
# the menu's own entries: digit keys in this order, for the files that are on the card
MENU = [('Flappy', 'flappy.mzf'), ('Nakamoto', 'nakamot1.mzf'), ('Cybernoid', 'cyberno.mzf')]
picks = [(label, have[name]) for label, name in MENU if name in have]
menu += [f'key_{i}={label}|{path}' for i, (label, path) in enumerate(picks, 1)]
ini = f"""; MZPico configuration (the demo card of mzpico.com)
[menu]
{chr(10).join(menu)}
[sramdisk]
image=@menu

[fdc]
{'image_disk1=' + have['bloxorz.dsk'] if 'bloxorz.dsk' in have else ''}

[qd]
{'image=sd:/qd/games.mzq' if QD else ''}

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
for p in (os.path.join(sd, 'mzpico.ini'), os.path.join(fl, 'mzpico.ini')):
    open(p, 'w', newline='\r\n').write(ini)
open(os.path.join(sd, 'readme.txt'), 'w').write('MZPico demo card: programs from the archive of mzpico.com\n')
open(os.path.join(fl, 'pico_rd.img'), 'wb').write(bytes(65536))
# the explorer's state (MZX1), as the explorer writes it: it opens in sd:/games, with a few recent launches
def fixed(t, n): b = t.encode()[:n - 1]; return b + bytes(n - len(b))
games = sorted(n for n in os.listdir(os.path.join(sd, 'games')))
recent = [path for _, path in picks][:8]
sav = b'MZX1' + fixed('sd:/games', 128) + fixed(games[0] if games else '', 32) + b''.join(fixed(r, 64) for r in recent) + bytes(64 * (8 - len(recent)))
assert len(sav) == 676
open(os.path.join(sd, 'mzpico.sav'), 'wb').write(sav)

dirs, files = [], []
for base, ds, fs in os.walk(D):
    for d in sorted(ds): dirs.append(os.path.relpath(os.path.join(base, d), out))
    for f in sorted(fs): files.append(os.path.relpath(os.path.join(base, f), out))
# stamp of the card's content (and of the menu program beside it): the page asks for every file with it,
# so a changed card is never read from the browser's cache
import hashlib
h = hashlib.md5()
for f in sorted(files) + [n for n in ('menu.mzf',) if os.path.isfile(os.path.join(out, n))]:
    h.update(f.encode()); h.update(open(os.path.join(out, f), 'rb').read())
json.dump({'stamp': h.hexdigest()[:8], 'dirs': sorted(dirs), 'files': sorted(files)}, open(os.path.join(out, 'demo.json'), 'w'))
print(len(files), 'files,', sum(os.path.getsize(os.path.join(out, f)) for f in files) // 1024, 'KB')
