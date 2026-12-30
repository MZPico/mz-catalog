// The MZPico card's own firmware inside the emulator.
//
// The emulator build carries the card's code (tools/wasm/mzpico-card): when the
// two environment variables below name a directory each, ports 0x50/0x51 are
// answered by that code and the card's real menu, explorer and setup programs
// run against it. This module brings what the card needs into the emulator's
// file system: its SD card and flash (the demo card of /play/card/, programs
// from the archive), the menu program the machine starts in, the visitor's
// own files in a folder of the SD card, and the answers to the card's cloud
// requests (cloud:/ in the explorer).

import { reset, runMzf } from './emulator';

export const CARD_BASE = '/play/card/';
const ROOT = '/media/card';
export const CARD_SD = `${ROOT}/demo/sd`;
export const CARD_FLASH = `${ROOT}/demo/flash`;
/** The card's boot menu: what the machine runs at power-on and after a reset. */
export const CARD_MENU = `${ROOT}/menu.mzf`;
/** Where the visitor's own files appear on the card: sd:/studio */
const OWN = 'studio';

export interface CardBoot {
  files: { path: string; bytes: Uint8Array }[];
  dirs: string[];
  env: Record<string, string>;
  /** For boot(): what the emulator calls for the card's cloud:/ volume. */
  hooks: Record<string, unknown>;
}

// ---- cloud:/ ----
// A card on WiFi lists and downloads the archive from api.mzpico.com, which
// answers from /legacy-api.json (workers/api-shim): folder -> files. Here the
// page answers the card's two requests from the same file, so the explorer
// shows what a real card shows. The card's code asks through
// Module.mzpicoCloud(id, kind, path), kind 0 = the list of a folder, 1 = a
// file; the answer goes into a file of the emulator's file system and is
// reported with mz_wasm_card_cloud_done (result 0, 3 = failed).
type Legacy = Record<string, { name: string; size: number; path: string }[]>;
let legacy: Promise<Legacy> | null = null;
const CLOUD_FILE = `${ROOT}/cloud.bin`;
const CLOUD_FAILED = 3;

async function cloudAnswer(kind: number, path: string): Promise<Uint8Array> {
  legacy ??= fetch('/legacy-api.json').then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<Legacy>; });
  const map = await legacy.catch((e) => { legacy = null; throw e; });
  const p = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (kind === 0) {
    // "D<name>" a folder, "F<name>\t<size>" a file, a line each
    const lines = p === '' ? Object.keys(map).sort().map((f) => `D${f}`) : (map[p] ?? []).map((f) => `F${f.name}\t${f.size}`);
    return new TextEncoder().encode(lines.map((l) => `${l}\n`).join(''));
  }
  const m = /^([a-z0-9-]+)\/([^/]+)$/.exec(p);
  const entry = m ? map[m[1]]?.find((f) => f.name === m[2]) : null;
  if (!entry) throw new Error('not found');
  const r = await fetch(entry.path);
  if (!r.ok) throw new Error(String(r.status));
  return new Uint8Array(await r.arrayBuffer());
}

type CloudModule = { FS: { writeFile(path: string, data: Uint8Array): void }; ccall(name: string, ret: null, types: string[], args: unknown[]): void };
const cloudHooks = (): Record<string, unknown> => ({
  mzpicoCloud(id: number, kind: number, path: string) {
    const M = (window as unknown as { Module: CloudModule }).Module;
    const done = (result: number, file = '') => M.ccall('mz_wasm_card_cloud_done', null, ['number', 'number', 'string'], [id, result, file]);
    cloudAnswer(kind, path)
      .then((bytes) => { M.FS.writeFile(CLOUD_FILE, bytes); done(0, CLOUD_FILE); })
      .catch(() => done(CLOUD_FAILED));
  },
});

/** What the card can start from a file of the visitor's. */
const usable = (name: string) => /\.(mzf|m12|dsk|mzq)$/i.test(name);
/** A name the card's file system (and its 8-bit screen) can take. */
const cardName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-40);

/** Fetch the card and lay it out for boot(); `own` are the visitor's files. */
export async function loadCard(own: { name: string; bytes: Uint8Array }[] = []): Promise<CardBoot> {
  // The list is always asked for anew; its stamp goes on every file of the
  // card, so a changed card is never read from the browser's cache.
  const man = await (await fetch(`${CARD_BASE}demo.json`, { cache: 'no-store' })).json() as { stamp: string; dirs: string[]; files: string[] };
  const get = async (p: string) => {
    const r = await fetch(`${CARD_BASE}${p}?v=${man.stamp}`);
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const [menu, ...blobs] = await Promise.all([get('menu.mzf'), ...man.files.map(get)]);
  const files = man.files.map((p, i) => ({ path: `${ROOT}/${p}`, bytes: blobs[i] }));
  files.push({ path: CARD_MENU, bytes: menu });
  const dirs = [ROOT, `${ROOT}/demo`, ...man.dirs.map((d) => `${ROOT}/${d}`)];
  const mine = own.filter((f) => usable(f.name));
  if (mine.length) {
    dirs.push(`${CARD_SD}/${OWN}`);
    const taken = new Set<string>();
    for (const f of mine) {
      let name = cardName(f.name);
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = cardName(f.name).replace(/(\.[^.]+)$/, `-${n}$1`);
      taken.add(name.toLowerCase());
      files.push({ path: `${CARD_SD}/${OWN}/${name}`, bytes: f.bytes });
    }
  }
  return { files, dirs, env: { MZPICO_CARD_SD: CARD_SD, MZPICO_CARD_FLASH: CARD_FLASH }, hooks: cloudHooks() };
}

// ---- reset with the card in the slot ----
// On the machine a reset runs the ROM first - that is where the beep comes
// from - and the card's menu takes over from it. Starting the menu program
// straight away (--run-mzf) skips the ROM and is silent. So the machine is
// reset on its own, left to run until the ROM is past its beep, and only then
// handed the menu. The address is in the MZ-800's ROM 9Z-504M (the IPL at
// E8A4h, the instruction after CALL BEEP; about 0.3 s after the reset).
const ROM_PAST_BEEP = 'pc == 0xE8A4';
type WarpModule = { ccall?: (name: string, ret: string, types: string[], args: unknown[]) => unknown; _mz_wasm_warp_status?: () => number };

/** Reset into the card's menu the way the machine does it: ROM, beep, menu. */
export async function cardReset(): Promise<void> {
  const M = (window as unknown as { Module?: WarpModule }).Module;
  if (M?.ccall && M._mz_wasm_warp_status) {
    await reset(false);
    // watch for the address at normal speed (the second argument: no warp)
    if (M.ccall('mz_wasm_warp_start', 'number', ['string', 'number'], [ROM_PAST_BEEP, 0]) === 0) {
      const until = performance.now() + 3000;
      while (performance.now() < until && M._mz_wasm_warp_status() === 1) await new Promise((r) => setTimeout(r, 15));
      M.ccall('mz_wasm_warp_stop', 'number', [], []);
    }
  }
  await runMzf(CARD_MENU);
}
