// The game modules of the lasting rooms (workers/site/net-rooms.js): what the
// lobby lines say, SETUP, END and the scores. The generic module serves any
// game; BomberNet (game id 0x424E) adds its modes, its END and AWAY.
// The reference is BomberNet's relay/relay.py (GameModule, BomberNet).

import NAMES from './net-names.json' with { type: 'json' };

export const ROWS = 8, COLS = 30, SLOTS = 4;
export const DN_SETUP = 0x02;
export const LOBBY = 'lobby', COUNTDOWN = 'countdown', STARTING = 'starting', RUNNING = 'running', ENDING = 'ending';
export const PLAYING = new Set([STARTING, RUNNING, ENDING]);
export const CUR_MODE = -1, CUR_LISTED = -2;   // the host's lobby cursor (d.cursor) on row 0 or row 6; else a member's order

// The machine behind a connection (platformOf in net.js): its name in the lobby
export const MACHINES = {
  'mz-800': 'MZ-800', 'mz-800-emulator': 'MZ-800', 'zx-spectrum-48k': 'ZX SPECTRUM 48K',
  'element-zx-128k': 'ZX SPECTRUM 128K', 'zx-spectrum-next': 'ZX SPECTRUM NEXT', 'amstrad-cpc': 'AMSTRAD CPC',
  'atari-xl': 'ATARI XL', 'c64': 'C64', 'amiga': 'AMIGA', 'atari-st': 'ATARI ST', 'pc-dos': 'PC', 'browser': 'BROWSER',
  'picopad': 'PICOPAD', 'bbc-master': 'BBC MASTER', 'apple2': 'APPLE II', 'msx': 'MSX',
};

// ... and its abbreviation in the list room (relay.py's MACHINES)
export const MACHINE_SHORT = {
  'mz-800': 'MZ800', 'mz-800-emulator': 'MZ800', 'zx-spectrum-48k': 'ZX48', 'element-zx-128k': 'ZX128',
  'zx-spectrum-next': 'NEXT', 'amstrad-cpc': 'CPC', 'atari-xl': 'ATARI', 'c64': 'C64', 'amiga': 'AMIGA',
  'atari-st': 'ST', 'pc-dos': 'PC', 'browser': 'WEB',
  'picopad': 'PPAD', 'bbc-master': 'BBC', 'apple2': 'APPLE', 'msx': 'MSX',
};

const CHAR = /[A-Z0-9 -]/;

/** the characters every port draws; anything else becomes a space */
export function clean(s) {
  return [...String(s).toUpperCase()].map((c) => (CHAR.test(c) ? c : ' ')).join('').slice(0, COLS);
}

export function centre(s) {
  s = clean(s).trim();
  return (' '.repeat(Math.floor((COLS - s.length) / 2)) + s).trimEnd();
}

// ---- the players' names (BomberNet/docs/rooms-design.md, "Names"; relay.py's hello_name) ----
// HELLO's bytes 8..15: up to 8 characters, A-Z and 0-9, the blanks ('-' or 0) dropped (AN-A is ANA).
// Anything else in them, or a name the filter blocks (net-names.json, BomberNet's relay/names.json, best effort),
// is no name: the row shows the machine.
export const NAME_LEN = 8;
const NAME = /^[A-Z0-9]+$/;

const leet = (s) => [...s].map((c) => NAMES.leet[c] ?? c).join('');
const FORMS = [(s) => s, leet, (s) => leet(s).replace(/(.)\1+/g, '$1'), (s) => leet(s).replace(/(.)\1\1+/g, '$1')];

function* at(s, w) { for (let i = s.indexOf(w); i >= 0; i = s.indexOf(w, i + 1)) yield i; }

/** the filter: a raw code as typed is blocked. Then in each form of the name (as typed, the digits read
 * as letters, and that with runs of 2+ and of 3+ of a letter cut to one) every blocked stem found must lie
 * wholly inside an allowed word found there (the allowed words put in the same form), or it blocks */
