// Lasting rooms in the NetRoom Durable Object (BomberNet/docs/rooms-design.md,
// docs/net-protocol.md "Lasting rooms"; the reference is BomberNet's
// relay/relay.py, which this follows message for message). The generic layer:
// address 127, the window of 4, LINE/KEYS/IDLE/FLAGS, the countdown and sitting
// out, the slot dealing, the gone marker and its stall rule, ENDING, the idle
// close. The game modules (net-modules.js) say what the lines say and what END
// means. The registry (net-registry.js): the room keeps its row in D1's
// net_rooms up to date, for the list room (net-list.js) and the aliases; a
// chosen code is claimed in net.js before the room becomes lasting.
//
// What survives hibernation (an evicted object loses its memory):
//  - each member's socket attachment (serializeAttachment): its slot, join
//    order, lobby state, window counts, rows shown, keys, scores, AWAY, and in a
//    match the highest frame sent and the time of its last input; for a paced
//    MZ-800 the pacing's state (d.pace, below: at most ~600 characters of held
//    lines). Written when it changes: in a match, once per input of that member
//    (a paced one's also at the host's inputs and the lines held for it).
//    Attachments are not storage, so they cost no rows;
//  - storage key 'room', written only when the room's state changes (a key that
//    changes the mode, a countdown, a start, a gone decision, an END, back to
//    the lobby); the idle time is written at most once a minute;
//  - the next marker frame, the hashes, the round-trip timing and a match's
//    replay record (desyncReplay) stay in memory. After a reload the markers
//    start again from F; duplicates are harmless. The replay record is gone:
//    a desync's report then says replay null.
//
// One alarm, always the earliest deadline (the silence check in a match, the
// countdown's seconds, the start's 2 s, ENDING, 60 s without input, the idle
// warning and close, and while 2 or more machines are in the lobby, the
// earliest a member can have been silent for RELAY_SILENT_S). Silent lobby
// members are also checked whenever the object wakes. It is set again only
// when it fires or when an earlier deadline appears; inputs never move it
// (each setAlarm is a row written). The IDLE
// heartbeat is answered by the runtime (setWebSocketAutoResponse) without
// waking the object; getWebSocketAutoResponseTimestamp gives its time.
// The registry row is written by the events (net-registry.js says how often);
// a change that waits for its turn is one more deadline for the alarm. What was
// written last is kept in the members' attachments, so a reload writes nothing.

import { moduleFor, helloName, centre, ROWS, SLOTS, LOBBY, COUNTDOWN, STARTING, RUNNING, ENDING, PLAYING, CUR_MODE, CUR_LISTED } from './net-modules.js';
import { Registry, rowFields } from './net-registry.js';

export const RELAY_ADDR = 127;              // the relay itself, as a msg's "to" and "from"
export const IDLE_LINE = '{"op":"msg","to":127,"data":"80"}';   // the heartbeat, byte for byte
export const PONG_LINE = '{"op":"pong"}';
const WINDOW = 4;                           // relay messages unacknowledged per member (the card's MSG_QUEUE)
const LOBBY_VERSION = 2;                    // 2 has MENU (BomberNet docs/net-protocol.md)
const DELAY_MAX = 8;                        // the match delay at most (SETUP)
const AHEAD_MAX = 16;                       // an input at most this far past the member's highest frame
const HISTORY = 256;
// The MZPico card (its firmware's src/net_relay.hpp) buffers 10 relay lines and drops any more. It empties
// that buffer only when the MZ-800 gives it a command, and the MZ gives none while it draws a stage. The
// other machines may send inputs up to twice the delay + 1 frames past the frame the MZ deals. With two of
// them that filled the buffer at a match's start: the card lost a frame for good, everybody froze, and the MZ
// said CONNECTION LOST. So the relay paces the input lines to such a machine (release): it gets the others'
// lines for frame F only once it deals frame F - paceAhead or later. Once it has dealt frame N and goes
// quiet, only frames N + 1 .. N + paceAhead can be unread: (machines - 1) x paceAhead lines, under 10
// (paceAhead 9, 4, 3 for 2, 3, 4 machines). The frame it deals: a joiner deals N when its own highest frame
// is N + the delay it follows (the host's delay byte of frame N - 1); the host when its highest is N + its
// own delay byte there. The cost: a round trip over paceAhead frames (176 ms in a room of four) makes the MZ
// wait. (relay.py the same.) The pacing's state is in the paced member's attachment (d.pace: the frame it
// deals, the host's delay bytes from the frame before it, the held lines packed, 13 characters each for
// BomberNet's 4 bytes), so a reload loses nothing. A card whose User-Agent says netq/1 (firmware with the
// 4 KB inbound ring, net.js keepsUpOf) keeps up by itself and is not paced; anything else is
const PACED = new Set(['mz-800', 'mz-800-emulator']);
// the platforms whose builds run a frame ahead (BomberNet docs/rollback-plan.md), for a desync's report (the
// 128K build on a Next or an eLeMeNt at turbo runs ahead too, which the relay cannot see: lockstep there)
const RUNAHEAD = new Set(['browser', 'pc-dos', 'amiga', 'atari-st', 'picopad']);
const DESYNC_WAIT_MS = 1000;                // a desync: the other machines' hashes of that frame awaited this long at
                                            // most, so that the report names the odd one out (relay.py DESYNC_WAIT_S)
const DESYNC_ROWS = 200;                    // net_desyncs keeps the last this many reports
const STALL_ROWS = 200;                     // net_stalls keeps the last this many reports (stallReport)
const MATCH_ROWS = 2000;                    // net_matches keeps the last this many matches (matchReport)
// The day's tallies of a lasting room (NetRoom.tallyLater) wait in its record (room.tallies, written with the
// state changes that make them: a start, a loss, an end) and go to D1 together at most this long after the
// first of them, and when the room closes: a busy room writes them about once a minute, as a handful of
// upserts, not one batch per event. They survive an eviction with the record; the numbers are the same.
const TALLY_FLUSH_MS = 60 * 1000;
// #119: net_frame is 16 bits on every machine and the relays refuse frames past 65535: a match whose highest
// frame reaches FRAME_END (about 65 minutes at 60 ms) is ended by the relay, void (it has no END to score)
const FRAME_END = 65400;
const FRAME_MS = 60;                        // a step's time on the real machines (the pace, for the slow rule)
const SLOW_PACE = 0.25;                     // #118: the low member moving below this share of the pace ...
// A desync's replay record (desyncReplay): every slot's input bytes as the relay passed them on (markers
// included) for the match's first REPLAY_FRAMES frames, with the seed, the SETUP and the gone events, so that
// BomberNet's tools/desync_replay.py can run the match offline and say which machine's hash is the right one.
// Kept in memory only: a reload during the match loses it (the report then says replay null). As relay.py
const REPLAY_FRAMES = 128;

/** the slot whose hash is the only one of its value, all the others agreeing (three hashes or more), else null */
export function desyncOdd(hs) {
  const vals = Object.values(hs);
  if (vals.length < 3 || new Set(vals).size !== 2) return null;
  const odd = Object.keys(hs).filter((s) => vals.filter((v) => v === hs[s]).length === 1);
  return odd.length === 1 ? Number(odd[0]) : null;
}

/** #127: a machine that adapts the delay when it holds slot 0: every one but the Spectrum builds (PLAT_NET_NO_ADAPT,
 * c/platform/zx/plat_config.h: the 48K, the 128K and the Next, by their pf=) */
const NO_ADAPT = new Set(['zx-spectrum-48k', 'element-zx-128k', 'zx-spectrum-next']);
export const adapts = (m) => !NO_ADAPT.has(m?.d?.platform);

/** a member's mode in a report (a desync's, a stall's): paced, run-ahead or lockstep; d its attachment */
export const modeOf = (d) => (d?.pace ? 'paced' : RUNAHEAD.has(d?.platform) ? 'run-ahead' : 'lockstep');

// ---- the diagnostics (BomberNet docs/net-protocol.md, "Diagnostics"): checked, logged, kept in the records, never
// acted on. BYE [85h, why, at lo, at hi, err] (a FORFEIT of 5 bytes the same, why 7) ----
export const BYE_WHY = { 2: 'relay-ended', 4: 'desync', 5: 'dropped', 7: 'forfeit', 9: 'silence', 10: 'net-error',
  0x10: 'lobby-nolink', 0x11: 'relay-too-old', 0x12: 'deaf-break', 0x15: 'lobby-lost' };

/** a BYE or a 0.4.0 FORFEIT, checked: null when it is not one (an older FORFEIT: 1 byte) */
export function byeOf(b) {
  if (!b || b.length < 5) return null;
  return { why: b[1], name: BYE_WHY[b[1]] ?? 'unknown', at: b[2] | (b[3] << 8), err: b[4] };
}


/** a lasting room's record's waiting tallies as tally rows [metric, key, n, day], taken out of it */
export function takeTallies(r) {
  const rows = Object.entries(r?.tallies ?? {}).map(([k, n]) => { const [day, metric, key] = k.split('\t'); return [metric, key, n, day]; });
  if (r) { delete r.tallies; delete r.tallyAt; }
  return rows;
}

/** a lost member's reason from how its socket closed: 'closed <code>', 'link lost' (an error, no code), 'closed'
 * (the relay's own close: unknown) */
export const closeWhy = (c) => (c === undefined ? 'closed' : c?.code ? `closed ${c.code}` : 'link lost');

/** the frame bucket of a desync's tally: 0-9, 10-99, 100+ */
export const frameBucket = (f) => (f < 10 ? 'f0-9' : f < 100 ? 'f10-99' : 'f100+');   // the platforms paced so (on a JSON-lines connection)
const PACE_LINES = 9;                       // input lines it may have unread at most
const HELD_MAX = 256;                       // lines held for one paced member at most (as HISTORY): a real match holds
                                            // ~14 a peer (its lines reach at most 2 x delay + 1 past the frame the MZ
                                            // deals). Past it, the member is lost (dropped, closed) as one that does
                                            // not read; never grown on. (relay.py the same)
const PACE_SILENT_MS = 3000;                // a paced member silent this long with lines held for frames up to its
                                            // own highest (an estimate gone wrong): those go (it needs none past
                                            // its highest). Longer than the MZ's quiet stage draw
const FLAGS_WAIT_MS = 2000;                 // the countdown waits at most this long for FLAGS to be acknowledged
const IDLE_SAVE_MS = 60 * 1000;             // the idle time is written at most this often
const ALARM_MIN_MS = 250;                   // a deadline already due is checked this soon
const RTT_MAX_MS = 2000;                    // a longer round trip sample counts as this
const DEFAULT_RTT_MS = 180;                 // a member without a round-trip sample: the default delay 3
const REMOVED_SHOW_MS = 2000;               // a machine the host removed reads why for this long, then it is dropped
const ARM_MS = 250;                         // a removal armed is confirmed no sooner than this, and only once the host
                                            // has acknowledged the arm's drawing (d.drawing)
const OUTBOX_MAX = 8;                       // queued relay messages per member at most (FLAGS collapse to the latest)
const UP_IDLE = 0x80, UP_HELLO = 0x81, UP_KEYS = 0x82, UP_END = 0x83, UP_FORFEIT = 0x84;
export const UP_BYE = 0x85;                 // the diagnostics (BomberNet docs/net-protocol.md, "Diagnostics")
const MATCH_WAIT_MS = 3000;                 // a match's record waits this long for the BYEs that follow its end
const GAPS_KEPT = 16;                       // a member's last input intervals kept (a stall's report)
const DN_NOP = 0x00, DN_LINE = 0x01, DN_FLAGS = 0x04, DN_MENU = 0x05, FLAG_BREAK = 0x01;
const K_UP = 0x01, K_DOWN = 0x02, K_RIGHT = 0x04, K_LEFT = 0x08, K_SPACE = 0x10, K_BREAK = 0x80;
const E_PARAM = 10;

