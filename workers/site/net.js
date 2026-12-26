// MZPico NET relay as a Durable Object: one instance per room, WebSocket
// hibernation API, alarm for idle expiry. Protocol: BomberNet/docs/net-protocol.md
// (JSON frames: create/join/ready/input/hash/msg/leave; room/members/start/
// input/desync/msg/dropped/error). The reference implementation is the Python
// relay in the BomberNet repo; this is the production one behind /net.
//
// Connection URL carries the room, because a socket must reach its Durable
// Object at upgrade time:
//   /net?game=<id>&create=1        the Worker picks a free 4-letter code
//   /net?game=<id>&code=<ABCD>     join (or spectate a full/running room)
// The first message must be the matching {"op":"create"} / {"op":"join"}.
//   &bin=1                         input lines as binary messages, both ways
//                                  (the serial-bus machines, e.g. the Atari's
//                                  FujiNet): to the relay [frame lo, frame hi,
//                                  data...], from it [slot, frame lo, frame hi,
//                                  data...]; every other message stays JSON
//
//   &pf=<machine>                  which machine this is, when the client says
//                                  (the machine ids of the title's ports); else
//                                  the connection's own signs are read, see platformOf
//
// Lasting rooms (BomberNet/docs/rooms-design.md, docs/net-protocol.md "Lasting
// rooms"): a room stays classic, exactly as below, until its creator, alone in it,
// sends HELLO to address 127. From then on net-rooms.js runs it: the relay drives
// the lobby, starts the matches, deals the slots and marks lost members gone.
//
// Permanent rooms (RELAY_PERMANENT, default PLAY,CZSK; BomberNet only): a join to one that is empty
// makes it a lasting room here, with the joiner as host; emptied, it is deleted as any room, and the
// lists show it from the setting (state 'empty'). No create picks such a code, no alias takes it.
//
// The registry (net-registry.js, the net_rooms table in STATS): lasting rooms
// keep their row there. A join's code is routed in netUpgrade, for mzpico.com/net
// and the api.mzpico.com shim alike: a reserved code (with I or O) at once, LIST
// to the list room (`<game>:LIST`, net-list.js) and any other to error 7; else
// the room with that code (its object answers 404 when there is none); else the
// room a live alias names (one D1 read). A code that is neither counts as a
// failed join against the address, as does every claim of a chosen code (which
// answers whether a code is live), in the limiter object's memory: past
// RELAY_JOIN_FAILS in RELAY_JOIN_WINDOW_S, every join from it (good codes too,
// the owner's decision) gets error 7 "too many unknown codes" and every chosen
// code TAKEN, before any lookup, until the window has moved on. Creates and
// LIST stay allowed.
// A create's random code is neither a live room nor a live alias.
//
// Free-plan budget: incoming WebSocket messages count 20:1, outgoing are free;
// a 4-player room at 17 inputs/s per member is ~3.5 requests/s.
//
// Usage goes into metrics_daily as plain totals, at the events of a game and never
// per input; no room code, address or anything else that tells people apart:
//   net-rooms created|joined|started   each room once, how far it got
//   net-games, net-seconds, net-seat-seconds   per game id
//   net-seats 1..4, net-platform <machine>     per game started, per seat
//   net-ends, net-problem, net-spectators      how they ended, what went wrong
//   net-lost <why> <platform>                  per player lost: stall, overflow, start, no end, slow, and its
//                                              socket closing: closed <code> (1000 on purpose, 1006 the link
//                                              dropped without a Close, ...), link lost (a socket error)
// and a row per match in net_matches (net-rooms.js matchReport: the room code, the machines and the names the
// players chose, how it ended; no addresses), the last 2000

import { Lasting, lastingRoom, relaySettings, takeTallies, UP_BYE, fromHex, IDLE_LINE, PONG_LINE, RELAY_ADDR } from './net-rooms.js';
import { ListRoom, LIST_CODE } from './net-list.js';
import { aliasCode, claimAlias, clientNet, limitKey, netKey, ROOM_CODE } from './net-registry.js';
import { clean as cleanText, permanentBuild, permanentCodes } from './net-modules.js';
import { accountGraphql } from './net-shared.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_TTL_MS = 10 * 60 * 1000;   // idle rooms only; a room with no sockets is dropped at once
const ALARM_PUSH_MS = 60 * 1000;      // inputs push the idle alarm back at most once a minute: each setAlarm is a
                                      // storage write (a billed row on SQLite-backed objects; the free tier has
                                      // 100,000 a day), and inputs come about 17 a second per player
const HISTORY = 256;
const LIMIT_KEYS = 20000;              // addresses the limiter keeps at most
const LIMIT_WAIT_MS = 1000;           // a limiter slower than this blocks nothing
const E_BUILD = 6, E_ROOM = 7, E_NOROOM = 8, E_PARAM = 10;

