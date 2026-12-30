// The machine the emulator should be, as the page sees it.
//
// mz800emu takes its hardware from an ini file: which drives exist, what is in
// them, whether there is a RAM disk, a Quick Disk, an MZPico card. The native
// build has menus for this and mounts live; our build has no bridge to those
// functions yet, so the page writes the ini and restarts the machine — under a
// second, and the settings survive because the page remembers them.
//
// Every value below is one the emulator accepts; the keyword lists come from
// its own configuration code (fdc.c, qdisk.c, ramdisk.c, memext.c, joy.c).

export interface Drive {
  /** id of a file in the workbench, or '' for an empty drive */
  file: string;
  readonly: boolean;
  /** cached = changes kept in memory until you save the image; discard = thrown away */
  storage: 'cached' | 'discard';
}

export interface Machine {
  program: string;              // an .mzf loaded straight into memory, or ''
  fdc: { connected: boolean; drives: [Drive, Drive, Drive, Drive] };
  qdisk: { connected: boolean; type: 'STANDARD' | 'VIRTUAL' | 'UNICARD'; file: string; writeProtected: boolean };
  ramdisk: {
    // STANDARD = plain RAM, 0xFF at every start; SRAM keeps its contents in mr1r18_filepath
    mr1r18: { plugged: boolean; type: 'STANDARD' | 'SRAM' | 'ROM'; size: RamdiskSize };
    pezikE8: boolean;
    pezik68: boolean;
  };
  memext: { connected: boolean; type: 'PEHU' | 'LUFTNER' };
  card: { connected: boolean; mzpicoMode: boolean; readonly: boolean };
  ide: { hdd0: string; hdd1: string };
  // `instant` is the emulator's CMT hack: the ROM's load is answered from the
  // file at once. Switch it off and the deck plays the tape, bit by bit.
  tape: { file: string; instant: boolean; speed: 'SPEED_1/1' | 'SPEED_2/1' | 'SPEED_3/1' | 'SPEED_4/1'; inverted: boolean; boost: boolean };
  sound: { on: boolean; secondPsg: boolean };
  joy: { joy1: JoyType; joy2: JoyType };
}

export type JoyType = 'NONE' | 'NUM_KEYPAD' | 'JOYSTICK';
export type RamdiskSize = '64K' | '256K' | '512K' | '1M' | '4M' | '16M';

const emptyDrive = (): Drive => ({ file: '', readonly: false, storage: 'cached' });

export const defaults = (): Machine => ({
  program: '',
  fdc: { connected: true, drives: [emptyDrive(), emptyDrive(), emptyDrive(), emptyDrive()] },
  qdisk: { connected: false, type: 'STANDARD', file: '', writeProtected: false },
  ramdisk: { mr1r18: { plugged: true, type: 'SRAM', size: '1M' }, pezikE8: false, pezik68: false },
  memext: { connected: true, type: 'PEHU' },
  card: { connected: false, mzpicoMode: true, readonly: false },
  ide: { hdd0: '', hdd1: '' },
  tape: { file: '', instant: true, speed: 'SPEED_1/1', inverted: false, boost: true },
  sound: { on: true, secondPsg: false },
  joy: { joy1: 'NONE', joy2: 'NONE' },
});

/** Machines worth starting from. */
export const presets: Record<string, () => Machine> = {
  plain: () => ({ ...defaults(), fdc: { connected: false, drives: [emptyDrive(), emptyDrive(), emptyDrive(), emptyDrive()] }, ramdisk: { ...defaults().ramdisk, mr1r18: { plugged: false, type: 'SRAM', size: '1M' } }, memext: { connected: false, type: 'PEHU' } }),
  floppy: () => defaults(),
  card: () => ({ ...defaults(), card: { connected: true, mzpicoMode: true, readonly: false }, qdisk: { connected: true, type: 'UNICARD', file: '', writeProtected: false } }),
  everything: () => ({
    ...defaults(),
    qdisk: { connected: true, type: 'STANDARD', file: '', writeProtected: false },
    card: { connected: true, mzpicoMode: true, readonly: false },
    ramdisk: { mr1r18: { plugged: true, type: 'SRAM', size: '16M' }, pezikE8: true, pezik68: true },
    sound: { on: true, secondPsg: true },
  }),
};

/** A title's `hardware:` block in meta.yaml (schema/meta.schema.json). */
export interface TitleHardware {
  ramdisk?: 'none' | RamdiskSize;
  mzpico?: boolean;
  joy1?: JoyType;
  joy2?: JoyType;
}

/** The machine a title's play page starts when its meta.yaml has a `hardware:` block:
 *  the title's file (a floppy in drive 0, or a tape run at once) on the machine the
 *  emulator starts without an ini (MZPico card in NET mode, 1 MB RAM disk), changed
 *  only where the block says. `file` is the name the page stores the image under. */
export function titleMachine(file: string, isDisk: boolean, hw: TitleHardware): Machine {
  const m = defaults();
  if (isDisk) m.fdc.drives[0] = { file, readonly: false, storage: 'cached' };
  else m.program = file;
  const card = hw.mzpico ?? true;
  m.card = { connected: card, mzpicoMode: card, readonly: false };
  if (hw.ramdisk === 'none') m.ramdisk.mr1r18.plugged = false;
  else if (hw.ramdisk) m.ramdisk.mr1r18 = { plugged: true, type: 'STANDARD', size: hw.ramdisk };
  if (hw.joy1) m.joy.joy1 = hw.joy1;
  if (hw.joy2) m.joy.joy2 = hw.joy2;
  return m;
}