/** The time limits (docs/rooms-design.md, "Settings"): Worker vars, in seconds; here in ms. */
export function relaySettings(env) {
  const n = (name, def) => { const v = Number(env?.[name]); return Number.isFinite(v) && v > 0 ? v : def; };
  const s = (name, def) => n(name, def) * 1000;
  const S = {
    gone: s('RELAY_GONE_S', 6), end: s('RELAY_END_S', 10), stall: s('RELAY_STALL_S', 60),
    silent: s('RELAY_SILENT_S', 30), idle: s('RELAY_IDLE_S', 600), countdown: s('RELAY_COUNTDOWN_S', 4),
    list: s('RELAY_LIST_S', 10), permanentHost: s('RELAY_PERMANENT_HOST_S', 120),
    permanentPenalty: s('RELAY_PERMANENT_REMOVE_PENALTY_S', 30), permanentHold: s('RELAY_PERMANENT_HOLD_S', 10), joinWindow: s('RELAY_JOIN_WINDOW_S', 600), joinFails: s('RELAY_JOIN_FAILS', 30) / 1000,
    removed: s('RELAY_REMOVED_S', 60),
    // a member lost to the stall rule is told so and out of the room at once, its socket closed this much later:
    // its BYE can still come (as relay.py's close_later)
    byeWait: s('RELAY_BYE_WAIT_S', 2),
    // #117: a socket's messages, RELAY_MSG_RATE a second sustained with bursts of RELAY_MSG_BURST (a real match sends
    // about 17.5 a second per machine, 21 at most in any second, 175 in any 10 s; 4 machines at 60 ms frames
    // measured through a proxy, 2026-12-23); creates per address, RELAY_CREATES in RELAY_CREATE_WINDOW_S; a
    // socket's create or join, and a lasting room member's HELLO, within RELAY_HELLO_S
    msgRate: n('RELAY_MSG_RATE', 60), msgBurst: n('RELAY_MSG_BURST', 600),
    creates: n('RELAY_CREATES', 30), createWindow: s('RELAY_CREATE_WINDOW_S', 600), hello: s('RELAY_HELLO_S', 10),
    // #118: ... with one member the sole slowest for RELAY_SLOW_S: it is lost (as a stall, 'slow')
    slow: s('RELAY_SLOW_S', 20),
    frameEnd: n('RELAY_FRAME_END', FRAME_END),   // (tests only: a lower limit)
  };
  S.warn = Math.min(60000, S.idle / 2);     // the idle warning comes this long before the close
  return S;
}

export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export function fromHex(s) {
  if (typeof s !== 'string' || !/^(?:[0-9a-fA-F]{2})*$/.test(s)) return null;
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
}
const int = (v, d) => { const n = Math.trunc(Number(v ?? d)); return Number.isFinite(n) ? n : d; };
/** MENU as sent (a member's or a viewer's d.menu) is what it should be (none computed yet: nothing to send) */
export const sameMenu = (menu, want) => !want || (menu ?? [0, 0, 0]).every((x, i) => x === want[i]);
const send = (ws, data) => { try { ws.send(typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data)); } catch { /* closing */ } };

/** A fresh member's attachment (kind 'L'); `a` is the socket's handshake attachment. */
export function memberData(a, slot, order, now) {
  return {
    kind: 'L', slot, order, bin: !!a.bin, platform: a.platform, netq: !!a.netq, ua: a.ua ?? '-', game: a.game, code: a.code, create: !!a.create,
    addr: a.addr ?? a.lim ?? null,              // the join limit's hash of its address (a removal blocks it)
    hello: false, version: 0, local: 1, scores: [0], name: '',
    sent: 0, acked: 0, sentAt: {}, samples: [], nops: 4, outbox: [], rows: Array(ROWS).fill(null),
    keys: 0, lastSeen: now, lastKey: now,
    // MENU as sent (lobby version 2): the rows UP and DOWN move the highlight to (a bit each: an entry's first),
    // every row of the entries, and a KEYS number. kseq: the last KEYS' number (its fourth byte), kack: that of
    // the last with a key pressed; MENU tells the machine its press is in the lines it has (it showed the
    // highlight where it expected it meanwhile)
    menu: [0, 0, 0], kseq: 0, kack: 0,
    inMatch: false, away: false, eligible: false, sittingOut: false, flagsNumber: null, setupSent: false,
    cursor: CUR_MODE, armed: false,             // the host's lobby, a menu: its cursor, a removal armed (hostKeys),
    // a change of the host's menu that a LEFT or RIGHT must not act on before the host saw it (an arm, or the
    // cursor moved by a machine leaving): 1 marked, 2 its rows computed, 0 all of them sent; then drawnNumber
    // is the last message that drew it, and the host's KEYS acknowledging it means it saw it. lrHold: LEFT and
    // RIGHT wait for the drawing (the cursor moved)
    drawing: 0, drawnAt: 0, drawnNumber: null, lrHold: false,
    highest: -1, lastInputAt: 0, nonzero: false,
  };
}

/** The room record of a lasting room, made from a classic one by its creator's HELLO; `alias` is the
 * chosen code granted, `taken` the one refused (net.js claims it first). */
export function lastingRoom(room, mode, alias, taken, now) {
  return Object.assign(room, {
    kind: 'lasting', slots: SLOTS, settings: '', running: false, createdAt: now,
    state: LOBBY, mode, alias, taken, listed: true, note: null, idleFrom: now, warned: false,
    cdBegin: 0, cdDeadline: null, startBy: 0, seed: 0, roster: [], table: [0xFF, 0xFF, 0xFF, 0xFF], total: 0, delay: 3,
    seenFloor: now, lastInput: now, endBy: 0, startedAt: 0,
    hostUsed: 0, accAt: now, counting: false, passDue: null, reorder: {},   // (a permanent room's host time: passHost)
  });
}

export class Lasting {
  constructor(host) {
    this.h = host;                          // the NetRoom: ctx, env, room, tally, destroy
    this.S = relaySettings(host.env);
    this.module = moduleFor(host.room.game);
    this.cache = new Map();                 // ws -> { ws, d (the attachment), saved (its JSON), want }
    this.dead = new Set();                  // sockets removed from the room (closed by the relay or by the peer)
    this.closing = new Map();               // a machine the host removed (or one parting) -> when it is dropped
    this.partingReports = new Map();        // a parting member's order -> its stall's report, written as it closes
    this.pendingMatch = null;               // a match's record waiting for the BYEs after its end
    this.timing = new Map();                // a roster member's order -> its inputs' timing (timeInput)
    this.frameFirst = new Map();            // frame -> when its first input came (timeInput), the last frames only
    this.markers = new Map();               // a gone entry's order -> its next marker frame
    this.hashes = new Map();                // frame -> { slot: hash }
    this.hashHigh = -1;
    this.desync = null;                     // a desync seen: { frame, at }; the others' hashes awaited (desyncCheck)
    this.hostDelay = null;                  // the host's delay byte, its latest (a desync's report)
    this.replay = null;                     // the match's replay record since its deal (desyncReplay); null: none
    this.alarmAt = null;
    this.closed = false;
    this.list = [];
    this.r = host.room;                     // (kept after the room is deleted: the event in progress ends on it)
    this.reg = new Registry(host.env, host.room.game, host.room.code);
    const { idleFrom, lastInput, ...rest } = host.room;
    this.savedRoom = JSON.stringify(rest);
    this.savedIdle = idleFrom;
  }

  async init() {
    this.alarmAt = await this.h.ctx.storage.getAlarm();
    return this;
  }

  get room() { return this.r; }

  // ---- who is here ----
  member(ws) {
    if (this.dead.has(ws)) return null;
    let m = this.cache.get(ws);
    if (!m) {
      let d = null;
      try { d = ws.deserializeAttachment(); } catch { /* */ }
      if (!d || d.kind !== 'L') return null;
      m = { ws, d, saved: JSON.stringify(d), want: null };
      this.cache.set(ws, m);
    }
    return m;
  }

  /** the present members, in join order: the first is the host */
  members() {
    const out = [];
    for (const ws of this.h.ctx.getWebSockets()) { const m = this.member(ws); if (m) out.push(m); }
    return out.sort((x, y) => this.rank(x) - this.rank(y));
  }

  /** a member's place in join order: its order, or for a permanent room's host that passed the role on the
   * place it went to, last (in the room's record, with the host's restarted time: one write, so that a
   * reload cannot pass twice) */
  rank(m) {
    return this.room?.reorder?.[m.d.order] ?? m.d.order;
  }

  host() { return this.list[0] ?? null; }
  byOrder(order) { return this.list.find((m) => m.d.order === order) ?? null; }
  entryOf(m) { return this.room.roster.find((e) => e.order === m.d.order) ?? null; }
  players() { return this.list.reduce((n, m) => n + (m.d.hello && !m.d.away ? m.d.local : 0), 0); }
  /** the rows the host m's cursor goes over, top to bottom: MODE, the other machines (by their order),
   * LISTED (not in a permanent room: it is listed always) */
  hostTargets(m) {
    return [CUR_MODE, ...this.list.filter((x) => x !== m).map((x) => x.d.order), ...(this.room.permanent ? [] : [CUR_LISTED])];
  }
  /** the host m's cursor; MODE when its row is gone (the machine left) */
  cursorOf(m) { const c = m.d.cursor ?? CUR_MODE; return this.hostTargets(m).includes(c) ? c : CUR_MODE; }
  /** the other machine the host m's cursor is on, if any */
  aimed(m) { const c = this.cursorOf(m); return c < 0 ? null : this.list.find((x) => x !== m && x.d.order === c) ?? null; }
  /** the host m arms a removal; meanwhile its BREAK comes here (FLAGS) and only disarms it */
  armRemoval(m, now) { m.d.armed = true; this.queue(m, [DN_FLAGS, FLAG_BREAK]); this.drawMark(m, now); }
  /** a menu change the host must see before a LEFT or RIGHT acts on it */
  drawMark(m, now) { Object.assign(m.d, { drawing: 1, drawnAt: now, drawnNumber: null }); }
  /** the last drawMark's change is on the host's screen: all of its messages acknowledged, ARM_MS after it */
  drawn(m, now) { const d = m.d; return !d.drawing && d.drawnNumber != null && d.acked > d.drawnNumber && now - (d.drawnAt ?? 0) >= ARM_MS; }
  /** the host m's armed removal may be confirmed: ARM_MS after the arm, and every message that drew it (its
   * FLAGS, then the lines of REMOVE and REMOVE MACHINE n) acknowledged, so that it was on the host's screen: a
   * double tap, a bouncing stick, a second press meant for MODE or one while the host's window was full only arms */
  armSeen(m, now) { return this.drawn(m, now); }
  disarmRemoval(m) { if (m.d.armed) { m.d.armed = false; this.queue(m, [DN_FLAGS, 0]); } }

  /** the member's last sign of life: any message, or the IDLE the runtime answered */
  lastSeen(m) {
    let t = m.d.lastSeen;
    try { const a = this.h.ctx.getWebSocketAutoResponseTimestamp(m.ws); if (a) t = Math.max(t, a.getTime()); } catch { /* */ }
    return t;
  }

  /** an entry's highest frame: from its member's attachment while it is here, else as stored */
  hi(e) { const m = this.byOrder(e.order); return m ? m.d.highest : e.highest; }
  /** an entry's last input, reset at the start and after each gone decision */
  seen(e) { const m = this.byOrder(e.order); return Math.max(this.room.seenFloor, m ? m.d.lastInputAt : 0); }

  /** the last input from anyone: kept in memory, and in each player's attachment for a reload */
  lastInput() {
    let t = this.room.lastInput;
    for (const e of this.room.roster) { const m = this.byOrder(e.order); if (m) t = Math.max(t, m.d.lastInputAt); }
    return t;
  }

  nextOrder(now) {
    let o = now;
    for (const m of this.list) o = Math.max(o, m.d.order + 1);
    for (const e of this.room.roster) o = Math.max(o, e.order + 1);
    for (const k of Object.values(this.room.reorder ?? {})) o = Math.max(o, k + 1);   // (after a host that went last)
    return o;
  }

  roomMsg(m) {
    return { op: 'room', code: this.room.code, slot: m.d.slot, slots: SLOTS, bytes: this.room.bytes, settings: '' };
  }

  postMembers() {
    for (const m of this.list) send(m.ws, { op: 'members', count: this.list.length, ready: 0 });
  }

  idleReset(now) { this.room.idleFrom = now; this.room.warned = false; }