export function roomCode() {
  const a = new Uint8Array(4);
  crypto.getRandomValues(a);
  return [...a].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

const PLATFORMS = new Set(['browser', 'mz-800', 'zx-spectrum-48k', 'element-zx-128k', 'zx-spectrum-next', 'amstrad-cpc', 'atari-xl', 'c64', 'amiga', 'atari-st', 'pc-dos',
  'picopad', 'bbc-master', 'apple2', 'msx']);

/** The machine behind a connection. Today only the kinds can be told apart without
 * the client saying: every machine on the shared C client sends the same User-Agent. */
export function platformOf(request, url) {
  const said = url.searchParams.get('pf');
  if (PLATFORMS.has(said)) return said;
  const ua = request.headers.get('User-Agent') ?? '';
  if (/^MZPico/.test(ua)) return 'mz-800';
  if (/^BomberNet/.test(ua)) return 'retro';
  // In a browser, the game compiled for the web asks for binary lines and the emulated MZ-800 does not.
  if (/^Mozilla/.test(ua)) return url.searchParams.get('bin') === '1' ? 'browser' : 'mz-800-emulator';
  return 'other';
}

/** An MZPico card that keeps up without its Z80: a User-Agent token netq/<n>, n 1..999 (one to three digits)
 * ("MZPico/v0.7.0 netq/1"). Its firmware stores what arrives as it arrives, so its input
 * lines are not paced (net-rooms.js PACED). Anything else, a bare "MZPico" included
 * (firmware up to v0.6.0, 10 lines), is paced. */
/** A User-Agent in short, for a desync's report: its first product's name and a netq/<n> token
 * ("MZPico netq/1", "MZPico", "BomberNet", "Mozilla"), "-" for none (relay.py ua_family) */
export function uaFamily(request) {
  const t = (request.headers.get('User-Agent') ?? '').split(/\s+/).filter(Boolean);
  if (!t.length) return '-';
  return [t[0].split('/')[0].slice(0, 16), ...t.filter((x) => /^netq\/[0-9]{1,3}$/.test(x)).slice(0, 1)].join(' ');
}

export function keepsUpOf(request) {
  const ua = request.headers.get('User-Agent') ?? '';
  return /^MZPico/.test(ua) && ua.split(/\s+/).some((t) => { const m = /^netq\/([0-9]{1,3})$/.exec(t); return !!m && Number(m[1]) >= 1; });
}

// The daily D1 budget (#117): the free plan's 100,000 rows written a day are the account's, production's and
// staging's databases and the site's own counters together. The relay's optional writes (its tallies, its
// desync, stall and match rows) stop for the rest of the UTC day once the account has written RELAY_D1_BUDGET
// rows (80,000), so that what the game needs (the registry: the room lists, the chosen codes) keeps going.
// The day's figure is Cloudflare's (GraphQL, d1AnalyticsAdaptiveGroups, a few minutes late), asked at most
// every D1_CHECK_MS per isolate, never waited for; without CF_ANALYTICS_TOKEN and ACCOUNT_ID nothing stops.
const D1_CHECK_MS = 10 * 60 * 1000;
const d1Usage = { day: null, rows: null, at: 0, pending: null, off: null };

async function d1RowsToday(env, day) {
  const a = await accountGraphql(env, `{ viewer { accounts(filter:{accountTag:"${env.ACCOUNT_ID}"}) {
    d1: d1AnalyticsAdaptiveGroups(limit:1, filter:{date:"${day}"}) { sum { rowsWritten } } } } }`);
  return a?.d1?.[0]?.sum?.rowsWritten ?? 0;
}

/** may an optional D1 write go now (see D1_CHECK_MS)? */
export function optionalWrite(env, now = Date.now(), ctx = null) {
  const day = new Date(now).toISOString().slice(0, 10), budget = Number(env?.RELAY_D1_BUDGET) || 80000;
  if (env?.RELAY_TEST_EVICT === '1' && env.RELAY_TEST_D1_ROWS) return Number(env.RELAY_TEST_D1_ROWS) < budget;   // (tests)
  if (env?.CF_ANALYTICS_TOKEN && env.ACCOUNT_ID && !d1Usage.pending && now - d1Usage.at >= D1_CHECK_MS) {
    d1Usage.at = now;
    d1Usage.pending = d1RowsToday(env, day).then((rows) => { d1Usage.day = day; d1Usage.rows = rows; })
      .catch((err) => console.error('net d1 budget:', String(err))).finally(() => { d1Usage.pending = null; });
    // (in a Durable Object the promise runs on with the object; in the front Worker it needs waitUntil, and
    // without one it may be cut short: then the figure is asked again next time, and nothing stops meanwhile)
    ctx?.waitUntil?.(d1Usage.pending);
  }
  const over = d1Usage.day === day && d1Usage.rows >= budget;
  if (over && d1Usage.off !== day) { d1Usage.off = day; console.log(`net d1 budget: ${d1Usage.rows} rows written today, optional writes off`); }
  return !over;
}

const COUNT = `INSERT INTO metrics_daily (day, metric, key, value) VALUES (?, ?, ?, ?)
  ON CONFLICT (day, metric, key) DO UPDATE SET value = value + excluded.value`;

const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* closing */ } };

