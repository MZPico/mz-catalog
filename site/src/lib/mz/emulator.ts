// Starting the emulator inside a page of ours.
//
// The same build the player uses, with no interface of its own (--kiosk): the
// machine is whatever the ini says, and the page drives everything around it.
// Loaded only when somebody actually opens the emulator, because it is 3.7 MB.

export interface BootOptions {
  canvas: HTMLCanvasElement;
  version: string;                          // cache-busting stamp of the build
  args: string[];
  /** Written into the emulator's filesystem before it starts. */
  files: { path: string; bytes: Uint8Array }[];
  /** Directories to create (the card's SD folder, for instance). */
  dirs?: string[];
  audioFrames?: string;
  /** Environment variables of the emulator (the MZPico card's firmware is switched on by two, see cardfw.ts). */
  env?: Record<string, string>;
  /** Functions the emulator calls back on its Module (the card's cloud requests, see cardfw.ts). */
  hooks?: Record<string, unknown>;
  onStatus?: (text: string) => void;
}

/** What the build lets the page change while the machine runs (patch 0030). */
export const MEDIA = { fddMount: 1, qdMount: 2, qdProtect: 3, reset: 4, tape: 5, runMzf: 6,
  cmtInsert: 7, cmtControl: 8, cmtHack: 9, cmtRecord: 10 } as const;

type Emu = {
  canvas: HTMLCanvasElement;
  FS: { writeFile(path: string, data: Uint8Array | string): void; readFile(path: string): Uint8Array; mkdir(path: string): void; analyzePath(path: string): { exists: boolean } };
  SDL3?: { audioContext?: AudioContext; audio_playback?: { scriptProcessorNode?: AudioNode } };
  _mz_wasm_restart?: () => number;
  _mz_wasm_total_screens?: () => number;
  _mz_wasm_media_status?: () => number;
  _mz_wasm_cmt_state?: () => number;
  _mz_wasm_cmt_playtime?: () => number;
  ccall?: (name: string, ret: string | null, argTypes: string[], args: unknown[]) => unknown;
};

const win = () => window as unknown as { Module?: Emu; __mzEmuLoaded?: boolean };

/** Boot, or reboot with a different machine. The wasm loads once per page. */
export async function boot(opts: BootOptions): Promise<void> {
  const { canvas, version, args, files, dirs = [], audioFrames = '1024', env = {}, hooks = {}, onStatus: say = () => {} } = opts;
  // a message that the machine cannot run stays: the runtime clears its status line when main() returns
  let fatal = '';
  const onStatus = (text: string) => say(fatal || text);
  if (win().__mzEmuLoaded) {
    // The runtime cannot be told to start again from scratch, so a different
    // machine means a fresh page context: the caller reloads the frame.
    throw new Error('already running');
  }
  onStatus('loading');
  win().Module = {
    ...hooks,
    canvas,
    arguments: args,
    preRun: [() => {
      const M = win().Module as unknown as Emu & { ENV?: Record<string, string> };
      const ENV = (globalThis as unknown as { ENV: Record<string, string> }).ENV;
      ENV.SDL_AUDIO_DEVICE_SAMPLE_FRAMES = audioFrames;
      Object.assign(ENV, env);
      for (const dir of ['/media', ...dirs]) {
        try { if (!M.FS.analyzePath(dir).exists) M.FS.mkdir(dir); } catch { /* already there */ }
      }
      for (const f of files) M.FS.writeFile(f.path, f.bytes);
    }],
    locateFile: (p: string) => `/play/emu/${p}?v=${version}`,
    print: () => {},
    printErr: (m: string) => {
      if (/error|fail/i.test(m)) console.warn('[mz800emu]', m);
      // Without a WebGL 2 context the emulator gives up and the screen stays
      // black: say so instead of leaving the visitor with nothing.
      if (/Could not create webgl context/i.test(m)) { fatal = 'no picture: this browser gave no WebGL 2 context'; onStatus(fatal); }
    },
    setStatus: (m: string) => onStatus(m),
    onRuntimeInitialized: () => { onStatus(''); canvas.focus(); },
    onAbort: (what: unknown) => onStatus(`stopped: ${what}`),
  } as unknown as Emu;
  win().__mzEmuLoaded = true;
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `/play/emu/mz800emu.js?v=${version}`;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('the emulator did not load'));
    document.body.appendChild(script);
  });
}