  // ---- an event: run it, then the timers, then write what changed and set the alarm ----
  event(now, fn, from = null) {
    if (this.closed) return;
    this.list = this.members();
    if (!this.reloaded) this.afterReload(now);
    this.closeRemoved(now);
    this.silence(now, from);                     // first: a dead member must not count in what the event decides
    if (this.closed) return;
    try { fn(); } catch (err) { console.error('lasting room:', err?.stack ?? String(err)); }
    if (this.closed) return;
    this.tick(now);
    if (this.closed) return;
    this.flushTallies(now);
    this.reg.sync(rowFields(this), now);
    const reg = this.reg.confirmed;            // (a write that failed is not kept: a reload tries it again)
    if (reg) for (const m of this.list) if (m.d.reg?.[1] !== reg[1]) m.d.reg = reg;
    this.persist();
    this.arm(now);
  }

  persist() {
    for (const m of this.cache.values()) {
      if (this.dead.has(m.ws)) continue;
      const s = JSON.stringify(m.d);
      if (s !== m.saved) {
        try { m.ws.serializeAttachment(m.d); m.saved = s; } catch (err) { console.error('lasting room: attachment', String(err)); }
      }
    }
    const { idleFrom, lastInput, ...rest } = this.room;
    const s = JSON.stringify(rest);
    if (s !== this.savedRoom || Math.abs(idleFrom - this.savedIdle) >= IDLE_SAVE_MS) {
      this.h.ctx.storage.put('room', this.room).catch((err) => {   // (the day's rows used up, ...): written again next time
        console.error('lasting room: put', String(err));
        this.savedRoom = null;
      });
      this.savedRoom = s;
      this.savedIdle = idleFrom;
    }
  }

  /** the earliest deadline, for the single alarm */
  deadline(now) {
    const r = this.room, S = this.S, ds = [];
    if (r.state === LOBBY) {
      ds.push(r.idleFrom + S.idle - (r.warned ? 0 : S.warn));
      // the silence check, while 2 or more machines are in: the earliest a lobby member can have been
      // silent for RELAY_SILENT_S. A dead link (a machine switched off, Wi-Fi lost) sends no Close, and
      // its heartbeat was answered by the runtime, so nothing else would wake the object to drop it and
      // redraw the others' lines. Alone, nobody sees the rows: its first event (a join) or the idle close
      // finds it. About one alarm per RELAY_SILENT_S per lobby with 2+ machines; none in a match (its own
      // silence check runs) and none for a lone machine. Never sooner than RELAY_SILENT_S / 2 after the
      // last alarm: members whose IDLEs are staggered on purpose cannot have it fire more than twice per
      // RELAY_SILENT_S, and a dead machine is still found within 1.5 RELAY_SILENT_S
      const lobby = this.list.filter((m) => !m.d.inMatch);
      if (lobby.length >= 2) {
        ds.push(Math.max(Math.min(...lobby.map((m) => this.lastSeen(m))) + S.silent, (this.firedAt ?? 0) + S.silent / 2));
      }
      const p = this.passAt(now);
      if (p != null && p > now) ds.push(p);          // (only a future one: never an alarm loop)
      if (r.permanent) {                             // a member's idle warning, then its eviction (idleMembers)
        for (const m of lobby) {
          const w = m.d.lastKey + S.idle - S.warn;
          ds.push(w > now ? w : m.d.lastKey + S.idle);
        }
      }
    } else if (r.state === COUNTDOWN) {
      if (r.cdDeadline == null) ds.push(r.cdBegin + FLAGS_WAIT_MS);
      else {
        const k = this.countdownLeft(now);           // the rows change at each whole second left
        ds.push(r.cdDeadline - (k - 1) * 1000);
      }
    } else if (r.state === STARTING) ds.push(r.startBy);
    else if (r.state === RUNNING || r.state === ENDING) {
      if (this.desync) ds.push(this.desync.at + DESYNC_WAIT_MS);   // (the report waits no longer for a silent machine)
      if (r.state === ENDING) ds.push(r.endBy);
      else ds.push(this.lastInput() + S.stall);
      // the silence check: the latest last input of the members ahead of the lowest, plus GONE_S.
      // All level, nobody can be lost before one of them sends again: now plus GONE_S at the earliest
      // (the design's "oldest last-seen plus 5 s", which once past would have the alarm poll)
      for (const e of r.roster) {                  // a paced member with lines held up to its highest (release)
        if (!e.gone && this.heldUpTo(e, this.hi(e))) ds.push(this.seen(e) + PACE_SILENT_MS);
      }
      const act = r.roster.filter((e) => !e.gone && !e.ended);
      if (act.length >= 2) {
        const his = act.map((e) => this.hi(e)), low = Math.min(...his), top = Math.max(...his);
        ds.push(low < top
          ? Math.max(...act.filter((e) => this.hi(e) > low).map((e) => this.seen(e))) + S.gone
          : Math.max(now, Math.min(...act.map((e) => this.seen(e)))) + S.gone);
      }
    }
    if (this.reg.pendingAt != null) ds.push(this.reg.pendingAt);   // a registry change waiting for its turn
    if (this.room.tallyAt != null) ds.push(this.room.tallyAt + TALLY_FLUSH_MS);   // the tallies waiting
    for (const at of this.closing.values()) ds.push(at);           // a removed machine to drop
    for (const at of Object.values(this.room.blocks ?? {})) ds.push(at);   // a removal's block to forget
    if (!ds.length) return null;
    return Math.max(Math.min(...ds), now + ALARM_MIN_MS);
  }

  /** set the alarm only when none is set or this deadline is earlier: never pushed back by events */
  arm(now) {
    const d = this.deadline(now);
    if (d == null) return;
    if (this.alarmAt == null || d < this.alarmAt) {
      this.alarmAt = d;
      this.alarmWrites = (this.alarmWrites ?? 0) + 1;   // (tests: test-alarms)
      this.h.ctx.storage.setAlarm(d).catch((err) => {              // set again by the next event
        console.error('lasting room: setAlarm', String(err));
        if (this.alarmAt === d) this.alarmAt = null;
      });
    }
  }

  async alarm(now) {
    this.alarmAt = null;
    this.firedAt = now;                         // (the silence alarm's spacing; lost with memory, harmlessly)
    this.event(now, () => {});
  }

  // ---- joins and leaves ----
  /** HELLO from the creator, alone in the classic room it created: the room becomes lasting */
  convert(ws, a, b, now) {
    const d = memberData(a, 0, now, now);
    try { ws.serializeAttachment(d); } catch { /* */ }
    this.event(now, () => {
      const m = this.member(ws);
      this.list = [m];
      this.postMembers();
      this.up(m, b, now);
      this.room.mode = b[3] & 1;
    });
  }

  /** a join: 'joined', 'full' (after the silent members are gone), or 'gone' when removing them
   * emptied the room, which is then deleted (the joiner gets "room unknown", as from relay.py) */
  join(ws, a, now, onJoin = () => {}) {
    let full = false;
    this.event(now, () => {
      if (this.list.length >= SLOTS) { full = true; return; }
      onJoin();                                  // (its changes to the room are written with the join)
      const held = new Set(this.list.map((m) => m.d.slot));
      let slot = 0;
      while (held.has(slot)) slot++;
      const d = memberData(a, slot, this.nextOrder(now), now);
      try { ws.serializeAttachment(d); } catch { /* */ }
      const m = this.member(ws);
      this.list.push(m);
      send(ws, this.roomMsg(m));
      this.postMembers();
      this.idleReset(now);
    });
    return this.closed ? 'gone' : full ? 'full' : 'joined';
  }

  /** a member's socket closed (close: the WebSocket close code and reason, null for an error) */
  close(ws, now, close = undefined) {
    const m = this.member(ws);
    if (m) this.event(now, () => this.remove(m, now, close));
    this.dead.add(ws);
  }

  /** a socket leaves the room for good: its attachment says so before it closes, so that a peer that
   * never answers the Close (a dead link stays in getWebSockets for minutes) is no member after a reload */
  retire(ws) {
    if (!this.dead.has(ws)) { try { ws.serializeAttachment({ kind: 'closed' }); } catch { /* already closed */ } }
    this.dead.add(ws);
    this.cache.delete(ws);
  }

  /** a member leaves (its socket closed, or the relay closed it). close: how its socket closed, {code,
   * reason} (code null: an error); undefined when the relay removed it */
  remove(m, now, close = undefined) {
    if (!this.list.includes(m)) return;
    const wasHost = m === this.host();
    const was = this.host();                   // the host's cursor on m: it stays at that place (the next one), not
    const keep = !wasHost && was.d.cursor === m.d.order   // MODE: a confirm on its way would toggle the mode
      ? this.list.filter((x) => x !== was).indexOf(m) : -1;
    const e = this.entryOf(m);
    // (one that sent END has finished). The reason says how its socket closed: 'closed 1000' (on purpose: 1000,
    // 1001, 1005), 'closed 1006' (the link dropped without a Close), ..., 'link lost' (a socket error)
    if (e && !e.gone && !e.ended && PLAYING.has(this.room.state)) this.lose(e, now, 'closed', closeWhy(close), close);
    this.retire(m.ws);
    this.list = this.list.filter((x) => x !== m);
    if (!this.list.length) return this.delete();
    if (this.room.state === COUNTDOWN && wasHost) this.cancel(now, 'HOST LEFT');
    if (wasHost) this.hostReset(now);          // the new host's time
    const host = this.host();
    if (keep >= 0) {                           // (removed by the host, or left by itself: disarmed)
      this.disarmRemoval(host);
      const others = this.list.filter((x) => x !== host).map((x) => x.d.order);
      host.d.cursor = others.length ? others[Math.min(keep, others.length - 1)] : CUR_MODE;
      this.drawMark(host, now);                // a LEFT or RIGHT on its way must not act on the new row (MODE:
      host.d.lrHold = true;                    // the mode) before the host saw it
    }
    this.postMembers();
    this.idleReset(now);
  }

  /** the relay closes a member's socket with a code of its own (1008: too many messages, no HELLO in time): it
   * leaves the room as one whose socket closed so */
  kick(ws, now, code, reason) {
    const m = this.member(ws);
    if (!m) { try { ws.close(code, reason); } catch { /* */ } return; }
    this.event(now, () => {
      send(ws, { op: 'dropped', slot: m.d.slot, reason });
      this.remove(m, now, { code, reason });   // (retire: its attachment says closed)
      try { ws.close(code, reason); } catch { /* */ }
    });
  }

  /** the relay ends a member's connection: `dropped` with its slot (-1: the room closes), then close */
  drop(m, slot, reason) {
    send(m.ws, reason ? { op: 'dropped', slot, reason } : { op: 'dropped', slot });
    if (!this.dead.has(m.ws)) { try { m.ws.serializeAttachment({ kind: 'closed' }); } catch { /* */ } }
    try { m.ws.close(1000, reason ?? 'dropped'); } catch { /* */ }
  }

  delete() {
    const r = this.room;                       // the last member left during a match: its record, as nobody left
    if (r && PLAYING.has(r.state) && r.startedAt && !this.closed) {
      try { this.matchReport(Date.now(), 'nobody left'); } catch (err) { console.error('match report:', err?.stack ?? String(err)); }
    }
    if (!this.closed) this.flushTallies(Date.now(), true);   // (the record goes with the room)
    if (!this.closed) {
      this.matchWrite();
      for (const order of [...this.partingReports.keys()]) this.stallWrite(order, Date.now());
    }
    this.closed = true;
    this.h.destroy().catch((err) => console.error('lasting room:', String(err)));
  }

  /** idle: every member gets dropped -1 and the room goes */
  closeRoom() {
    for (const m of this.list) { this.drop(m, -1, 'idle'); this.dead.add(m.ws); }
    this.list = [];
    this.delete();
  }