export function nameBlocked(name) {
  const n = name.toUpperCase();
  if (NAMES.raw.some((r) => n.includes(r))) return true;
  for (const form of FORMS) {
    const f = form(n), spans = [];
    for (const a of new Set(NAMES.allow.map(form))) for (const i of at(f, a)) spans.push([i, i + a.length]);
    for (const b of NAMES.block) {
      for (const i of at(f, b)) if (!spans.some(([s, e]) => s <= i && i + b.length <= e)) return true;
    }
  }
  return false;
}

/** HELLO's name, checked: '' for none */
export function helloName(b) {
  const name = String.fromCharCode(...[...b.slice(8, 8 + NAME_LEN)].filter((c) => c !== 0 && c !== 0x2D));
  return name && NAME.test(name) && !nameBlocked(name) ? name : '';
}

/** the list room's second line: the members two spaces apart, as many whole ones as fit in 30 columns,
 * and `n MORE` for the rest (`  ABCDEFGH MZ800  2 MORE`; the ports draw no `+`); relay.py's members_line */
export function membersLine(members) {
  const ms = members.map((x) => clean(x).trim());
  for (let k = ms.length; k >= 0; k--) {
    const line = '  ' + [...ms.slice(0, k), ...(k < ms.length ? [`${ms.length - k} MORE`] : [])].join('  ');
    if (line.length <= COLS) return line.trimEnd();
  }
  return '';
}

export function leftRight(a, b) {
  a = clean(a).trimEnd(); b = clean(b).trim();
  a = a.slice(0, Math.max(0, COLS - b.length - 1));
  return b ? (a + ' '.repeat(COLS - a.length - b.length) + b).trimEnd() : a;
}

/** What the lines say, for any game: the generic lobby. `room` is the Lasting object. */
export class GameModule {
  get watchesAway() { return false; }
  get endLen() { return 5; }                   // END: 83, frame lo, hi, hash lo, hi

  modeName(mode) { return `MODE ${mode}`; }
  modeShort(mode) { return `M${mode}`; }
  scoreText(m) { return ''; }
  score(room, end) { return 'MATCH OVER'; }
  /** what a match's record says of its end (net_matches): null when the module reads nothing from END */
  result(room, end) { return null; }
  playersNonzero(data) { return data.some((x) => x !== 0); }
  /** the delay the host's input says (the machines follow it), null: it says none */
  delayOf(data) { return null; }

  setup(room) {
    const r = room.room;
    return [DN_SETUP, r.mode & 0xFF, r.total, ...r.table, r.delay];
  }

  /** MENU for m: the rows its UP and DOWN move the highlight to, and every row of those entries (the host's in
   * the lobby, Lasting.hostKeys: MODE, the other machines, LISTED, a row each); nobody else's keys move one */
  menu(room, m) {
    const r = room.room;
    if (m !== room.host() || r.state !== LOBBY) return [0, 0];
    const mask = room.list.slice(0, SLOTS).reduce((a, x, i) => (x === m ? a : a | (2 << i)), 1) | (r.permanent ? 0 : 0x40);
    return [mask, mask];
  }