const bool = (value: boolean) => (value ? '1' : '0');
/** Where a mounted file lives inside the emulator's own filesystem. */
export const mediaPath = (id: string) => {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  // The emulator picks a reader by extension, so the path has to end in one.
  // Ids made before that was so carry it in the middle (name-size-random).
  const buried = /\.([A-Za-z0-9]{1,4})-\d+-[a-z0-9]+$/.exec(safe);
  return `/media/${safe}${buried ? '.' + buried[1] : ''}`;
};
const file = (id: string) => (id ? mediaPath(id) : '');

/** The MZPico card runs its own firmware (cardfw.ts) instead of the emulator's imitation of it. */
export const firmwareCard = (m: Machine): boolean => m.card.connected && m.card.mzpicoMode;

/** The ini the emulator reads at start. Only what we actually set.
 *
 *  `firmware`: the MZPico card is the card's real code, which takes over the
 *  card's ports itself. The emulated Unicard is then left unplugged, and the
 *  floppy controller and the Quick Disk are there for the card to put its
 *  images into (on the machine the card is both of them). */
export function toIni(m0: Machine, opts: { firmware?: boolean } = {}): string {
  const fw = !!opts.firmware && firmwareCard(m0);
  const m: Machine = !fw ? m0 : {
    ...m0,
    fdc: { ...m0.fdc, connected: true },
    qdisk: { ...m0.qdisk, connected: true, type: m0.qdisk.type === 'UNICARD' ? 'STANDARD' : m0.qdisk.type },
    card: { ...m0.card, connected: false, mzpicoMode: false },
  };
  const volume = m.sound.on ? '0xffffffff' : '0x00000000';
  const lines = [
    '[FDC]',
    `connected = ${bool(m.fdc.connected)}`,
    ...m.fdc.drives.flatMap((d, i) => [
      `wd279x_fdd${i}_dskpath = ${file(d.file)}`,
      `wd279x_fdd${i}_readonly = ${bool(d.readonly)}`,
      `wd279x_fdd${i}_storage_mode = ${d.storage}`,
    ]),
    '',
    '[QDISK]',
    `mz1f11_connected = ${bool(m.qdisk.connected)}`,
    `mz1f11_type = ${m.qdisk.type}`,
    `mz1f11_std_filepath = ${m.qdisk.type === 'STANDARD' ? file(m.qdisk.file) : ''}`,
    `mz1f11_virtual_filepath = ${m.qdisk.type === 'VIRTUAL' ? file(m.qdisk.file) : ''}`,
    `mz1f11_write_protected = ${bool(m.qdisk.writeProtected)}`,
    '',
    '[RAMDISK]',
    `mr1r18_pluged = ${bool(m.ramdisk.mr1r18.plugged)}`,
    `mr1r18_type = ${m.ramdisk.mr1r18.type}`,
    `mr1r18_size = ${m.ramdisk.mr1r18.size}`,
    'mr1r18_filepath = /media/ramdisk.dat',
    `pezik_e8_pluged = ${bool(m.ramdisk.pezikE8)}`,
    `pezik_68_pluged = ${bool(m.ramdisk.pezik68)}`,
    '',
    '[MEMEXT]',
    `connected = ${bool(m.memext.connected)}`,
    `type = ${m.memext.type}`,
    'flash_filepath = /media/flash.dat',
    '',
    '[UNICARD]',
    `connected = ${bool(m.card.connected)}`,
    `mzpico_mode = ${bool(m.card.mzpicoMode)}`,
    `readonly = ${bool(m.card.readonly)}`,
    'sd_root = /media/sd',
    '',
    '[IDE8]',
    `hdd0_connected = ${bool(!!m.ide.hdd0)}`,
    `hdd0_filepath = ${file(m.ide.hdd0)}`,
    `hdd1_connected = ${bool(!!m.ide.hdd1)}`,
    `hdd1_filepath = ${file(m.ide.hdd1)}`,
    '',
    '[CMT]',
    `mz_cmtspeed = ${m.tape.speed}`,
    `cmt_polarity_inverted = ${bool(m.tape.inverted)}`,
    `cpu_boost = ${bool(m.tape.boost)}`,
    '',
    '[AUDIO]',
    ...['volume_8253', 'volume_psg0', 'volume_psg1', 'volume_psg2', 'volume_psg3'].map((k) => `${k} = ${volume}`),
    '',
    '[HWCOMPAT]',
    `allow_psg1 = ${bool(m.sound.secondPsg)}`,
    '',
    '[JOY]',
    `joy1_type = ${m.joy.joy1}`,
    `joy2_type = ${m.joy.joy2}`,
    '',
  ];
  return lines.join('\n');
}

/** Which workbench files this machine needs mounted, by id. */
export function mediaOf(m: Machine): string[] {
  return [m.program, m.tape.file, ...m.fdc.drives.map((d) => d.file), m.qdisk.file, m.ide.hdd0, m.ide.hdd1].filter(Boolean);
}

/** The emulator's command line: a program is injected, everything else just boots. */
export const argsOf = (m: Machine, opts: { cardMenu?: string } = {}): string[] => [
  '--no-first-run-windows', '--no-save-ini', '--kiosk', '--config', '/mz800emu.ini',
  // The program runs at once, and is what the ROM's own tape load finds too.
  ...(m.program ? ['--run-mzf', mediaPath(m.program), '--cmthack-autofile', mediaPath(m.program)]
    // With the card's firmware and no program of the visitor's, the machine
    // starts in the card's boot menu, as it does with the card in the slot.
    : opts.cardMenu && firmwareCard(m) ? ['--run-mzf', opts.cardMenu] : []),
];