  // ---- the diagnostics ----
  /** a BYE (y: checked, null: none) from the member whose data (attachment) is d, present or parting:
   * logged (Workers Logs), tallied (net-bye: why and platform), kept on its roster entry while its match is on
   * (the match's record, the stall's row), else on its data; one that comes after its match's end goes into
   * that match's record while it waits (MATCH_WAIT_MS), else it is only logged. Never acted on */
  diag(d, kind, y, now) {
    if (!y || !d) return;
    const r = this.room, match = r.matches ?? 0;
    y.match = match;
    const e = PLAYING.has(r.state) ? r.roster.find((x) => x.order === d.order) : null;
    if (e) e[kind] = y;
    else if (d.kind === 'L') d[kind] = y;
    const late = !e && this.pendingMatch?.report.match === match ? this.pendingMatch.byOrder.get(d.order) : null;
    if (late) late[kind] = y;
    const rep = this.partingReports.get(d.order);   // (a stall's row, waiting for its socket to close)
    if (rep) rep[kind] = y;
    const where = kind === 'bye' && y.why >= 0x10 && y.why < 0x20 ? 'in the lobby' : `match ${match}${e ? '' : ' (over)'}`;
    console.log(`room ${r.code}: ${kind.toUpperCase()} ${where} slot ${d.slot} ${d.platform ?? 'other'} "${d.ua ?? '-'}" ${JSON.stringify(y)}`);
    if (kind === 'bye') this.h.tallyLater(['net-bye', `${y.name} ${d.platform ?? 'other'}`]);
  }

  /** a BYE from a socket lost to the stall rule (its attachment says parting) while it waits to be closed */
  partUp(a, b, now) {
    if (b[0] === UP_BYE) this.diag(a, 'bye', byeOf(b), now);
  }

  /** The relay's own timing of a member's inputs in this match, from their arrival (memory only, a few operations
   * per input, nothing written per input; a reload starts it afresh): the inputs, the mean and longest interval
   * between them (the first from the start), how many of its frames came after another member's of the same
   * frame and by how much (mean, most), and its last GAPS_KEPT intervals (a stall's report: slower and slower,
   * or stopped dead). */
  timeInput(e, frame, now) {
    let t = this.timing.get(e.order);
    if (!t) this.timing.set(e.order, t = { n: 0, last: this.room.startedAt || now, sum: 0, max: 0, late: 0, lateSum: 0, lateMax: 0, gaps: [] });
    const gap = now - t.last;
    t.n++; t.sum += gap; t.last = now;
    if (gap > t.max) t.max = gap;
    t.gaps.push(gap);
    if (t.gaps.length > GAPS_KEPT) t.gaps.shift();
    const first = this.frameFirst.get(frame);
    if (first === undefined) {
      this.frameFirst.set(frame, now);
      if (this.frameFirst.size > 256) for (const f of this.frameFirst.keys()) { if (this.frameFirst.size <= 128) break; this.frameFirst.delete(f); }
    } else if (now > first) {
      const by = now - first;
      t.late++; t.lateSum += by;
      if (by > t.lateMax) t.lateMax = by;
    }
  }

  /** a member's timing for a record (gaps: its last intervals too) */
  timingOf(e, now, gaps = false) {
    const t = this.timing.get(e.order);
    if (!t) return null;
    const x = { inputs: t.n, avgMs: t.n ? Math.round(t.sum / t.n) : null, maxMs: t.max, silentMs: now - t.last,
                late: t.late, lateAvgMs: t.late ? Math.round(t.lateSum / t.late) : null, lateMaxMs: t.lateMax };
    if (gaps) x.lastMs = [...t.gaps];
    return x;
  }

  /** a member lost to the stall rule: told so (dropped) and out of the room now, its socket closed RELAY_BYE_WAIT_S
   * later (closeRemoved, by the alarm: its attachment says when, so a reload closes it too) */
  part(m, now) {
    const d = m.d;
    send(m.ws, { op: 'dropped', slot: d.slot });
    this.remove(m, now);
    if (this.closed) { try { m.ws.close(1000, 'dropped'); } catch { /* */ } return; }
    const at = now + this.S.byeWait;
    try { m.ws.serializeAttachment({ kind: 'closed', closeAt: at, slot: d.slot, parting: true, order: d.order, platform: d.platform, ua: d.ua }); } catch { /* */ }
    this.closing.set(m.ws, at);
  }

  // ---- the tallies ----
  /** rows [metric, key, n] for metrics_daily, counted on today's (UTC) day, kept in the room's record */
  addTally(rows, now = Date.now()) {
    const r = this.room;
    if (!r) return;
    const day = new Date(now).toISOString().slice(0, 10), t = r.tallies ?? (r.tallies = {});
    for (const [metric, key, n = 1] of rows) {
      const k = `${day}\t${metric}\t${key}`;
      t[k] = (t[k] ?? 0) + n;
    }
    if (r.tallyAt == null) r.tallyAt = now;
  }

  /** the tallies waiting, to D1 when the first is TALLY_FLUSH_MS old (or force: the room closes) */
  flushTallies(now, force = false) {
    const r = this.room;
    if (!r?.tallies || r.tallyAt == null || (!force && now - r.tallyAt < TALLY_FLUSH_MS)) return;
    const rows = takeTallies(r);
    if (rows.length) this.h.tally(...rows).catch(() => {});
  }

  // ---- messages ----
  onMessage(ws, msg, now) {
    const m = this.member(ws);
    if (!m) return;
    this.event(now, () => {
      m.d.lastSeen = now;
      const op = msg.op;
      if (op === 'msg') {
        const to = int(msg.to, -1), data = String(msg.data ?? '');
        if (data.length > 64) return send(ws, { op: 'error', code: E_PARAM, text: 'msg too long' });
        if (to !== RELAY_ADDR) return send(ws, { op: 'error', code: E_PARAM, text: 'no messages between members in a lasting room' });
        const b = fromHex(data);
        if (!b) return send(ws, { op: 'error', code: E_PARAM, text: 'bad data' });
        if (b.length) this.up(m, b, now);
      } else if (op === 'input') this.onInput(m, msg, now);
      else if (op === 'hash') this.onHash(m, msg, now);
      else if (op === 'ping') send(ws, { op: 'pong', t: msg.t });
      else if (op === 'ready') { /* the host starts with a key */ }
      else if (op === 'leave') {
        try { ws.serializeAttachment({ kind: 'closed' }); } catch { /* */ }
        try { ws.close(1000, 'leave'); } catch { /* */ }
        this.remove(m, now);
      }
      else if (op === 'create' || op === 'join') send(ws, { op: 'error', code: E_PARAM, text: 'already in a room' });
      else send(ws, { op: 'error', code: E_PARAM, text: 'unknown op' });
    }, ws);
  }

  up(m, b, now) {
    const k = b[0], d = m.d;
    if (k === UP_IDLE) send(m.ws, PONG_LINE);                 // (the runtime answers the exact line itself)
    else if (k === UP_HELLO && b.length >= 3) {
      if (!d.hello) {
        d.hello = true; d.version = Math.min(b[1], LOBBY_VERSION);
        d.local = Math.min(Math.max(b[2], 1), 3);
        d.scores = Array(d.local).fill(0);
        if (this.room.fresh && b.length >= 4 && m === this.host()) {   // a permanent room's first member: as a creator
          this.room.mode = b[3] & 1;
          this.room.fresh = false;
        }
        d.name = helloName(b);
      }
    } else if (k === UP_KEYS && b.length >= 3) {
      d.kseq = b.length > 3 ? b[3] : 0;
      this.onKeys(m, b[1], b[2], now);
    } else if (k === UP_END) this.onEnd(m, b, now);
    else if (k === UP_BYE) this.diag(m.d, 'bye', byeOf(b), now);
    else if (k === UP_FORFEIT) {
      this.diag(m.d, 'bye', byeOf(b), now);   // (0.4.0's has the BYE's layout, why 7; an older one: 1 byte)
      const e = this.entryOf(m), st = this.room.state;
      if (e && d.inMatch && !e.gone && (st === RUNNING || st === ENDING)) {
        e.forfeited = true;
        this.lose(e, now, 'forfeit');
      }
    }
  }

  /** KEYS' received count: acknowledges up to it, unless it is above what was sent */
  ack(m, count, now) {
    const d = m.d, delta = (count - d.acked) & 0xFF;
    if (delta === 0 || delta > d.sent - d.acked) return;
    d.acked += delta;
    const nops = Object.keys(d.sentAt).map(Number).filter((n) => n < d.acked);   // (only NOPs are timed)
    if (nops.length) {                         // the newest NOP acknowledged, even with a line after it
      d.samples.push(Math.min(now - d.sentAt[Math.max(...nops)], RTT_MAX_MS));   // (a very slow link: delay 8)
      if (d.samples.length > 4) d.samples.shift();
    }
    for (const n of nops) delete d.sentAt[n];
  }

  onKeys(m, keys, count, now) {
    const d = m.d, r = this.room;
    this.ack(m, count, now);
    const prev = d.keys;
    d.keys = keys;
    let edge = keys & ~prev;
    if (edge) d.kack = d.kseq;
    if (keys & K_BREAK) edge &= ~K_SPACE;    // on the Spectrum BREAK is CAPS SHIFT + SPACE
    if (keys) {
      d.lastKey = now;
      this.idleReset(now);
      d.away = false;
    }
    if (d.inMatch) return;
    if (r.state === LOBBY && m === this.host()) this.hostKeys(m, keys, prev, edge, now);
    else if (r.state === COUNTDOWN && edge & K_BREAK) {
      if (m === this.host()) this.cancel(now, 'START CANCELLED');
      else if (d.eligible) d.sittingOut = !d.sittingOut;
    }
  }

  /** The host's keys in the lobby, a menu as the title's (docs/rooms-design.md, "Keys and rates"). SPACE
   * starts the countdown when pressed (2 or more players). UP and DOWN move a cursor over MODE, the other
   * machines' rows and LISTED (hostTargets); LEFT or RIGHT change the cursor's row: the mode, LISTED, or on a
   * machine arm its removal, which a second LEFT or RIGHT carries out. While a removal is armed, SPACE, UP,
   * DOWN and BREAK (FLAGS sends it here meanwhile) only disarm it, UP and DOWN moving on as well. Only a key
   * pressed in this lobby counts (one held from a match, or across a BREAK, does not). As relay.py's host_keys. */
  hostKeys(m, keys, prev, edge, now) {
    const d = m.d, r = this.room;
    if (keys & K_BREAK) {                      // (BREAK leaves on the machine, unless a removal is armed)
      if (edge & K_BREAK) this.disarmRemoval(m);
      return;
    }
    const targets = this.hostTargets(m), cur = this.cursorOf(m);
    if (edge & K_SPACE) {
      if (d.armed) this.disarmRemoval(m);
      else if (this.players() >= 2) this.startCountdown(now);
      return;
    }
    if (edge & (K_UP | K_DOWN)) {
      this.disarmRemoval(m);
      const i = targets.indexOf(cur) + (edge & K_DOWN ? 1 : -1);
      d.cursor = targets[Math.min(Math.max(i, 0), targets.length - 1)];
      return;
    }
    if (!(edge & (K_LEFT | K_RIGHT))) return;
    if (d.lrHold) {                            // the cursor moved by a machine leaving, not seen yet: nothing
      if (!this.drawn(m, now)) return;
      d.lrHold = false;
    }
    const x = this.aimed(m);
    if (cur === CUR_MODE) r.mode ^= 1;
    else if (cur === CUR_LISTED) r.listed = !r.listed;
    else if (x && !d.armed) this.armRemoval(m, now);
    else if (x && this.armSeen(m, now)) {      // (too soon: nothing, it stays armed)
      this.disarmRemoval(m);
      this.evict(x, now);                      // (the cursor stays at that place, the next machine, unarmed: a third
    }                                          // press arms it, it does not remove it; remove)
  }