export class NetRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = undefined;              // loaded from storage on first use
    this.inputs = new Map();            // frame -> { slot: hex }   (memory only)
    this.hashes = new Map();            // frame -> { slot: hash }
    this.lasting = null;                // a lasting room's state machine (net-rooms.js)
    this.viewers = null;                // the list room (net-list.js), in the object `<game>:LIST`
    this.S = relaySettings(env);
    this.budgets = new WeakMap();       // ws -> its message budget (memory only: an eviction refills it)
    this.helloTimers = new Map();       // ws -> the timer of its create / join / HELLO deadline
    // A lasting room's heartbeat (IDLE) is answered by the runtime: a quiet lobby never wakes the object.
    // Not in the list room, where a viewer after GO gets nothing (load() clears it, should the name be unknown).
    let name = null;
    try { name = ctx.id?.name ?? null; } catch { /* */ }
    if (!(typeof name === 'string' && name.endsWith(`:${LIST_CODE}`))) {
      try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(IDLE_LINE, PONG_LINE)); } catch { /* */ }
    }
  }

  async load() {
    if (this.room === undefined) this.room = (await this.ctx.storage.get('room')) ?? null;
    if (this.room?.kind === 'lasting' && !this.lasting) this.lasting = await new Lasting(this).init();
    if (this.room?.kind === 'list' && !this.viewers) this.listRoom();
    return this.room;
  }

  listRoom() {
    try { this.ctx.setWebSocketAutoResponse(); } catch { /* */ }
    this.viewers = new ListRoom(this);
  }

  /** The limiter (the object named 'limits', one for all): each address's attempts that count towards
   * the failed-join limit (joins to unknown codes, and claims of a chosen code), in a sliding window,
   * in memory, under keyed hashes of the addresses (netKey: an HMAC with the secret STATS_SALT), never the
   * addresses. A join's address comes as `net` (from netUpgrade, which runs in the front Worker: the
   * shim's env may differ), and is hashed here; a claim's comes hashed already (`key`, from its room,
   * the same env). A block (the limit reached) is also written to storage, one row, so that an eviction
   * or a deploy does not lift it; the counts below the limit are lost then (a soft limit). Nothing is
   * kept past the window: expired counts and blocks are swept at every op and by an alarm at the
   * oldest one's end (one row a window at most). Without STATS_SALT nothing is counted or blocked.
   * Each op checks and counts in one turn:
   *   'begin'   a join: past the limit (blocked), else counted at once, provisionally ({t});
   *   'ok'      the join found a room: its provisional count ({t}) is taken back;
   *   'attempt' a claim: past the limit, else counted.
   * So parallel joins or claims cannot all pass a check before any of them is counted. */
  async limit(request) {
    const body = await request.json(), { op, t: stamp } = body;
    const key = body.key ?? await netKey(body.net, this.env);
    if (!key) return Response.json({ blocked: false, t: null });   // (no secret: no hash kept, no block)
    const S = relaySettings(this.env);
    await this.loadLimits();
    const now = Date.now();
    this.sweepLimits(now);
    if (op === 'uncreate') {                   // a create the relay itself refused (no free code): not counted
      const c = this.creates.get(key);
      if (c?.length) c.pop();
      return Response.json({ blocked: false, t: null });
    }
    if (op === 'create') {                     // #117: creates per address, RELAY_CREATES in RELAY_CREATE_WINDOW_S
      const c = (this.creates.get(key) ?? []).filter((x) => x > now - S.createWindow);   // (memory only: a soft limit)
      const over = c.length >= S.creates;
      if (!over) c.push(now);
      this.creates.delete(key);
      if (c.length) this.creates.set(key, c);
      for (const k of this.creates.keys()) { if (this.creates.size <= LIMIT_KEYS) break; this.creates.delete(k); }
      return Response.json({ blocked: over, t: null });
    }
    let t = (this.limits.get(key) ?? []).filter((x) => x > now - S.joinWindow);
    if (op === 'ok') {
      const i = t.indexOf(stamp);
      if (i >= 0) t.splice(i, 1);
    }
    const blocked = t.length >= S.joinFails || (this.blocks.get(key) ?? 0) > now;
    let mine = null;
    if ((op === 'begin' || op === 'attempt') && !blocked) {
      mine = now;
      while (t.includes(mine)) mine += 0.001;  // (each provisional count its own stamp)
      t.push(mine);
      if (t.length >= S.joinFails) {           // the limit reached: the block survives an eviction
        const until = Math.min(...t.slice(-S.joinFails)) + S.joinWindow;
        this.blocks.set(key, until);
        this.ctx.storage.put(`b:${key}`, until).catch((err) => console.error('net limit: put', String(err)));
      }
    }
    if (op === 'ok' && t.length < S.joinFails && this.blocks.has(key)) {   // (a refund under the limit)
      this.blocks.delete(key);
      this.ctx.storage.delete(`b:${key}`).catch(() => {});
    }
    this.limits.delete(key);                   // (re-inserted last: the map runs oldest first)
    if (t.length) this.limits.set(key, t.slice(-S.joinFails));
    for (const k of this.limits.keys()) {      // a hard cap: the oldest go first
      if (this.limits.size <= LIMIT_KEYS) break;
      this.limits.delete(k);
    }
    this.armLimits(now);
    return Response.json({ blocked, t: mine });
  }

  async loadLimits() {
    if (this.limits) return;                   // after a load: the blocks still running
    this.limits = new Map();
    this.blocks = new Map();
    this.creates = new Map();                  // address key -> its creates in the window
    if (!(await this.ctx.storage.get('limiter'))) await this.ctx.storage.put('limiter', 1);   // (the alarm knows it by this)
    const now = Date.now(), gone = [];
    for (const [k, until] of await this.ctx.storage.list({ prefix: 'b:' })) {
      if (until > now) this.blocks.set(k.slice(2), until); else gone.push(k);
    }
    if (gone.length) await this.ctx.storage.delete(gone.slice(0, 128));
  }

  /** the limiter forgets what is past the window: counts in memory, blocks in memory and storage */
  sweepLimits(now) {
    const S = relaySettings(this.env);
    for (const [k, t] of this.limits) if (!t.some((x) => x > now - S.joinWindow)) this.limits.delete(k);
    for (const [k, t] of this.creates) if (!t.some((x) => x > now - S.createWindow)) this.creates.delete(k);
    for (const [k, until] of this.blocks) {
      if (until > now) continue;
      this.blocks.delete(k);
      this.ctx.storage.delete(`b:${k}`).catch(() => {});
    }
  }

  /** the limiter's alarm at the end of the oldest count or block: set only when none is set or this is
   * earlier (each setAlarm is a row) */
  armLimits(now) {
    const S = relaySettings(this.env);
    let at = Infinity;
    for (const t of this.limits.values()) for (const x of t) at = Math.min(at, x + S.joinWindow);
    for (const until of this.blocks.values()) at = Math.min(at, until);
    if (at === Infinity) return;
    at = Math.max(at, now + 1000);
    if (this.limitAlarm == null || at < this.limitAlarm) {
      this.limitAlarm = at;
      this.ctx.storage.setAlarm(at).catch((err) => { console.error('net limit: setAlarm', String(err)); this.limitAlarm = null; });
    }
  }

  /** A room lives while it has sockets: one left behind by a deploy (which drops the sockets without
   * reliably running the close handlers) is deleted when it is asked about */
  async alive() {
    if (!this.room || this.room.kind === 'list') return false;
    if (!this.sockets().length) {
      await this.destroy();
      return false;
    }
    // a lasting room removes its silent lobby members first (a dead link stays among the sockets for
    // minutes, and a quiet lobby wakes only for its idle warning): one all silent is deleted, and its
    // code and alias are free, as relay.py's are after RELAY_SILENT_S
    if (this.lasting) this.lasting.event(Date.now(), () => {});
    return !!this.room;
  }

  /** a count that need not hold anything up: a lasting room's waits in its record (net-rooms.js addTally) */
  tallyLater(...rows) {
    if (this.lasting && !this.lasting.closed && this.room?.kind === 'lasting') this.lasting.addTally(rows);
    else this.tally(...rows).catch(() => {});
  }

  /** a desync's report (net-rooms.js desyncReport) as a row of net_desyncs, the last `keep` kept */
  desyncLater(report, now, keep) {
    if (!this.env.STATS || !optionalWrite(this.env, now)) return;
    const db = this.env.STATS;
    try {                                       // (a throw here, prepare or bind, must not keep the match from its void)
      db.batch([
        db.prepare('INSERT INTO net_desyncs (at, game, code, match, frame, delay, odd, slots) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(now, this.room?.game ?? 0, report.code, report.match, report.frame, report.delay, report.odd, JSON.stringify(report)),
        db.prepare('DELETE FROM net_desyncs WHERE id <= (SELECT id FROM net_desyncs ORDER BY id DESC LIMIT 1 OFFSET ?)').bind(keep),
      ]).catch((err) => console.error('net desync row:', String(err)));
    } catch (err) { console.error('net desync row:', String(err)); }
  }

  /** a stall's report (net-rooms.js stallReport) as a row of net_stalls, the last `keep` kept */
  stallLater(report, now, keep) {
    if (!this.env.STATS || !optionalWrite(this.env, now)) return;
    const db = this.env.STATS;
    try {                                       // (a throw here must not keep the member from being lost)
      db.batch([
        db.prepare('INSERT INTO net_stalls (at, game, code, match, frame, delay, variant, slot, platform, slots) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(now, this.room?.game ?? 0, report.code, report.match, report.frame, report.delay, report.why, report.slot, report.platform,
                JSON.stringify(report)),
        db.prepare('DELETE FROM net_stalls WHERE id <= (SELECT id FROM net_stalls ORDER BY id DESC LIMIT 1 OFFSET ?)').bind(keep),
      ]).catch((err) => console.error('net stall row:', String(err)));
    } catch (err) { console.error('net stall row:', String(err)); }
  }

  /** a match's record (net-rooms.js matchReport) as a row of net_matches, the last `keep` kept */
  matchLater(report, now, keep) {
    if (!this.env.STATS || !optionalWrite(this.env, now)) return;
    const db = this.env.STATS;
    try {                                       // (a throw here must not keep the room from its lobby)
      db.batch([
        db.prepare(`INSERT INTO net_matches (at, game, code, match, started, seconds, frames, mode, result, delay, settled, players,
                      machines, names, winner, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(now, this.room?.game ?? 0, report.code, report.match, report.started, report.seconds, report.frames, report.mode,
                report.result, report.delay, report.settled, report.players, report.members.map((x) => x.platform).join(' '),
                report.members.map((x) => x.name).join(','), report.winner, JSON.stringify(report)),
        db.prepare('DELETE FROM net_matches WHERE id <= (SELECT id FROM net_matches ORDER BY id DESC LIMIT 1 OFFSET ?)').bind(keep),
      ]).catch((err) => console.error('net match row:', String(err)));
    } catch (err) { console.error('net match row:', String(err)); }
  }

  async save() {
    await this.ctx.storage.put('room', this.room);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    this.alarmPushed = Date.now();
  }

  sockets() { return this.ctx.getWebSockets(); }

  /** Add to the statistics: [metric, key, n, day (default today, UTC)]. A count is never worth breaking a game for. */
  async tally(...rows) {
    if (!this.env.STATS || !rows.length || !optionalWrite(this.env)) return;
    const today = new Date().toISOString().slice(0, 10);
    try {
      await this.env.STATS.batch(rows.map(([metric, key, n = 1, day = today]) => this.env.STATS.prepare(COUNT).bind(day, metric, String(key), n)));
    } catch (err) { console.error('net stats:', String(err)); }
  }

  /** The running game is over: count how long it lasted and how it ended. */
  async endGame(how) {
    const seconds = Math.round((Date.now() - (this.room.startedAt ?? Date.now())) / 1000);
    const game = this.room.game, seats = this.room.seats ?? 0;
    this.room.running = false;
    await this.save();
    await this.tally(['net-seconds', game, seconds], ['net-seat-seconds', game, seconds * seats], ['net-ends', how]);
  }

  members() {
    const out = new Map();
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.slot >= 0) out.set(a.slot, { ws, ...a });
    }
    return out;
  }

  broadcast(obj, exclude) {
    const data = JSON.stringify(obj);
    let blob = null;                       // the input line for bin=1 sockets
    if (obj.op === 'input') {
      const hex = obj.data.match(/../g) ?? [];
      blob = new Uint8Array([obj.slot, obj.frame & 0xFF, (obj.frame >> 8) & 0xFF, ...hex.map((h) => parseInt(h, 16))]);
    }
    for (const ws of this.sockets()) {
      if (ws === exclude) continue;
      const a = ws.deserializeAttachment();
      if (!a || a.slot === -2) continue;   // not yet created/joined
      try { ws.send(blob && a.bin ? blob : data); } catch { /* closing */ }
    }
  }

  readyMask() {
    let m = 0;
    for (const [slot, a] of this.members()) if (a.ready) m |= 1 << slot;
    return m;
  }

  isLimiter() {
    try { return this.ctx.id?.name === 'limits'; } catch { return false; }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/limit') return this.limit(request);
    await this.load();
    if (url.pathname === '/exists') return new Response((await this.alive()) ? '1' : '0');
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const game = Number(url.searchParams.get('game') ?? 0);
    const create = url.searchParams.get('create') === '1';
    const code = (url.searchParams.get('code') ?? '').toUpperCase();
    const bin = url.searchParams.get('bin') === '1';
    const list = !create && code === LIST_CODE;
    const perm = !create && permanentCodes(this.env, game).includes(code);   // a permanent room: made by its first join
    // a creator's chosen code obeys the failed-join limit: the hash of its address, for the limiter;
    // a joiner's is kept too, for a lasting room's host removing it (and the block on its rejoining):
    // keyed hashes (netKey), never the address; null without the secret. Members connected before
    // this was deployed have none: removing one blocks nothing (acceptable, and gone after a deploy)
    const addr = list ? null : await limitKey(request, this.env);
    const lim = create ? addr : null;
    // no room here: netUpgrade tries the code as an alias, then refuses it (and counts the failure)
    // a permanent room left with no sockets (a deploy drops them without the close handlers) is deleted
    // first, else its stale record (an old build, a match) would greet the next joiner
    if (perm) await this.alive();
    if (!create && !list && !perm && !(await this.alive())) return new Response('room unknown', { status: 404 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    // slot -2 = handshake pending (create or join must come first)
    server.serializeAttachment({ slot: -2, ready: false, create, game, code, bin, list, perm, lim, addr, platform: platformOf(request, url), netq: keepsUpOf(request), ua: uaFamily(request) });
    this.armHello(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** #117: a socket's message budget, a bucket of RELAY_MSG_BURST refilled at RELAY_MSG_RATE a second; past it the
   * socket is closed with 1008 (a lasting room's member leaves as one whose socket closed so) */
  withinBudget(ws, a, now) {
    let b = this.budgets.get(ws);
    if (!b) this.budgets.set(ws, b = { tokens: this.S.msgBurst, at: now });
    b.tokens = Math.min(this.S.msgBurst, b.tokens + ((now - b.at) / 1000) * this.S.msgRate);
    b.at = now;
    if (b.tokens >= 1) { b.tokens -= 1; return true; }
    if (b.over) return false;
    b.over = true;
    return 'over';
  }

  /** the first message past the budget: the socket goes (after load(): a lasting room's member leaves its room) */
  async overBudget(ws, a, now) {
    await this.load();
    console.log(`net: a socket past its message budget (${a?.platform ?? '?'}, ${this.room?.code ?? a?.code ?? '-'}), closed`);
    this.tallyLater(['net-problem', 'too many messages']);
    if (this.lasting && a?.kind === 'L') this.lasting.kick(ws, now, 1008, 'too many messages');
    else { try { ws.close(1008, 'too many messages'); } catch { /* */ } }
  }

  /** #117/#121: a socket that has not sent its create or join, or a lasting room's member its HELLO, RELAY_HELLO_S
   * after it connected is closed with 1008. A timer (the object stays awake those seconds; no storage) */
  armHello(ws) {
    this.helloTimers.set(ws, setTimeout(() => this.helloDue(ws), this.S.hello));
  }

  helloDue(ws) {
    this.helloTimers.delete(ws);
    let a = null;
    try { a = ws.deserializeAttachment(); } catch { return; }   // (closed meanwhile)
    if (!a || a.kind === 'closed') return;
    if (a.slot === -2) {
      this.tallyLater(['net-problem', 'no join in time']);
      try { ws.close(1008, 'no join'); } catch { /* */ }
    } else if (a.kind === 'L' && !a.hello && this.lasting) {
      this.tallyLater(['net-problem', 'no hello in time']);
      this.lasting.kick(ws, Date.now(), 1008, 'no hello');
    }
  }

  /** the deadline is met (a classic member, a spectator, a viewer, a member that said HELLO): its timer goes */
  helloMet(ws, a) {
    const t = this.helloTimers.get(ws);
    if (t === undefined) return;
    if (a && (a.kind === 'V' || (a.kind === 'L' && a.hello) || (!a.kind && a.slot >= -1))) {
      clearTimeout(t);
      this.helloTimers.delete(ws);
    }
  }

  async webSocketMessage(ws, raw) {
    let msg;
    const a = ws.deserializeAttachment();
    const budget = this.withinBudget(ws, a, Date.now());
    if (budget !== true) return budget === 'over' ? this.overBudget(ws, a, Date.now()) : undefined;
    this.helloMet(ws, a);
    if (typeof raw !== 'string' && a && a.bin) {   // a binary input line: [frame lo, frame hi, data...]
      const b = new Uint8Array(raw);
      if (b.length < 2) return send(ws, { op: 'error', code: E_PARAM, text: 'bad input' });
      msg = { op: 'input', frame: b[0] | (b[1] << 8), data: [...b.subarray(2)].map((x) => x.toString(16).padStart(2, '0')).join('') };
    } else {
      try { msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return send(ws, { op: 'error', code: E_PARAM, text: 'bad json' }); }
    }
    if (msg.op === 'test-evict' && this.env.RELAY_TEST_EVICT === '1') {
      // Tests only (wrangler dev --var RELAY_TEST_EVICT:1): forget everything in memory, as an eviction
      // does; the next event reloads the room from storage and the members from their attachments.
      this.room = undefined; this.lasting = null; this.viewers = null; this.inputs.clear(); this.hashes.clear();
      let name = null;
      try { name = this.ctx.id?.name ?? null; } catch { /* */ }
      return send(ws, { op: 'test-evicted', name });
    }
    if (msg.op === 'test-alarms' && this.env.RELAY_TEST_EVICT === '1') {   // tests: the alarms this instance set
      return send(ws, { op: 'test-alarms', n: this.lasting?.alarmWrites ?? 0 });
    }
    if (msg.op === 'test-orphan' && this.env.RELAY_TEST_EVICT === '1') {
      // Tests only: as a deploy, the sockets that close from now on run no close handler, and memory is
      // forgotten; the stored record stays as it is
      this.room = undefined; this.lasting = null; this.viewers = null; this.inputs.clear(); this.hashes.clear();
      this.orphan = true;
      return send(ws, { op: 'test-orphaned' });
    }
    await this.load();
    const op = msg.op;

    if (a?.list || a?.kind === 'V') {        // the list room
      if (a.kind === 'V') return this.viewers?.onMessage(ws, msg, Date.now());
      if (a.slot !== -2) return;
      if (op !== 'join') return send(ws, { op: 'error', code: E_NOROOM, text: 'send join first' });
      if (!this.viewers) {                   // its first viewer: what this object is, written once
        this.room = { kind: 'list', game: a.game };
        await this.ctx.storage.put('room', this.room);
        this.listRoom();
      }
      return this.viewers.join(ws, a, Number(msg.build ?? 0), Date.now());
    }

    if (a?.perm && a.slot === -2 && op === 'join' && Number(msg.build ?? 0) !== permanentBuild(this.env)) {
      send(ws, { op: 'error', code: E_BUILD, text: 'build mismatch' });   // the current version only, empty or not
      return this.tally(['net-problem', 'version mismatch']);
    }
    if (a?.perm && a.slot === -2 && op === 'join' && !this.room) {
      // an empty permanent room: this join makes it a lasting room, as a create and its HELLO would (the
      // joiner's HELLO gives the mode), and the join goes on as to any lasting room: the joiner is its host
      if (this.destroying) await this.destroying;   // (the last one's storage is cleared first)
      if (!this.room) {
        const now = Date.now();
        this.room = lastingRoom({ game: a.game, code: a.code, build: Number(msg.build ?? 0), slots: 4, bytes: 4, settings: '',
          running: false, seed: 0 }, 0, null, null, now);
        Object.assign(this.room, { permanent: true, fresh: true });
        this.lasting = new Lasting(this);       // (set before the await: a second join meanwhile joins it)
        if (this.lastRegChain) this.lasting.reg.chain = this.lastRegChain;   // (after the last one's row is deleted)
        this.lasting.savedRoom = '';            // written with the join
        await this.lasting.init();
        this.tallyLater(['net-rooms', 'created']);
      }
    }

    if (a?.kind === 'closed') {              // out of the room (removed, lost): only a parting member's diagnostics
      if (a.parting && this.lasting && op === 'msg' && Number(msg.to) === RELAY_ADDR && String(msg.data ?? '').length <= 64) {
        const b = fromHex(String(msg.data ?? ''));
        if (b?.length && b[0] === UP_BYE) this.lasting.partUp(a, b, Date.now());
      }
      return;
    }

    if (this.lasting) {                      // a lasting room: its members, and joins to it
      if (a?.kind === 'L') return this.lasting.onMessage(ws, msg, Date.now());
      if (a?.slot === -2 && op === 'join' && !a.create) {
        if (Number(msg.build ?? 0) !== this.room.build) {
          send(ws, { op: 'error', code: E_BUILD, text: 'build mismatch' });
          return this.tally(['net-problem', 'version mismatch']);
        }
        if (this.lasting.blocked(a.addr, Date.now())) {   // removed by the host lately: error 7, as a full room
          return send(ws, { op: 'error', code: E_ROOM, text: 'removed by the host' });
        }
        const firstGuest = !this.room.joined;
        // full is decided inside the room's event, after the silent members are removed
        const got = this.lasting.join(ws, a, Date.now(), () => { this.room.joined = true; });
        if (got === 'gone') {                    // every member was silent: the room is deleted
          send(ws, { op: 'error', code: E_ROOM, text: 'room unknown' });
          try { ws.close(1000, 'room unknown'); } catch { /* */ }
          return this.tally(['net-problem', 'unknown room code']);
        }
        if (got === 'full') return send(ws, { op: 'error', code: E_ROOM, text: 'room full' });
        if (firstGuest) this.tallyLater(['net-rooms', 'joined']);
        return;
      }
    }

    if (a.slot === -2) {
      if (op === 'create' && a.create) {
        if (this.room) return send(ws, { op: 'error', code: E_PARAM, text: 'room exists' });
        const slots = Number(msg.slots ?? 4), bytes = Number(msg.bytes ?? 1);
        if (!(slots >= 1 && slots <= 4 && bytes >= 1 && bytes <= 4)) return send(ws, { op: 'error', code: E_PARAM, text: 'slots 1..4, bytes 1..4' });
        this.room = { game: a.game, code: a.code, build: Number(msg.build ?? 0), slots, bytes, settings: String(msg.settings ?? ''), running: false, seed: 0 };
        await this.save();
        ws.serializeAttachment({ ...a, slot: 0, ready: false, creator: true });   // only it may make the room lasting
        send(ws, { op: 'room', code: a.code, slot: 0, slots, bytes, settings: this.room.settings });
        this.broadcast({ op: 'members', count: 1, ready: 0 });
        await this.tally(['net-rooms', 'created']);
        return;
      }
      if (op === 'join' && !a.create) {
        if (!this.room) return send(ws, { op: 'error', code: E_ROOM, text: 'room unknown' });
        if (Number(msg.build ?? 0) !== this.room.build) {
          send(ws, { op: 'error', code: E_BUILD, text: 'build mismatch' });
          return this.tally(['net-problem', 'version mismatch']);
        }
        const members = this.members();
        if (members.size >= this.room.slots || this.room.running) {
          ws.serializeAttachment({ ...a, slot: -1, ready: false });   // spectator
          send(ws, { op: 'room', code: a.code, slot: -1, slots: this.room.slots, bytes: this.room.bytes, settings: this.room.settings, spectator: true });
          return this.tally(['net-spectators', this.room.game]);
        }
        let slot = 0;
        while (members.has(slot)) slot++;
        ws.serializeAttachment({ ...a, slot, ready: false });
        const firstGuest = !this.room.joined;
        this.room.joined = true;
        await this.save();
        send(ws, { op: 'room', code: a.code, slot, slots: this.room.slots, bytes: this.room.bytes, settings: this.room.settings });
        this.broadcast({ op: 'members', count: this.members().size, ready: this.readyMask() });
        if (firstGuest) await this.tally(['net-rooms', 'joined']);
        return;
      }
      return send(ws, { op: 'error', code: E_NOROOM, text: a.create ? 'send create first' : 'send join first' });
    }

    if (!this.room) return send(ws, { op: 'error', code: E_NOROOM, text: 'not in a room' });

    switch (op) {
      case 'ready': {
        if (a.slot < 0) return send(ws, { op: 'error', code: E_PARAM, text: 'spectator' });
        ws.serializeAttachment({ ...a, ready: !!(msg.ready ?? 1) });
        await this.save();
        const members = this.members();
        this.broadcast({ op: 'members', count: members.size, ready: this.readyMask() });
        // every member present is ready: the game decides when the room is full
        // (BomberNet's host readies last, once every seat is taken)
        if (!this.room.running && [...members.values()].every((m) => m.ready)) {
          this.room.running = true;
          this.room.seed = 1 + Math.floor(Math.random() * 0xFFFE);
          const firstGame = !this.room.started;
          Object.assign(this.room, { started: true, startedAt: Date.now(), seats: members.size, desynced: false });
          this.inputs.clear(); this.hashes.clear();
          await this.save();
          // mask: the slots taking part (a frame is complete when they all sent input)
          let mask = 0; for (const slot of members.keys()) mask |= 1 << slot;
          this.broadcast({ op: 'start', seed: this.room.seed, frame: 0, mask });
          await this.tally(
            ['net-games', this.room.game], ['net-seats', members.size],
            ...[...members.values()].map((m) => ['net-platform', m.platform ?? 'other']),
            ...(firstGame ? [['net-rooms', 'started']] : []),
          );
        }
        return;
      }
      case 'input': {
        if (a.slot < 0 || !this.room.running) return send(ws, { op: 'error', code: E_NOROOM, text: 'not running' });
        const frame = Number(msg.frame ?? -1), data = String(msg.data ?? '');
        if (frame < 0 || data.length !== 2 * this.room.bytes) return send(ws, { op: 'error', code: E_PARAM, text: 'bad input' });
        const f = this.inputs.get(frame) ?? {};
        f[a.slot] = data; this.inputs.set(frame, f);
        this.trim(this.inputs, frame);
        this.broadcast({ op: 'input', frame, slot: a.slot, data }, ws);
        if (Date.now() - (this.alarmPushed ?? 0) > ALARM_PUSH_MS) {   // a match never runs into the alarm:
          this.alarmPushed = Date.now();                               // it stays at least 9 minutes ahead
          await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
        }
        return;
      }
      case 'hash': {
        if (a.slot < 0) return;
        const frame = Number(msg.frame ?? -1), h = Number(msg.hash ?? 0) & 0xFFFF;
        const hs = this.hashes.get(frame) ?? {};
        hs[a.slot] = h; this.hashes.set(frame, hs);
        this.trim(this.hashes, frame);
        if (new Set(Object.values(hs)).size > 1) {
          this.broadcast({ op: 'desync', frame });
          // It can repeat on every frame after: one game counts once.
          if (!this.room.desynced) { this.room.desynced = true; await this.save(); await this.tally(['net-problem', 'desync']); }
        }
        return;
      }
      case 'msg': {
        const to = Number(msg.to ?? -1), data = String(msg.data ?? '');
        if (data.length > 64) return send(ws, { op: 'error', code: E_PARAM, text: 'msg too long' });
        if (to === RELAY_ADDR) return this.toLasting(ws, a, data);   // to the relay: HELLO makes the room lasting
        const out = { op: 'msg', from: a.slot, data };
        if (to < 0) this.broadcast(out, ws);
        else { const m = this.members().get(to); if (m) send(m.ws, out); }
        return;
      }
      case 'leave':
        ws.close(1000, 'leave');
        return;
      case 'ping':
        return send(ws, { op: 'pong', t: msg.t });
      default:
        return send(ws, { op: 'error', code: E_PARAM, text: 'unknown op' });
    }
  }

  /** The creator's HELLO, alone in the room it created and before any match: the room becomes
   * lasting. Anything else to address 127 in a classic room is dropped, as before. */
  async toLasting(ws, a, data) {
    const b = fromHex(data);
    if (!b || b.length < 4 || b[0] !== 0x81 || !a.creator || a.slot !== 0 || this.room.running) return;
    for (const s of this.sockets()) {
      if (s === ws) continue;
      const x = s.deserializeAttachment();
      if (x && x.slot >= -1) return;           // a member or a spectator besides the creator
    }
    if (this.claiming) return;                 // (a second HELLO while the first one's claim runs)
    let alias = null, taken = null;
    if (b.length >= 8 && b.subarray(4, 8).some((x) => x)) {    // a chosen code: the alias, when it is free
      const want = new TextDecoder('latin1').decode(b.subarray(4, 8));
      const room = { ...this.room, mode: b[3] & 1, createdAt: Date.now() };
      this.claiming = true;
      try {
        // a claim answers whether the code is live (granted or TAKEN), so every claim of a code within
        // the alphabet is an attempt for the failed-join limit, counted before the lookup; past the limit
        // it is refused before any lookup, and TAKEN tells nothing about the code
        let got = 'refused';
        if (ROOM_CODE.test(want)) {
          const { blocked } = await limit(this.env, { key: a.lim }, 'attempt');
          got = blocked ? 'blocked' : await claimAlias(this.env, room, want, a.platform, Date.now());
        }
        if (got === 'granted') alias = want;
        else taken = cleanText(want);
      } finally { this.claiming = false; }
      // (the claim took a moment: the room must still be the creator's alone, and classic)
      const still = this.room && !this.lasting && !this.room.running && this.sockets().includes(ws)
        && this.sockets().every((s) => { const x = s === ws ? null : s.deserializeAttachment(); return !x || !(x.slot >= -1); });
      if (!still) {
        if (alias) await this.env.STATS.prepare('DELETE FROM net_rooms WHERE game = ? AND code = ?').bind(this.room?.game ?? a.game, a.code).run().catch(() => {});
        return;
      }
    }
    const now = Date.now();
    this.room = lastingRoom(this.room, b[3] & 1, alias, taken, now);
    this.inputs.clear(); this.hashes.clear();
    this.lasting = await new Lasting(this).init();
    this.lasting.savedRoom = '';               // written with the conversion
    this.lasting.convert(ws, a, b, now);
  }

  trim(map, frame) {
    if (map.size > HISTORY * 2) for (const k of map.keys()) if (k < frame - HISTORY) map.delete(k);
  }

  // 1000, 1001 and 1005 are a client closing on purpose; the rest is a connection lost.
  // The peer's Close is answered (the closing handshake), else the peer waits for its own timeout.
  async webSocketClose(ws, code, reason) {
    try {
      if (code === 1000 || (code >= 3000 && code <= 4999)) ws.close(code, reason);
      else ws.close();
    } catch { /* already closed */ }
    if (this.orphan && this.env.RELAY_TEST_EVICT === '1') { this.orphan = false; return; }   // (test-orphan)
    await this.gone(ws, [1000, 1001, 1005].includes(code), { code, reason });
  }
  async webSocketError(ws) { await this.gone(ws, false, { code: null, reason: 'error' }); }

  /** a socket closed; close: its close code and reason (code null: an error) */
  async gone(ws, clean, close) {
    const a = ws.deserializeAttachment();
    await this.load();
    if (this.viewers) return this.viewers.close(ws);   // (the list room's object stays, with its one row)
    if (this.lasting) {
      this.lasting.close(ws, Date.now(), close);
      if (this.room && this.sockets().every((s) => s === ws || this.lasting?.dead.has(s))) await this.destroy();
      return;
    }
    if (a && a.slot >= 0 && this.room) {
      this.broadcast({ op: 'dropped', slot: a.slot }, ws);
      if (this.room.running) await this.endGame(clean ? 'left' : 'connection lost');
    }
    if (this.sockets().filter((s) => s !== ws).length === 0) await this.destroy();
  }

  async alarm() {
    // the limiter: by its name where the runtime gives it, else by the key its first op wrote
    if (this.isLimiter() || (await this.ctx.storage.get('limiter'))) {   // forget what is past the window
      this.limitAlarm = null;
      await this.loadLimits();
      this.sweepLimits(Date.now());
      this.armLimits(Date.now());
      return;
    }
    await this.load();
    if (!this.room) { await this.ctx.storage.deleteAlarm(); return; }   // no record: nothing here to delete
    if (this.viewers) return this.viewers.alarm(Date.now());
    if (this.lasting) return this.lasting.alarm(Date.now());
    if (this.room?.running) await this.endGame('timed out');
    this.broadcast({ op: 'dropped', slot: -1, reason: 'timeout' });
    for (const ws of this.sockets()) { try { ws.close(1000, 'timeout'); } catch { /* */ } }
    await this.destroy();
  }

  async destroy() {
    if (this.room?.kind === 'lasting') {     // its registry row goes with it (after any write still on its way)
      const rows = takeTallies(this.room);   // (a room deleted unseen, its record loaded: its tallies still count)
      if (rows.length) this.tally(...rows).catch(() => {});
      const reg = this.lasting?.reg;
      if (reg) { reg.remove(); this.lastRegChain = reg.chain; }
      else if (this.env.STATS) await this.env.STATS.prepare('DELETE FROM net_rooms WHERE game = ? AND code = ?').bind(this.room.game, this.room.code).run().catch(() => {});
    }
    this.room = null;
    this.lasting = null;
    this.inputs.clear(); this.hashes.clear();
    this.destroying = (async () => {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
    })();
    try { await this.destroying; } finally { this.destroying = null; }
  }
}

/** Ask the limiter (see NetRoom.limit): {blocked, t}. One that cannot be reached, or does not answer
 * within LIMIT_WAIT_MS, blocks nothing: a join or a claim never waits long for it. */
async function limit(env, who, op, t = null) {
  if (!who?.key && !who?.net) return { blocked: false, t: null };
  try {
    const ask = env.NET_ROOM.get(env.NET_ROOM.idFromName('limits')).fetch('https://room/limit',
      { method: 'POST', body: JSON.stringify({ ...who, op, t }) }).then((r) => r.json());
    const late = new Promise((resolve) => setTimeout(() => resolve(null), LIMIT_WAIT_MS));
    const r = await Promise.race([ask, late]);
    if (!r) console.error('net limit: no answer in time');
    return { blocked: !!r?.blocked, t: r?.t ?? null };
  } catch (err) {
    console.error('net limit:', String(err));
    return { blocked: false, t: null };
  }
}

/** Answer a socket with an error and close it, as a room does for an unknown code. */
function refuse(code, text) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  send(server, { op: 'error', code, text });
  server.close(1000, text);
  return new Response(null, { status: 101, webSocket: client });
}

/** Front-Worker handler for /net (mzpico.com and the api.mzpico.com shim): pick a free code on create,
 * route a join (a reserved code, the room, an alias, else a failed join), then hand the upgrade over. */
export async function netUpgrade(request, env, ctx) {
  const url = new URL(request.url);
  if (!env.NET_ROOM) return new Response('relay not bound', { status: 503 });
  if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
  const game = Number(url.searchParams.get('game') ?? 0);
  let code = (url.searchParams.get('code') ?? '').toUpperCase();
  const create = url.searchParams.get('create') === '1';
  if (!Number.isInteger(game) || game < 0 || game > 0xFFFF) return new Response('bad game', { status: 400 });
  const room = (c) => env.NET_ROOM.get(env.NET_ROOM.idFromName(`${game}:${c}`));
  const target = new URL(request.url);
  const to = (c) => { target.searchParams.set('code', c); return room(c).fetch(new Request(target.toString(), request)); };
  if (create) {
    const { blocked } = await limit(env, { net: clientNet(request, env) }, 'create');
    if (blocked) {
      const t = optionalWrite(env, Date.now(), ctx) ? env.STATS?.prepare(COUNT).bind(new Date().toISOString().slice(0, 10), 'net-problem', 'too many creates', 1).run().catch(() => {}) : null;
      if (t) { if (ctx?.waitUntil) ctx.waitUntil(t); else await t; }
      return refuse(E_ROOM, 'too many rooms');
    }
    const now = Date.now();
    for (let i = 0; i < 8; i++) {
      code = roomCode();
      if (permanentCodes(env, game).includes(code)) { code = ''; continue; }   // (never a permanent room's)
      const r = await room(code).fetch('https://room/exists');
      if ((await r.text()) === '0' && !(await aliasCode(env, game, code, now))) break;   // no room, no live alias
      code = '';
    }
    if (!code) {                               // the relay's refusal, not the client's doing: the count taken back
      const back = limit(env, { net: clientNet(request, env) }, 'uncreate');
      if (ctx?.waitUntil) ctx.waitUntil(back); else await back;
      return new Response('no free room code', { status: 503 });
    }
    return to(code);
  }
  if (!/^[A-Z]{4}$/.test(code)) return new Response('bad code', { status: 400 });
  // A reserved code (with I or O) is never a room: LIST is the list room, any other gets error 7.
  // Neither counts as a failed join.
  if (code === LIST_CODE) return to(LIST_CODE);
  if (/[IO]/.test(code)) return refuse(E_ROOM, 'reserved code');
  // past the failed-join limit every join is refused before any lookup: the same answer for any code.
  // Else the join counts at once, provisionally, and is taken back when it finds a room (in the
  // background), so that parallel joins cannot all pass the check before any of them is counted
  const who = { net: clientNet(request, env) };   // (hashed in the limiter, with the relay Worker's own secret)
  const { blocked, t } = await limit(env, who, 'begin');
  if (blocked) return refuse(E_ROOM, 'too many unknown codes');
  const found = (r) => {
    const back = limit(env, who, 'ok', t);
    if (ctx?.waitUntil) ctx.waitUntil(back);
    return r;
  };
  let res = await to(code);                  // the room with that code (404: none)
  if (res.status !== 404) return found(res);
  const real = await aliasCode(env, game, code);
  if (real) {                                // the room the alias names; its code goes in the URL, so `room` carries it
    res = await to(real);
    if (res.status !== 404) return found(res);
  }
  // neither a room nor a live alias: a failed join (counted already)
  const tally = !optionalWrite(env, Date.now(), ctx) ? null : env.STATS?.prepare(COUNT).bind(new Date().toISOString().slice(0, 10), 'net-problem', 'unknown room code', 1).run().catch(() => {});
  if (tally) { if (ctx?.waitUntil) ctx.waitUntil(tally); else await tally; }
  return refuse(E_ROOM, 'room unknown');
}