  rows(room, m, now) {
    const r = room.room, host = room.host(), R = Array.from({ length: ROWS }, () => ['', false]);
    R[0] = [leftRight(`ROOM ${r.alias || r.code}`, this.modeName(r.mode)), false];
    if (m === host && r.taken) R[0] = [centre(`${r.taken} TAKEN - ROOM ${r.code}`), false];
    const menu = m === host && r.state === LOBBY;   // the host's lobby is a menu: its cursor is highlighted
    const cur = m === host ? room.cursorOf(m) : null;   // (Lasting.hostKeys), not its own row; in the countdown and
    const aim = m === host ? room.aimed(m) : null;      // a match too, where the keys do nothing (no jump)
    const mark = menu && aim && m.d.armed ? aim : null;
    R[0][1] = cur === CUR_MODE;
    room.list.slice(0, SLOTS).forEach((x, i) => {
      R[1 + i] = [this.memberRow(room, i, x, x === mark ? 'REMOVE' : null), m === host ? x === aim : x === m];
    });
    if (menu && !mark && room.list.length >= 2 && room.list.length < SLOTS) {   // (a full room has no row for it)
      R[4] = [centre(aim ? 'LEFT OR RIGHT TO REMOVE' : 'DOWN TO A MACHINE TO REMOVE'), false];
    }
    const players = room.players(), d = m.d;
    let s5, s6, s7;
    if (r.state === COUNTDOWN) {
      if (d.eligible && d.sittingOut) [s5, s6, s7] = ['YOU SIT OUT THIS MATCH', 'PRESS BREAK TO PLAY', ''];
      else if (d.eligible) [s5, s6, s7] = [`MATCH STARTS IN ${room.countdownLeft(now)}`, m === host ? 'BREAK CANCELS' : 'PRESS BREAK TO SIT OUT', ''];
      else [s5, s6, s7] = ['MATCH STARTING - YOU PLAY NEXT', '', 'BREAK LEAVE'];
    } else if (PLAYING.has(r.state)) {
      s5 = d.away ? 'AWAY - PRESS ANY KEY' : d.sittingOut ? 'YOU SIT OUT THIS MATCH' : 'MATCH RUNNING - YOU PLAY NEXT';
      [s6, s7] = ['', 'BREAK LEAVE'];
    } else if (mark) {
      [s5, s6, s7] = [`REMOVE MACHINE ${room.list.indexOf(mark) + 1}`, 'LEFT OR RIGHT AGAIN - YES', 'UP DOWN OR SPACE - NO'];
    } else {
      if (r.warned || room.idleWarned?.(m, now)) s5 = 'ROOM CLOSES IN 1 MIN';   // (a permanent room: its member's own)
      else if (d.away) s5 = 'AWAY - PRESS ANY KEY';
      else if (r.note) s5 = r.note;
      else if (players < 2) s5 = 'WAITING FOR PLAYERS';
      else s5 = `DELAY ${room.lobbyDelay() * 60}MS`;
      if (m === host) {
        s6 = r.permanent ? 'OPEN TO ALL - ALWAYS LISTED' : `LISTED ${r.listed ? 'YES' : 'NO'}`;
        s7 = players >= 2 ? 'SPACE START  BREAK LEAVE' : 'LEFT RIGHT MODE  BREAK LEAVE';
      } else [s6, s7] = ['', 'MACHINE 1 STARTS  BREAK LEAVE'];
    }
    R[5] = [centre(s5), false]; R[6] = [centre(s6), menu && cur === CUR_LISTED && !mark]; R[7] = [centre(s7), false];
    return R;
  }

  /** `1 MZ-800`, or with a name `1 ANNA     MZ800`; then the score or the state on the right (or `right`) */
  memberRow(room, i, x, right = null) {
    const r = room.room, d = x.d, e = room.entryOf(x);
    const name = d.name ? `${d.name.padEnd(NAME_LEN)} ${MACHINE_SHORT[d.platform] ?? 'OTHER'}` : MACHINES[d.platform] ?? 'MACHINE';
    if (right != null) { /* given */ }
    else if (d.away) right = 'AWAY';
    else if (PLAYING.has(r.state) && d.inMatch) right = 'PLAYING';
    else if (PLAYING.has(r.state) && e && e.gone) right = 'OUT';
    else if (PLAYING.has(r.state)) right = 'NEXT';
    else if (r.state === COUNTDOWN && d.sittingOut) right = 'SITS OUT';
    else right = this.scoreText(x);
    return leftRight(`${i + 1} ${name}`, right);
  }
}

/** Game id 0x424E: its modes, its seat table, END and the scores, AWAY. */
export class BomberNet extends GameModule {
  static GAME = 0x424E;
  static DM_ROUNDS_TO_WIN = 3;                 // c/core/game.h
  get watchesAway() { return true; }
  get endLen() { return 19; }                  // + mode, stage, 4 x (wins, score lo, score hi)

  modeName(mode) { return mode === 1 ? 'DEATHMATCH' : 'CO-OP'; }
  modeShort(mode) { return mode === 1 ? 'DM' : 'CO'; }
  scoreText(m) { return m.d.scores.join(' '); }
  playersNonzero(data) { return data.slice(0, 3).some((x) => x !== 0); }   // byte 3: the figures or the delay
  delayOf(data) { return data.length > 3 && data[3] >= 1 && data[3] <= 8 ? data[3] : null; }   // (the host's ADAPT_BYTE)