  /** The host removes a machine, in the lobby: its screen says so for REMOVED_SHOW_MS, then it is dropped
   * (the game shows ROOM CLOSED OR CONNECTION LOST); its address (the hash the join limit uses, IPv6 per
   * /64; an HMAC with the secret STATS_SALT, never the address) may not join this room again for
   * RELAY_REMOVED_S: a block in the room's record, no D1, dropped from it when it ends (an alarm). */
  evict(x, now) {
    const r = this.room;
    if (!this.list.includes(x) || x === this.host() || r.state !== LOBBY) return;
    const blocks = {};
    for (const [k, t] of Object.entries(r.blocks ?? {})) if (t > now) blocks[k] = t;
    // (a member connected before the removal was deployed, or with no STATS_SALT, has no addr: no block)
    if (x.d.addr) blocks[x.d.addr] = now + this.S.removed;
    r.hostUsed = (r.hostUsed ?? 0) + this.S.permanentPenalty;   // (a permanent room's host: each removal costs it time)
    r.blocks = blocks;
    if (x.d.hello && !x.d.inMatch) {           // (best effort: what the window takes; it is closed anyway)
      // only rows 5 to 7 go: rows never sent stay so (else they would fill the window first)
      x.d.rows = x.d.rows.map((w) => w ?? ['', false]);
      x.want = x.d.rows.map((w) => [...w]);
      x.want.splice(5, 3, [centre('THE HOST REMOVED THIS MACHINE'), false], ['', false], ['', false]);
      this.flush(x, now);
    }
    const slot = x.d.slot;
    this.remove(x, now);                       // (its attachment says closed: no member after a reload)
    try { x.ws.serializeAttachment({ kind: 'closed', closeAt: now + REMOVED_SHOW_MS, slot }); } catch { /* */ }
    this.closing.set(x.ws, now + REMOVED_SHOW_MS);
    this.h.tallyLater(['net-problem', 'removed by the host']);
  }

  /** the removed machines whose time to read is over: dropped, closed */
  closeRemoved(now) {
    for (const [ws, at] of this.closing) {
      if (at > now) continue;
      this.closing.delete(ws);
      let a = null;
      try { a = ws.deserializeAttachment(); } catch { /* */ }
      if (a?.parting) {                        // lost to the stall rule: told so already; its stall's row now
        try { ws.close(1000, 'dropped'); } catch { /* */ }
        this.stallWrite(a.order, now);
        continue;
      }
      send(ws, { op: 'dropped', slot: a?.slot ?? 0, reason: 'removed' });
      try { ws.close(1000, 'removed'); } catch { /* */ }
    }
  }

  /** a join from an address the host removed within RELAY_REMOVED_S */
  blocked(addr, now) { return !!addr && (this.room.blocks?.[addr] ?? 0) > now; }

  // ---- the window ----
  /** a relay message for the window. A member that does not acknowledge must not grow it without end:
   * a queued FLAGS gives way to the next one (only the latest state matters), and the queue is capped */
  queue(m, payload, tag = null) {
    const hex = toHex(payload), box = m.d.outbox;
    if (payload[0] === DN_FLAGS) m.d.outbox = box.filter(([h]) => !h.startsWith('04'));
    m.d.outbox.push([hex, tag]);
    if (m.d.outbox.length > OUTBOX_MAX) m.d.outbox.splice(0, m.d.outbox.length - OUTBOX_MAX);
  }

  /** what the window allows: the queued messages first, then the rows that changed, then NOPs */
  flush(m, now) {
    const d = m.d;
    if (!d.hello || this.dead.has(m.ws)) return;
    while (d.sent - d.acked < WINDOW) {
      let hex, tag = null;
      if (d.outbox.length) [hex, tag] = d.outbox.shift();
      else if (d.inMatch) break;
      else {
        const want = m.want ?? [];
        const i = want.findIndex((w, i) => !d.rows[i] || d.rows[i][0] !== w[0] || d.rows[i][1] !== w[1]);
        if (i >= 0) {
          d.rows[i] = want[i];
          const [text, hl] = want[i];
          hex = toHex([DN_LINE, i | (hl ? 0x80 : 0)]) + toHex(new TextEncoder().encode(text));
        } else if (d.version >= 2 && !sameMenu(d.menu, m.wantMenu)) {   // after the lines: the machine, which moved
          d.menu = [...m.wantMenu];                                     // the highlight itself at its press, now
          hex = toHex([DN_MENU, ...d.menu]);                            // has the relay's
        } else if (d.nops && d.sent === d.acked) {
          d.nops--;
          hex = toHex([DN_NOP]);
        } else break;
      }
      const number = d.sent;
      send(m.ws, { op: 'msg', from: RELAY_ADDR, data: hex });
      // the round trip is sampled with NOPs only: a burst of 32-byte lines takes longer on a slow
      // link than a match's input lines, and would make the delay too high
      if (hex === '00') d.sentAt[number] = now;
      d.sent++;
      if (tag === 'flags') d.flagsNumber = number;
      else if (tag === 'setup') d.setupSent = true;
    }
    const want = m.want;
    if (d.drawing === 2 && want && !d.outbox.length && !d.inMatch
        && want.every((w, i) => d.rows[i] && d.rows[i][0] === w[0] && d.rows[i][1] === w[1])
        && (d.version < 2 || sameMenu(d.menu, m.wantMenu))) {
      d.drawing = 0;
      d.drawnNumber = d.sent - 1;              // (the change's last line, or its FLAGS, is in)
    }
  }

  // ---- the countdown ----
  startCountdown(now) {
    const r = this.room;
    Object.assign(r, { state: COUNTDOWN, note: null, cdBegin: now, cdDeadline: null });
    for (const m of this.list) {
      Object.assign(m.d, { sittingOut: false, armed: false });   // (the host's SPACE starts only unarmed)
      if (m.d.hello && !m.d.inMatch) {
        m.d.eligible = true;
        m.d.flagsNumber = null;
        this.queue(m, [DN_FLAGS, FLAG_BREAK], 'flags');
      }
    }
  }

  countdownLeft(now) {
    const r = this.room;
    if (r.cdDeadline == null) return Math.max(1, Math.ceil(this.S.countdown / 1000));
    return Math.max(1, Math.ceil((r.cdDeadline - now) / 1000 - 1e-9));
  }

  flagsOff() {
    for (const m of this.list) if (m.d.eligible) { this.queue(m, [DN_FLAGS, 0]); m.d.eligible = false; }
  }

  cancel(now, note) {
    this.flagsOff();
    for (const m of this.list) m.d.sittingOut = false;
    this.room.state = LOBBY;
    this.room.note = note;
    this.idleReset(now);
  }

  rtt(m) { return m.d.samples.length ? Math.max(...m.d.samples) : null; }

  lobbyDelay() { return this.matchDelay(this.list.filter((m) => m.d.hello && !m.d.away)); }

  /** ceil((r1 + r2) / 2 / 60 ms) for the two slowest machines; one machine: ceil(r1 / 60 ms) */
  matchDelay(ms) {
    // a machine not sampled yet counts with the default delay's round trip, not left out
    const r = ms.map((m) => this.rtt(m) ?? DEFAULT_RTT_MS).sort((a, b) => b - a);
    if (!r.length) return 3;
    const d = ms.length === 1 ? r[0] : (r[0] + r[1]) / 2;
    return Math.min(Math.max(Math.ceil(d / 60 - 1e-9), 1), 8);
  }

  endCountdown(now) {
    const r = this.room;
    const play = this.list.filter((m) => m.d.eligible && !m.d.sittingOut && !m.d.away && !m.d.inMatch);
    if (play.reduce((n, m) => n + m.d.local, 0) < 2) return this.cancel(now, 'NOT ENOUGH PLAYERS');
    this.flagsOff();
    const host = this.host();
    play.sort((x, y) => (x === host ? 0 : 1) - (y === host ? 0 : 1) || this.rank(x) - this.rank(y));   // seat order: the host first
    // #127: slot 0 is the slot whose machine decides the input delay in the match (netplay.c adapt_window; the
    // other machines follow its delay byte); nothing else in the game depends on it: the seats, the players'
    // colours and PLAYER n follow the seat table, which stays in this order. A Spectrum (PLAT_NET_NO_ADAPT: it
    // keeps the lobby's delay as the deciding machine) is dealt slot 0 only when no machine can adapt: the first
    // seated one that can gets it; the others 1 and up in seat order
    const seatedOf = new Set();
    for (let i = 0, p = 0; i < play.length && p < 4; p += play[i].d.local, i++) seatedOf.add(play[i]);
    const lead = play.find((m) => adapts(m) && seatedOf.has(m)) ?? play.find(adapts) ?? play[0];
    const slots = new Map([[lead, 0]]);
    for (const m of play) if (!slots.has(m)) slots.set(m, slots.size);
    r.roster = [];
    this.markers.clear();
    play.forEach((m) => {
      const i = slots.get(m);
      if (m.d.slot !== i) { m.d.slot = i; send(m.ws, this.roomMsg(m)); }
      r.roster.push({ order: m.d.order, slot: i, seated: false, gone: false, F: 0, ended: false, end: null, forfeited: false, highest: -1,
                      platform: m.d.platform ?? 'other', ua: m.d.ua ?? '-', name: m.d.name ?? '' });   // (a stall's report and the
                                                                // match's record, once it has left)
    });
    r.table = [0xFF, 0xFF, 0xFF, 0xFF];
    let p = 0;
    for (const e of r.roster) {                // seat the players in seat order (the roster's), up to 4
      const m = this.byOrder(e.order);
      for (let local = 0; local < m.d.local; local++) {
        if (p < 4) { r.table[p++] = e.slot * 4 + local; e.seated = true; }
      }
    }
    r.total = p;
    r.delay = this.matchDelay(play);
    for (const m of play) {
      // (sentAt cleared: a NOP still on its way is no round trip after the match)
      Object.assign(m.d, { inMatch: true, setupSent: false, highest: -1, lastInputAt: 0, nonzero: false, sentAt: {} });
      this.queue(m, this.module.setup(this), 'setup');
    }
    // the replay record starts with the deal: a member lost before frame 0 (its window full) is in it
    this.replay = { seed: null, setup: toHex(this.module.setup(this)), inputs: [], gone: [] };
    r.state = STARTING;
    r.startBy = now + FLAGS_WAIT_MS;
  }

  sendStart(now) {
    const r = this.room;
    let seed = r.seed;
    while (seed === r.seed) seed = 1 + Math.floor(Math.random() * 0xFFFF);
    r.seed = seed;
    const mask = r.roster.reduce((x, e) => x | (1 << e.slot), 0);
    this.hashes.clear();
    this.hashHigh = -1;
    this.desync = null;
    this.endResult = null;
    this.timing.clear();
    this.frameFirst.clear();
    this.hostDelay = r.delay;
    if (this.replay) this.replay.seed = seed;
    r.matches = (r.matches ?? 0) + 1;          // (a desync report's match number)
    r.lastInput = r.seenFloor = r.startedAt = r.lastStartedAt = now;
    for (const e of r.roster) {
      const m = this.byOrder(e.order);
      if (!e.gone && m) send(m.ws, { op: 'start', seed, frame: 0, mask });
    }
    for (const e of r.roster) {                // n: the frame it deals; ds: the host's delay byte per frame from
      const m = this.byOrder(e.order);         // db on, hd the latest; h: held lines (pace, release)
      if (m) m.d.pace = !m.d.bin && PACED.has(m.d.platform) && !m.d.netq ? { n: -1, db: 0, ds: '', hd: r.delay, h: '' } : undefined;
    }
    r.state = RUNNING;
    this.advanceMarkers();
    const first = !r.started;
    r.started = true;
    this.h.tallyLater(['net-games', r.game], ['net-seats', r.total],
      ...r.roster.map((e) => ['net-platform', this.byOrder(e.order)?.d.platform ?? 'other']),
      ...(first ? [['net-rooms', 'started']] : []));
  }

  // ---- the match ----
  /** a member's roster entry while it plays: not gone, in the match, the match running */
  playing(m) {
    const e = this.entryOf(m), st = this.room.state;
    if (!e || e.gone || !m.d.inMatch || (st !== RUNNING && st !== ENDING)) return null;
    return e;
  }

  sendInput(slot, frame, data, exclude = null) {
    const text = JSON.stringify({ op: 'input', frame, slot, data });
    if (this.replay && frame < REPLAY_FRAMES) {  // (each frame once per slot: a repeat never gets here)
      const rows = this.replay.inputs;
      while (rows.length <= frame) rows.push({});
      rows[frame][slot] = data;
    }
    const blob = new Uint8Array([slot, frame & 0xFF, (frame >> 8) & 0xFF, ...fromHex(data)]);
    for (const e of this.room.roster) {
      if (e === exclude || e.gone) continue;
      const m = this.byOrder(e.order);
      if (!m || !m.d.inMatch) continue;
      const p = m.d.pace;
      if (p && (p.h || frame > p.n + this.paceAhead())) {
        if (p.over) continue;
        if (p.h.length >= HELD_MAX * (5 + 2 * this.room.bytes)) { p.h = ''; p.over = true; continue; }   // onInput loses it
        p.lo = p.h ? Math.min(p.lo ?? frame, frame) : frame;   // the lowest frame held
        p.h += slot.toString(16) + frame.toString(16).padStart(4, '0') + data;
        this.release(e);
      } else send(m.ws, m.d.bin ? blob : text);
    }
  }