export const running = (): boolean => !!win().__mzEmuLoaded;

/** Reset the machine and run the program again, without reloading the page. */
export const restart = (): boolean => !!win().Module?._mz_wasm_restart?.() === false;

export const frames = (): number => win().Module?._mz_wasm_total_screens?.() ?? 0;

/** The emulation is paced by the audio clock; sound must be resumed by a gesture. */
export const wake = () => win().Module?.SDL3?.audioContext?.resume?.().catch(() => {});

/** Read a file back out of the machine — a disk image it has written to, say. */
export function readBack(path: string): Uint8Array | null {
  try { return win().Module?.FS.readFile(path) ?? null; } catch { return null; }
}

let muteGain: GainNode | null = null;
export function setMuted(on: boolean): void {
  try {
    const sdl = win().Module?.SDL3;
    const node = sdl?.audio_playback?.scriptProcessorNode;
    if (!sdl?.audioContext || !node) return;
    if (!muteGain) {
      muteGain = sdl.audioContext.createGain();
      node.disconnect();
      node.connect(muteGain);
      muteGain.connect(sdl.audioContext.destination);
    }
    muteGain.gain.value = on ? 0 : 1;
  } catch { /* audio not up yet */ }
}

/** Mount, eject or reset while the machine runs; resolves when it has happened. */
export async function media(op: number, arg = 0, path = ''): Promise<boolean> {
  const M = win().Module;
  if (!M?.ccall || !M._mz_wasm_media_status) return false;
  if (M.ccall('mz_wasm_media_request', 'number', ['number', 'number', 'string'], [op, arg, path]) !== 0) return false;
  const until = performance.now() + 4000;
  while (performance.now() < until) {
    const status = M._mz_wasm_media_status();
    if (status !== 1) return status === 2;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

export const mountFloppy = (drive: number, path: string) => media(MEDIA.fddMount, drive, path);
export const ejectFloppy = (drive: number) => media(MEDIA.fddMount, drive, '');
export const mountQd = (path: string) => media(MEDIA.qdMount, 0, path);
export const protectQd = (on: boolean) => media(MEDIA.qdProtect, on ? 1 : 0, '');
/** The MZF the ROM's own tape load reads; '' leaves the deck empty. */
export const setTape = (path: string) => media(MEDIA.tape, 0, path);
/** Reset into an MZF and run it, the way the machine starts with --run-mzf. */
export const runMzf = (path: string) => media(MEDIA.runMzf, 0, path);
/** Put a tape in the deck (empty path ejects); `play` starts it at once. */
export const cmtInsert = (path: string, play = false) => media(MEDIA.cmtInsert, play ? 1 : 0, path);
/** The deck's buttons. */
export const cmtPlay = () => media(MEDIA.cmtControl, 1, '');
export const cmtStop = () => media(MEDIA.cmtControl, 0, '');
export const cmtPause = (on: boolean) => media(MEDIA.cmtControl, on ? 2 : 3, '');
/** Put a blank tape in and record onto it: what the machine SAVEs lands there. */
export const cmtRecord = (path: string) => media(MEDIA.cmtRecord, 0, path);
/** The instant load: on, the ROM's tape load is answered from the file. */
export const cmtHack = (on: boolean) => media(MEDIA.cmtHack, on ? 1 : 0, '');
/** The deck right now: 0 empty, 1 stopped, 2 playing, 3 paused, 4 recording. */
export const cmtState = (): number => win().Module?._mz_wasm_cmt_state?.() ?? 0;
/** How far into the tape the deck has played, in seconds. */
export const cmtPlaytime = (): number => win().Module?._mz_wasm_cmt_playtime?.() ?? 0;

/** Reset the machine; `rerun` starts the --run-mzf program again. */
export const reset = (rerun = false) => media(MEDIA.reset, rerun ? 1 : 0, '');

/** What is in a drive right now. */
export function floppyIn(drive: number): string {
  const M = win().Module;
  return (M?.ccall?.('mz_wasm_fdd_path', 'string', ['number'], [drive]) as string) ?? '';
}

/** Put a file into the machine's filesystem (a disk image, say). */
export function writeFile(path: string, bytes: Uint8Array): boolean {
  try { win().Module?.FS.writeFile(path, bytes); return true; } catch { return false; }
}