  /** END's seats: [seat, entry, local index, wins, score] */
  seats(room, end) {
    const r = room.room, seats = [];
    for (let i = 0; i < SLOTS; i++) {
      const t = r.table[i];
      const e = t !== 0xFF ? r.roster.find((x) => x.slot === t >> 2) : undefined;
      if (e) seats.push([i, e, t & 3, end[7 + 3 * i], end[8 + 3 * i] | (end[9 + 3 * i] << 8)]);
    }
    return seats;
  }

  /** the deathmatch's winner: first the rounds, the player with 3; only when nobody has them, the sole player
   * not gone (an opponent leaving is a win; one that left after its END is not gone); else null */
  dmWinner(seats) {
    const top = seats.filter((s) => s[3] >= BomberNet.DM_ROUNDS_TO_WIN);
    const alive = seats.filter((s) => !s[1].gone);
    return top.length === 1 ? top[0] : !top.length && alive.length === 1 ? alive[0] : null;
  }

  /** a match's end for its record: the mode, the stage, per seat its wins and score, the winner's seat (deathmatch) */
  result(room, end) {
    if (end.length < 19) return null;
    const seats = this.seats(room, end), w = end[5] === 1 ? this.dmWinner(seats) : null;
    return { mode: end[5], stage: end[6], seats: seats.map(([seat, , , wins, score]) => ({ seat, wins, score })), winner: w ? w[0] : null };
  }

  /** END: 83, frame lo, hi, hash lo, hi, mode, stage, 4 x (wins, score lo, score hi) */
  score(room, end) {
    if (end.length < 19) return 'MATCH OVER';
    const mode = end[5], stage = end[6];
    const seats = this.seats(room, end);       // [seat, entry, local index, wins, score]
    if (mode === 1) {
      const winner = this.dmWinner(seats);
      if (!winner) return 'MATCH OVER';
      const [i, e, local] = winner, m = room.byOrder(e.order);
      if (m && local < m.d.scores.length) m.d.scores[local] += 1;
      // its name when it has one (and still is here); a machine of two or three players: the name and the player at it
      const who = m?.d.name ? (m.d.local === 1 ? m.d.name : `${m.d.name} ${local + 1}`) : `PLAYER ${i + 1}`;
      return `${who} WINS THE MATCH`;
    }
    for (const [, e, local, , score] of seats) {
      const m = room.byOrder(e.order);
      if (m && local < m.d.scores.length) m.d.scores[local] = Math.max(m.d.scores[local], score);
    }
    return `GAME OVER - STAGE ${stage}`;
  }
}

/** the game ids with a module: the only ones GET /net/rooms answers for */
export const KNOWN_GAMES = new Set([BomberNet.GAME]);

/** The permanent rooms (BomberNet/docs/rooms-design.md, "Permanent rooms"): the codes of the Worker var
 * RELAY_PERMANENT (default PLAY,CZSK; empty: none), for BomberNet only. Never a random code or an alias;
 * listed always, empty or not (an empty one costs nothing: its list entry is made from this setting); a
 * join to an empty one makes it a lasting room with the joiner as its host; emptied, it is deleted. */
export const PERMANENT_GAMES = new Set([BomberNet.GAME]);
/** the only build a permanent room takes (RELAY_PERMANENT_BUILD, default BomberNet's current BUILD_ID: bump
 * it with each release, with meta.yaml's rooms.build): another one gets BUILD MISMATCH, empty or not */
export function permanentBuild(env) {
  const n = Number(env?.RELAY_PERMANENT_BUILD ?? 0x0800);
  return Number.isInteger(n) ? n : 0x0800;
}

export function permanentCodes(env, game) {
  if (!PERMANENT_GAMES.has(game)) return [];
  const v = String(env?.RELAY_PERMANENT ?? 'PLAY,CZSK');
  return [...new Set(v.split(',').map((c) => c.trim().toUpperCase()))].filter((c) => /^[A-HJ-NP-Z]{4}$/.test(c) && c !== 'LIST');
}

export function moduleFor(game) {
  return game === BomberNet.GAME ? new BomberNet() : new GameModule();
}