  /** the frames a paced member's lines are held for after it deals: 9, 4, 3 for 2, 3, 4 machines */
  paceAhead() { return Math.max(1, Math.floor(PACE_LINES / Math.max(1, this.room.roster.length - 1))); }

  /** the held lines of a paced member: [slot, frame, data hex] */
  held(p) {
    const w = 5 + 2 * this.room.bytes, out = [];
    for (let i = 0; i + w <= p.h.length; i += w) {
      out.push([parseInt(p.h[i], 16), parseInt(p.h.slice(i + 1, i + 5), 16), p.h.slice(i + 5, i + w)]);
    }
    return out;
  }

  /** a line held for a frame up to f */
  heldUpTo(e, f) {
    const p = this.byOrder(e.order)?.d.pace;
    return !!p?.h && this.held(p).some(([, fr]) => fr <= f);
  }

  /** the delay a paced member follows after dealing frame (the room's before frame 0); null: not known yet */
  delayAt(p, frame) {
    if (frame < 0) return this.room.delay;
    const i = frame - p.db;
    if (i >= 0 && i < p.ds.length) return Number(p.ds[i]);
    const host = this.room.roster.find((e) => e.slot === 0);
    if (!host || host.gone || frame <= this.hi(host)) return p.hd;   // (the host gone: the delay kept)
    return null;
  }

  /** a paced member's held lines up to the frame it deals + paceAhead (force: up to its own highest) */
  release(e, force = false) {
    const m = this.byOrder(e.order), p = m?.d.pace;
    if (!p) return;
    const h = this.hi(e);
    if (e.slot === 0) p.n = Math.max(p.n, h - p.hd);   // the host: its own delay byte of its highest frame
    else {
      // A joiner at step M (dealing frame M) sends its frames up to M + the delay it follows there, the host's
      // byte of frame M - 1 (netplay.c: one frame, two going up, none going down). So it deals M for certain
      // only once its highest reaches that and that frame is new at step M: after a delay decrease steps send
      // nothing and tell nothing, and the estimate stays at the last step that sent (a frame behind at most,
      // never ahead). p.r: the highest the step it deals sends (relay.py's reach)
      let reach = p.r ?? p.n + (this.delayAt(p, p.n - 1) ?? p.hd), n = p.n;
      for (;;) {
        const d = this.delayAt(p, n);
        if (d == null) break;
        n++;
        if (n + d <= reach) continue;            // step n sends nothing: no evidence of it (yet)
        if (n + d > h) break;
        p.n = n; reach = n + d;
      }
      p.r = reach;
    }
    const cut = p.n - 2 - p.db;                  // the delays it can no longer ask for
    if (cut > 0) { p.ds = p.ds.slice(cut); p.db += cut; }
    if (!p.h) return;
    const upto = Math.max(force ? h : -1, p.n + this.paceAhead()), keep = [];
    if (p.lo > upto) return;                     // nothing to release: no unpacking on every input
    let lo;
    for (const [slot, frame, data] of this.held(p)) {
      if (frame <= upto) send(m.ws, JSON.stringify({ op: 'input', frame, slot, data }));
      else {
        keep.push(slot.toString(16) + frame.toString(16).padStart(4, '0') + data);
        lo = lo === undefined ? frame : Math.min(lo, frame);
      }
    }
    p.h = keep.join('');
    p.lo = lo;
  }

  onInput(m, msg, now) {
    const e = this.playing(m);
    if (!e) return;                            // not playing: a late line after a forfeit, a waiting member
    const frame = int(msg.frame, -1), raw = fromHex(String(msg.data ?? '')) ?? new Uint8Array(0);
    if (frame < 0 || raw.length !== this.room.bytes) return send(m.ws, { op: 'error', code: E_PARAM, text: 'bad input' });
    if (frame > m.d.highest + AHEAD_MAX || frame > 0xFFFF) return send(m.ws, { op: 'error', code: E_PARAM, text: 'frame too far ahead' });
    if (frame <= m.d.highest) return;          // sent before: a machine sends each frame once, in order (netplay.c,
                                               // run-ahead too), so a repeat is a fault: ignored
    m.d.highest = Math.max(m.d.highest, frame);
    m.d.lastInputAt = this.room.lastInput = now;
    this.timeInput(e, frame, now);
    if (frame >= this.S.frameEnd && this.room.state === RUNNING) {   // #119: before frame 65535, which no machine gets past
      if (this.desync) return this.desyncCheck(now, true);
      console.log(`room ${this.room.code}: match ${this.room.matches ?? 0} at frame ${frame}, the frame limit: void`);
      this.h.tallyLater(['net-problem', 'frame limit']);
      return this.backToLobby(now, 'TIME LIMIT - MATCH VOID', 'frame limit');
    }
    if (!m.d.nonzero && this.module.playersNonzero(raw)) m.d.nonzero = true;
    const paced = this.room.roster.filter((x) => !x.gone && this.byOrder(x.order)?.d.pace);
    if (e.slot === 0) {                          // the host's delay byte (the game's module reads it), for each paced
      const d = this.module.delayOf(raw);        // member, from the frame before the one it deals
      if (d != null) this.hostDelay = d;
      for (const x of paced) {
        const p = this.byOrder(x.order).d.pace;
        if (!p.ds) p.db = Math.max(frame, p.n);
        if (frame < p.db + p.ds.length) continue;              // (a frame seen already)
        while (p.db + p.ds.length < frame) p.ds += String(p.hd);
        if (d != null) p.hd = d;
        p.ds += String(p.hd);
      }
    }
    this.sendInput(e.slot, frame, toHex(raw), e);
    this.advanceMarkers();
    for (const x of paced) this.release(x);
    for (const x of paced) {
      if (!x.gone && this.byOrder(x.order)?.d.pace?.over) {
        this.lose(x, now, 'stall', 'overflow'); // held reached HELD_MAX: dropped and out, as a stall
        if (this.closed) return;
      }
    }
  }

  onHash(m, msg, now) {
    const e = this.playing(m);
    if (!e) return;
    const frame = int(msg.frame, -1), h = int(msg.hash, 0) & 0xFFFF;
    // a frame the member has run (its input went first), within the kept history
    if (frame < 0 || frame > m.d.highest || frame < this.hashHigh - HISTORY) return;
    const hs = this.hashes.get(frame) ?? {};
    hs[e.slot] = h;
    this.hashes.set(frame, hs);
    if (frame > this.hashHigh) {
      this.hashHigh = frame;
      for (const f of this.hashes.keys()) if (f < frame - HISTORY) this.hashes.delete(f);
    }
    if (!this.desync && new Set(Object.values(hs)).size > 1) this.desync = { frame, at: now };
    if (this.desync) this.desyncCheck(now);
  }

  /** a desync: once every machine still playing has sent its hash of the frame (or after DESYNC_WAIT_MS, or
   * force: an END), the report (desyncReport: the day's tallies and a net_desyncs row), then the match is void */
  desyncCheck(now, force = false) {
    const { frame, at } = this.desync;
    const hs = this.hashes.get(frame) ?? {};
    const live = this.room.roster.filter((x) => !x.gone && this.byOrder(x.order)?.d.inMatch);
    if (!force && now - at < DESYNC_WAIT_MS && !live.every((x) => x.slot in hs)) return;
    try { this.desyncReport(frame, now); } catch (err) { console.error('desync report:', err?.stack ?? String(err)); }   // (never in the void's way)
    for (const x of live) send(this.byOrder(x.order).ws, { op: 'desync', frame });
    this.h.tallyLater(['net-problem', 'desync']);
    this.backToLobby(now, 'DESYNC - MATCH VOID', 'desync');
  }

  /** what names the machine and the frame: per slot its platform, User-Agent family, paced, run-ahead or
   * lockstep, and its hashes of the frame and of the last hashed frame before it; the odd slot (desyncOdd).
   * Tallied (net-desync: the odd platform, or "none", and the frame's bucket; net-desync-mix: the platforms,
   * sorted) and kept as a row of net_desyncs (the last DESYNC_ROWS): writes only on a desync */
  desyncReport(frame, now) {
    const r = this.room, hs = this.hashes.get(frame) ?? {};
    const prev = Math.max(-1, ...[...this.hashes.keys()].filter((f) => f < frame));
    const ph = prev >= 0 ? this.hashes.get(prev) ?? {} : {};
    const slots = r.roster.map((e) => {
      const d = this.byOrder(e.order)?.d;
      const platform = d?.platform ?? 'gone', mode = modeOf(d);
      return { slot: e.slot, platform, ua: d?.ua ?? '-', mode, gone: !!e.gone, hash: hs[e.slot] ?? null,
               prev: ph[e.slot] ?? null };
    });
    // the odd slot, named only with every machine still playing's hash in; else none, and how many are missing
    const missing = r.roster.filter((e) => !e.gone && this.byOrder(e.order)?.d.inMatch && !(e.slot in hs)).length;
    const odd = missing ? null : desyncOdd(hs), oddPlatform = slots.find((x) => x.slot === odd)?.platform ?? 'none';
    const mix = slots.map((x) => x.platform).sort().join(' ');
    const report = { code: r.code, match: r.matches ?? 0, frame, prevFrame: prev >= 0 ? prev : null, delay: this.hostDelay ?? r.delay,
                     lobbyDelay: r.delay, odd, missing, slots, replay: this.desyncReplay(frame) };
    console.log('desync', JSON.stringify(report));
    this.h.tallyLater(['net-desync', `${oddPlatform} ${frameBucket(frame)}`], ['net-desync-mix', mix]);
    this.h.desyncLater?.(report, now, DESYNC_ROWS);
  }

  /** a roster member about to be lost as a stall (why: 'stall', the plain rule; 'overflow', 'start', 'no end'):
   * the room, the match, the frame the others reached (their highest, and lowest), the lost slot, the delay,
   * and per slot its platform, User-Agent family, paced, run-ahead or lockstep, its highest frame, the ms since
   * its last message (any, or the IDLE the runtime answered) and since its last input (null: none in this
   * match), gone, ended, and for a paced one its held lines. Logged, and kept as a row of net_stalls (the last
   * STALL_ROWS): writes only on a stall, never per input. As relay.py stall_report */
  stallReport(lost, now, why) {
    const r = this.room;
    const slots = r.roster.map((e) => {
      const m = this.byOrder(e.order), d = m?.d;
      // (a member that has left: its mode from the platform its entry kept; a paced one was paced only while here)
      const mode = d ? modeOf(d) : RUNAHEAD.has(e.platform) ? 'run-ahead' : 'lockstep';
      const x = { slot: e.slot, platform: d?.platform ?? e.platform ?? 'gone', ua: d?.ua ?? '-', mode, highest: this.hi(e),
                  msg: m ? now - this.lastSeen(m) : null, input: d?.lastInputAt ? now - d.lastInputAt : null,
                  gone: !!e.gone, ended: !!e.ended };
      if (d?.pace) x.held = d.pace.over ? HELD_MAX : d.pace.h ? this.held(d.pace).length : 0;   // (over: emptied at HELD_MAX)
      if (e === lost) x.lost = true;
      x.timing = this.timingOf(e, now, true);
      return x;
    });
    const others = r.roster.filter((e) => e !== lost && !e.gone).map((e) => this.hi(e));
    // a 'start' stall comes before sendStart: the match about to start is the next number, at the lobby's delay
    const starting = r.state === STARTING;
    const report = { code: r.code, match: (r.matches ?? 0) + (starting ? 1 : 0), why, slot: lost.slot, platform: this.byOrder(lost.order)?.d.platform ?? lost.platform ?? 'other',
                     frame: others.length ? Math.max(...others) : this.hi(lost), low: others.length ? Math.min(...others) : this.hi(lost),
                     lostFrame: this.hi(lost), delay: starting ? r.delay : this.hostDelay ?? r.delay, lobbyDelay: r.delay, build: r.build ?? null,
                     ms: r.startedAt ? now - r.startedAt : null, slots };
    const d = this.byOrder(lost.order)?.d;
    if (d && !this.closed) {                   // it parts (part): its row waits for its BYE, until its
      this.partingReports.set(lost.order, report);   // socket closes (memory only: a reload loses the row)
      report.bye = lost.bye ?? null;
    } else {
      console.log('stall', JSON.stringify(report));
      this.h.stallLater?.(report, now, STALL_ROWS);
    }
  }

