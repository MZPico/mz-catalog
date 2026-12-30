// The MZPico card's own firmware inside the emulator.
//
// The emulator build carries the card's code (tools/wasm/mzpico-card): when the
// two environment variables below name a directory each, ports 0x50/0x51 are
// answered by that code and the card's real menu, explorer and setup programs
// run against it. This module brings what the card needs into the emulator's
// file system: its SD card and flash (the demo card of /play/card/, programs
// from the archive), the menu program the machine starts in, and the
// visitor's own files in a folder of the SD card.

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
}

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
  return { files, dirs, env: { MZPICO_CARD_SD: CARD_SD, MZPICO_CARD_FLASH: CARD_FLASH } };
}