  /** a parting member's stall row, with what it said meanwhile */
  stallWrite(order, now) {
    const report = this.partingReports.get(order);
    if (!report) return;
    this.partingReports.delete(order);
    console.log('stall', JSON.stringify(report));
    this.h.stallLater?.(report, now, STALL_ROWS);
  }

  /** A match's record at its end (backToLobby; a room emptied during a match): one row of net_matches (the last
   * MATCH_ROWS), written once, never in the way of the game. The room, the match number, its start and length,
   * the highest frame reached, the mode, how it ended (result: finished, forfeit (finished, someone gave up), lost
   * (finished, someone lost: its link, a stall), results differ, desync, nobody left, timed out, frame limit),
   * the delay it started at and the one it ended at, and per roster member in seat order its platform,
   * User-Agent family, mode, name (the name it chose, shown in the lists already), seats, highest frame, how it
   * left (played, ended, forfeit, lost: why, with its socket's close code and reason), and what the END said
   * (the module's result: the stage, per seat wins and score, the winner's seat). No addresses. As relay.py's
   * "room ABCD: MATCH ..." line */
  matchReport(now, how, note = null) {
    const r = this.room;
    if (!r.roster.length) return;
    const seatsOf = (e) => r.table.map((t, i) => (t !== 0xFF && t >> 2 === e.slot ? i : -1)).filter((i) => i >= 0);
    const order = [...r.roster].sort((x, y) => (seatsOf(x)[0] ?? 9) - (seatsOf(y)[0] ?? 9) || x.slot - y.slot);
    const members = order.map((e) => {
      const d = this.byOrder(e.order)?.d;
      const x = { slot: e.slot, seats: seatsOf(e), platform: d?.platform ?? e.platform ?? 'other', ua: d?.ua ?? e.ua ?? '-',
                  mode: d ? modeOf(d) : RUNAHEAD.has(e.platform) ? 'run-ahead' : 'lockstep', name: d?.name ?? e.name ?? '',
                  highest: this.hi(e), out: e.forfeited ? 'forfeit' : e.gone ? `lost: ${e.why ?? '?'}` : e.ended ? 'ended' : 'played' };
      if (e.close) x.close = e.close;
      const bye = e.bye ?? d?.bye;             // (this match's only)
      if (bye?.match === (r.matches ?? 0)) x.bye = bye;
      x.timing = this.timingOf(e, now);
      return x;
    });
    const res = how === 'finished' ? this.endResult ?? null : null;
    const result = how !== 'finished' ? how : r.roster.some((e) => e.forfeited) ? 'forfeit' : r.roster.some((e) => e.gone) ? 'lost' : 'finished';
    let winner = null;
    if (res?.winner != null) {
      const t = r.table[res.winner], e = r.roster.find((x) => x.slot === t >> 2);
      const name = e && (this.byOrder(e.order)?.d.name ?? e.name);
      winner = name || `PLAYER ${res.winner + 1}`;
    }
    const report = { code: r.code, match: r.matches ?? 0, started: r.startedAt, seconds: Math.round((now - r.startedAt) / 1000),
                     frames: Math.max(-1, ...r.roster.map((e) => this.hi(e))) + 1, mode: r.mode, result, note,
                     delay: r.delay, settled: this.hostDelay ?? r.delay, build: r.build ?? null, players: r.total,
                     winner, end: res, members };
    this.matchWrite();                         // (one still waiting goes first)
    const byOrder = new Map(order.map((e, i) => [e.order, members[i]]));
    const timer = setTimeout(() => this.matchWrite(), MATCH_WAIT_MS);
    this.pendingMatch = { report, at: now, byOrder, timer };
  }

  /** the waiting match's record, to its row (MATCH_WAIT_MS after its end, or when the room closes) */
  matchWrite() {
    const p = this.pendingMatch;
    if (!p) return;
    this.pendingMatch = null;
    clearTimeout(p.timer);
    console.log('match', JSON.stringify(p.report));
    this.h.matchLater?.(p.report, p.at, MATCH_ROWS);
  }

  /** what replays the match up to the desync offline (BomberNet tools/desync_replay.py): the seed, the SETUP
   * (hex), the slots in the match, each frame's input as one hex string, the slots in order (a slot not passed
   * on for that frame: "-" for each hex digit), for frames 0 .. min(frame, REPLAY_FRAMES - 1), the gone events
   * [slot, first marker frame, why] and every machine's hash per hashed frame up to the desync's. As relay.py */
  desyncReplay(frame) {
    const r = this.room, rp = this.replay;
    if (!rp) return null;
    const w = 2 * r.bytes, slots = r.roster.map((e) => e.slot).sort((a, b) => a - b);
    const n = Math.min(frame + 1, REPLAY_FRAMES, rp.inputs.length);
    const inputs = rp.inputs.slice(0, n).map((row) => slots.map((s) => row[s] ?? '-'.repeat(w)).join(''));
    const hashes = {};
    for (const f of [...this.hashes.keys()].sort((a, b) => a - b)) if (f <= frame) hashes[f] = this.hashes.get(f);
    return { game: r.game, build: r.build ?? null, seed: rp.seed, setup: rp.setup, bytes: r.bytes, slots, frame, inputs,
             truncated: frame + 1 > n, gone: rp.gone, hashes };
  }

  onEnd(m, b, now) {
    if (this.desync) return this.desyncCheck(now, true);   // (a desync waits for the hashes: it ends the match)
    const r = this.room;
    if (r.state === ENDING && now >= r.endBy) return this.step(now);    // the wait is over: a late END does not count
    const e = this.playing(m);
    if (!e || e.ended || b.length < this.module.endLen) return;
    e.ended = true;
    e.end = toHex(b);
    e.highest = m.d.highest;
    if (r.state === RUNNING) { r.state = ENDING; r.endBy = now + this.S.end; }
  }

  /** the gone slots' markers, up to the highest frame any other roster member sent, 16 at a time */
  advanceMarkers() {
    const r = this.room;
    if (r.state !== RUNNING && r.state !== ENDING) return;
    const live = r.roster.filter((e) => !e.gone);
    if (!live.length) return;
    const upto = Math.max(...live.map((e) => this.hi(e)));
    const marker = 'ff'.repeat(r.bytes);
    // after a reload the markers already sent are not known: from DELAY_MAX below the slowest live member,
    // not from F, which could be far behind. A machine sends frame h only once it has run frame h - delay
    // (the delay is 1..8), so it holds every frame below that already; the few sent twice are harmless
    const resume = Math.min(...live.map((e) => this.hi(e))) - DELAY_MAX;
    for (const g of r.roster) {
      if (!g.gone) continue;
      let n = this.markers.get(g.order) ?? Math.max(g.F, resume);
      const last = Math.min(upto, n + AHEAD_MAX - 1);      // the rest with the next inputs
      for (; n <= last; n++) this.sendInput(g.slot, n, marker);
      this.markers.set(g.order, n);
    }
  }

  /** a roster member is lost (its socket closed, a forfeit, the others stalled waiting for it):
   * from F = its highest frame + 1 its slot carries the marker. why: the reason tallied (net-problem
   * "player lost: <why>", net-lost "<why> <platform>"), how when not given */
  lose(e, now, how, why = how, close = undefined) {
    if (how === 'stall') {                       // (before anything changes: the report says how things stood)
      try { this.stallReport(e, now, why); } catch (err) { console.error('stall report:', err?.stack ?? String(err)); }
    }
    e.gone = true;
    e.why = why;                                 // (the match's record)
    if (close) e.close = { code: close.code ?? null, reason: String(close.reason ?? '').slice(0, 40) };
    e.highest = this.hi(e);
    e.F = e.highest + 1;
    this.markers.set(e.order, e.F);
    this.replay?.gone.push([e.slot, e.F, why]);
    this.room.seenFloor = now;
    const m = this.byOrder(e.order);
    const platform = m?.d.platform ?? 'other';  // (before a stall's remove)
    if (m && how === 'forfeit') {
      m.d.inMatch = false;
      m.d.lastSeen = now;                        // back in the lobby: its silence counts from here
      send(m.ws, this.roomMsg(m));
      m.d.rows = Array(ROWS).fill(null);
      m.d.menu = [0, 0, 0];                     // (the machine forgets MENU at a match's start)
      m.d.keys = 0xFF;                           // a key held from the match is not a press
      m.d.nops = 4;                              // back in the lobby: the round trip sampled afresh
      m.d.sentAt = {};
    } else if (m && how === 'stall') {         // out of the room, closed in a moment (part)
      m.d.inMatch = false;
      this.part(m, now);
      if (this.closed) return;
    }
    if (how !== 'forfeit') this.h.tallyLater(['net-problem', `player lost: ${why}`], ['net-lost', `${why} ${platform}`]);
    this.advanceMarkers();
  }

  /** the stall rule, once per check on one snapshot: the lowest active member, strictly behind
   * the highest, is lost when every active member ahead of it has sent nothing for GONE_S */
  goneCheck(now) {
    const act = this.room.roster.filter((e) => !e.gone && !e.ended);
    if (act.length < 2) return;
    const hi = new Map(act.map((e) => [e, this.hi(e)]));
    const low = Math.min(...hi.values()), top = Math.max(...hi.values());
    if (low >= top) return;
    const ahead = act.filter((e) => hi.get(e) > low);
    if (ahead.every((e) => now - this.seen(e) >= this.S.gone)) {
      for (const e of act.filter((x) => hi.get(x) === low)) this.lose(e, now, 'stall');
    }
  }

  /** #118: a member that holds the match hostage is lost, as a stall ('slow', a row of net_stalls): for
   * RELAY_SLOW_S it was the sole lowest (the only one at the lowest highest frame) while every other member was
   * blocked by it, at its window's limit (its highest frame at least the delay - 1 past the low member's, 1 at
   * least: a machine sends its frame f + delay only once it has run frame f, so it cannot send more), and the low member moved under SLOW_PACE of the pace (a quarter of RELAY_SLOW_S / 60 ms). A
   * browser tab in the background sends a frame a second or so, never silent long enough for the stall rule. A
   * room slow as a whole (slow machines, emulators slower than real time: the others not at their limit) loses
   * nobody: the window starts again whenever another member is lowest, a tie, a member ahead that is not
   * blocked, or the pace was fine over it. Memory only (a reload starts it afresh). As relay.py's slow_check */
  slowCheck(now) {
    const act = this.room.roster.filter((e) => !e.gone && !e.ended);
    const his = act.map((e) => this.hi(e)), low = Math.min(...his), top = Math.max(...his);
    const lows = act.filter((e) => this.hi(e) === low);
    const limit = Math.max(1, (this.hostDelay ?? this.room.delay) - 1);   // (- 1: the others' answer to its last
    const blocked = act.every((x) => lows.includes(x) || this.hi(x) - low >= limit);   // input on its way)
    if (act.length < 2 || low >= top || lows.length !== 1 || !blocked) { this.slow = null; return; }
    const e = lows[0];
    if (this.slow?.order !== e.order) { this.slow = { order: e.order, since: now, low }; return; }
    if (now - this.slow.since < this.S.slow) return;
    if ((low - this.slow.low) * FRAME_MS < SLOW_PACE * (now - this.slow.since)) {
      this.slow = null;
      this.lose(e, now, 'stall', 'slow');
    } else this.slow = { order: e.order, since: now, low };
  }

  finish(now) {
    if (this.desync) return this.desyncCheck(now, true);   // (never scored while a desync waits)
    const r = this.room;
    if (!r.roster.some((e) => e.seated && !e.gone)) return this.backToLobby(now, 'NOBODY LEFT - MATCH VOID', 'nobody left');
    const ends = r.roster.filter((e) => !e.gone && e.end).map((e) => fromHex(e.end));
    const same = (x, y) => x.subarray(1, 5).every((v, i) => v === y[1 + i]);
    let note, how = 'finished';
    if (ends.length && ends.every((x) => same(x, ends[0]))) {
      this.endResult = this.module.result(this, ends[0]);   // (the match's record; before score() changes anything)
      note = this.module.score(this, ends[0]);
      if (this.module.watchesAway) {
        for (const e of r.roster) {
          const m = this.byOrder(e.order);
          if (e.seated && !e.gone && m && !m.d.nonzero) m.d.away = true;
        }
      }
    } else { note = 'RESULTS DIFFER - NO SCORE'; how = 'results differ'; }
    this.backToLobby(now, note, how);
  }

  backToLobby(now, note, how) {
    this.desync = null;
    const r = this.room;
    for (const e of r.roster) {
      const m = this.byOrder(e.order);
      if (m && m.d.inMatch) {
        m.d.inMatch = false;
        m.d.lastSeen = now;                      // back in the lobby: its silence counts from here
        send(m.ws, this.roomMsg(m));
        m.d.rows = Array(ROWS).fill(null);
        m.d.menu = [0, 0, 0];                     // (the machine forgets MENU at a match's start)
        m.d.keys = 0xFF;                         // a key held from the match is not a press
        m.d.nops = 4;                            // back in the lobby: the round trip sampled afresh
        m.d.sentAt = {};
      }
    }
    for (const m of this.list) Object.assign(m.d, { sittingOut: false, cursor: CUR_MODE, armed: false, pace: undefined });   // (the host's cursor: MODE)
    for (const m of this.list) m.d.lastKey = Math.max(m.d.lastKey ?? 0, now);   // (#121: the lobby's idle time starts afresh)
    this.slow = null;
    if (r.startedAt) {
      try { this.matchReport(now, how, note); } catch (err) { console.error('match report:', err?.stack ?? String(err)); }
      const seconds = Math.round((now - r.startedAt) / 1000);
      this.h.tallyLater(['net-seconds', r.game, seconds], ['net-seat-seconds', r.game, seconds * r.total], ['net-ends', how]);
    }
    if (r.permanent) {
      // a permanent room's host time starts afresh at a match's end, but not for a match the host gave up (it
      // keeps the time used, as if the match had been a pause, and pays as for a removal), nor for one in
      // which no other machine had a seat (the host alone, the others sitting out). As relay.py
      const host = this.host();
      const forfeit = !!host && r.roster.some((e) => e.forfeited && e.order === host.d.order);
      const others = r.roster.some((e) => e.seated && (!host || e.order !== host.d.order));
      if (forfeit) r.hostUsed = (r.hostUsed ?? 0) + this.S.permanentPenalty;
      else if (others) this.hostReset(now);
    }
    r.roster = [];
    r.startedAt = 0;
    r.state = LOBBY;
    r.note = note;
    this.idleReset(now);
    this.postMembers();
  }

  // ---- time ----
  /** the state machine's moves that depend on the time or on acknowledgements */
  step(now) {
    const r = this.room;
    if (r.state === COUNTDOWN) {
      if (r.cdDeadline == null) {
        const el = this.list.filter((m) => m.d.eligible);
        if (el.every((m) => m.d.flagsNumber != null && m.d.acked > m.d.flagsNumber) || now - r.cdBegin >= FLAGS_WAIT_MS) {
          r.cdDeadline = now + this.S.countdown;
        }
      } else if (now >= r.cdDeadline) this.endCountdown(now);
    }
    if (r.state === STARTING) {
      const pending = r.roster.filter((e) => !e.gone && !this.byOrder(e.order)?.d.setupSent);
      if (pending.length && now < r.startBy) return;
      for (const e of pending) this.lose(e, now, 'stall', 'start');   // its window stayed full: lost before frame 0
      if (this.closed) return;
      this.sendStart(now);
    }
    if ((r.state === RUNNING || r.state === ENDING) && this.desync) {
      // a desync waits for its hashes: nothing else ends the match meanwhile (an END's deadline, which would
      // lose the silent machines and score it, ends it as the desync now)
      this.desyncCheck(now, r.state === ENDING && now >= r.endBy);
      if (this.desync) return;
    }
    if (r.state === RUNNING || r.state === ENDING) {
      if (!r.roster.some((e) => e.seated && !e.gone)) this.backToLobby(now, 'NOBODY LEFT - MATCH VOID', 'nobody left');
      else if (r.state === ENDING && r.roster.every((e) => e.gone || e.ended)) this.finish(now);
      else if (r.state === ENDING && now >= r.endBy) {
        for (const e of r.roster.filter((x) => !x.gone && !x.ended)) this.lose(e, now, 'stall', 'no end');
        if (!this.closed) this.finish(now);
      } else if (r.state === RUNNING && now - this.lastInput() >= this.S.stall) {
        this.backToLobby(now, 'NO INPUT - MATCH VOID', 'timed out');
      }
    }
  }

  /** #121: in a permanent room's lobby a member with no key for RELAY_IDLE_S leaves (dropped, 'idle'), the
   * last minute with the idle warning on its row 5 (idleWarned): a machine parked in PLAY or CZSK, or a script
   * that only heartbeats, does not hold a place for good. Its time counts from its join, its last key, and the
   * end of the last match (backToLobby); the room's own idle close stays as it is */
  idleMembers(now) {
    const r = this.room;
    if (!r.permanent || r.state !== LOBBY) return;
    for (const m of [...this.list]) {
      if (m.d.inMatch || now - m.d.lastKey < this.S.idle) continue;
      this.drop(m, m.d.slot, 'idle');
      this.remove(m, now);
      this.h.tallyLater(['net-problem', 'idle in a permanent room']);
      if (this.closed) return;
    }
  }

  /** the member's idle warning (a permanent room's lobby: its eviction a minute away) */
  idleWarned(m, now) {
    const r = this.room;
    return !!r.permanent && r.state === LOBBY && !m.d.inMatch && now - m.d.lastKey >= this.S.idle - this.S.warn;
  }

  /** lobby members silent for RELAY_SILENT_S (no message, no IDLE) are removed; `except` just spoke */
  silence(now, except = null) {
    for (const m of [...this.list]) {
      if (m.ws !== except && !m.d.inMatch && now - this.lastSeen(m) >= this.S.silent) {
        this.drop(m, m.d.slot);
        this.remove(m, now);
        if (this.closed) return;
      }
    }
  }

  /** the first event of this instance (a new room, or a reload after an eviction): what memory lost */
  afterReload(now) {
    this.reloaded = true;
    // the idle time is written at most once a minute: the members' last keys (and joins) are newer
    for (const m of this.list) this.room.idleFrom = Math.max(this.room.idleFrom, m.d.lastKey);
    for (const m of this.list) this.reg.restore(m.d.reg);      // what the registry has: no write for a reload
    for (const ws of this.h.ctx.getWebSockets()) {             // removed machines still reading why
      let a = null;
      try { a = ws.deserializeAttachment(); } catch { /* */ }
      if (a?.kind === 'closed' && a.closeAt) this.closing.set(ws, a.closeAt);
    }
  }

  tick(now) {
    const r = this.room, S = this.S;
    if (r.blocks && Object.values(r.blocks).some((t) => t <= now)) {   // a block is kept no longer than it runs
      r.blocks = Object.fromEntries(Object.entries(r.blocks).filter(([, t]) => t > now));
    }
    this.silence(now);
    if (this.closed) return;
    this.idleMembers(now);
    if (this.closed) return;
    if (r.state === RUNNING || r.state === ENDING) {
      for (const e of r.roster) {
        if (!e.gone && now - this.seen(e) >= PACE_SILENT_MS && this.heldUpTo(e, this.hi(e))) this.release(e, true);
      }
      this.goneCheck(now);
      if (!this.closed && r.state === RUNNING) this.slowCheck(now);
    }
    if (this.closed) return;
    if (r.state === LOBBY) {
      if (now - r.idleFrom >= S.idle) return this.closeRoom();
      r.warned = now - r.idleFrom >= S.idle - S.warn;
    }
    if (r.permanent) {                         // the host time: what ran since the last event, then a pass (also
      this.hostCount(now);                     // right after a join: a host that removes each joiner at once still
      this.passHost(now);                      // meets them here)
    }
    this.refresh(now);
    if (r.permanent && !this.closed) {         // (the state may have moved: a countdown cancelled by itself,
      this.hostCount(now);                     // NOT ENOUGH PLAYERS, passes now; the lobby drawn again for it)
      const host = this.host();
      this.passHost(now);
      if (this.host() !== host) this.refresh(now);
    }
  }

  /** a permanent room's host time starts afresh: at the room's making, a host change, a match's end */
  hostReset(now) {
    Object.assign(this.room, { hostUsed: 0, accAt: now, passDue: null });
  }

  /** the host time used so far: it runs only while 2 or more machines are in the lobby */
  hostUsed(now) {
    const r = this.room;
    return (r.hostUsed ?? 0) + (r.counting ? now - (r.accAt ?? now) : 0);
  }

  /** at each event: whether the host time runs from now on: with 2 or more machines in, in the lobby or a
   * countdown (a cancelled start must not stop it), not in a match. The record changes only when that does
   * (a join or leave across 2 machines, a match), not at every key: no write of its own per event */
  hostCount(now) {
    const r = this.room, want = !!r.permanent && (r.state === LOBBY || r.state === COUNTDOWN) && this.list.length >= 2;
    if (want === !!r.counting) return;
    Object.assign(r, { hostUsed: this.hostUsed(now), accAt: now, counting: want });
  }

  /** When a permanent room's host passes the role on (passHost), if nothing else happens: null when it
   * cannot (not permanent, not the lobby, fewer than 2 machines) */
  passAt(now) {
    const r = this.room, S = this.S, host = this.host();
    if (!r.permanent || r.state !== LOBBY || this.list.length < 2 || !host || !r.counting) return null;
    let t = now + Math.max(0, S.permanentHost - this.hostUsed(now));
    if (r.passDue != null && host.d.armed) t = Math.max(t, r.passDue + S.permanentHold);
    return t;
  }

  /** A permanent room's host passes the role on to the next in join order (and goes last itself, still a
   * member) when its time, RELAY_PERMANENT_HOST_S, is used up: counted only while 2 or more machines are in,
   * in the lobby or a countdown (not while it is alone, nor in a match), from the room's making, its own becoming
   * host or the last match's end; each machine it removes costs RELAY_PERMANENT_REMOVE_PENALTY_S of it. Not
   * while a removal is armed, for RELAY_PERMANENT_HOLD_S at most from when the pass came due. As
   * relay.py's pass_host. */
  passHost(now) {
    const r = this.room, S = this.S, host = this.host();
    // (never in a countdown: at its cancel, which is an event, or its match resets the time)
    if (!r.permanent || r.state !== LOBBY || this.list.length < 2 || !host) return;
    if (this.hostUsed(now) < S.permanentHost) return;
    if (r.passDue == null) r.passDue = now;
    if (host.d.armed && now - r.passDue < S.permanentHold) return;
    this.disarmRemoval(host);
    host.d.cursor = CUR_MODE;
    const reorder = {};                        // (only members still here)
    for (const [o, k] of Object.entries(r.reorder ?? {})) if (this.list.some((x) => String(x.d.order) === o)) reorder[o] = k;
    reorder[host.d.order] = this.nextOrder(now);
    r.reorder = reorder;
    this.list = [...this.list.filter((x) => x !== host), host];
    this.hostReset(now);
    r.note = `${this.host().d.name || 'MACHINE 1'} IS HOST NOW`;   // (the new host's row is 1, as relay.py says it)
  }

  /** the state's next moves, then each member's rows, then what the windows allow (twice: a SETUP
   * that just went out lets the start follow at once) */
  refresh(now) {
    for (let pass = 0; pass < 2 && !this.closed; pass++) {
      this.step(now);
      if (this.closed) return;
      for (const m of this.list) {
        if (m.d.hello && !m.d.inMatch) {
          m.want = this.module.rows(this, m, now);
          const menu = this.module.menu(this, m);
          m.wantMenu = [...menu, menu[0] ? m.d.kack : 0];
          if (m.d.drawing === 1) m.d.drawing = 2;   // (the change is in want: flush may complete it)
        }
        this.flush(m, now);
      }
    }
  }
}
