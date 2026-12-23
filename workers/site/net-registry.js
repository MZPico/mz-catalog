// The relay's registry (BomberNet/docs/rooms-design.md, "The registry (D1)",
// "Host-chosen codes and private rooms"; the reference is BomberNet's
// relay/relay.py, which keeps the same in memory): the `net_rooms` table in
// the STATS database (schema.sql), the host-chosen codes (aliases) and the
// failed-join limit.
//
// Free plan (100,000 D1 rows written and 5 million read a day; every setAlarm
// is a row written too):
//  - a lasting room upserts its row when what the list shows changes (a join or
//    leave, a player's HELLO, LISTED, the mode, a match starting or ending) and
//    on any wake when the row is 5 minutes old; never per input or per KEYS.
//    A change waits COALESCE_MS for the ones right after it (one write for a
//    join and its HELLO); a burst of BURST writes goes at once, then one per
//    REFILL_MS (each upsert is 4 rows written: the table and its indexes): a
//    pending change goes with the next event, or with the room's alarm. The
//    row is deleted when the room closes;
//  - a join reads D1 only when its code is no room (the alias lookup); a create
//    reads one row per random code (is it a live alias?);
//  - the list room reads the listed rooms of its viewers' builds every
//    RELAY_LIST_S while it has viewers; GET /net/rooms is cached for 10 s (the
//    title page asks every 15 s while it is visible and in use; robots and
//    unknown game ids get no query);
//  - the failed-join count (failed joins and chosen-code claims) lives in the
//    memory of one Durable Object, the limiter (net.js): no D1, no storage row,
//    one request per join or claim; a soft limit.

import { moduleFor, MACHINE_SHORT, SLOTS, PLAYING, KNOWN_GAMES, permanentCodes, permanentBuild, clean, membersLine } from './net-modules.js';

export const STALE_MS = 11 * 60 * 1000;     // a row not updated for this long is ignored (its room died unseen)
const REFRESH_MS = 5 * 60 * 1000;           // a room rewrites its row on a wake when it is this old
const BURST = 4, REFILL_MS = 20 * 1000;     // a room's row writes: a burst at once, then one per REFILL_MS
const COALESCE_MS = 1000;                   // a change waits this long for the ones that follow it (a join and its
                                            // HELLO, a match's end and the lobby's next keys): one write for them
const LIST_LIMIT = 200;                     // rows read by one list query at most
export const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;   // real codes: no I, no O

const UPSERT = `INSERT INTO net_rooms (game, code, alias, build, state, host, machines, names, players, listed, mode, created, updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (game, code) DO UPDATE SET alias = excluded.alias, build = excluded.build, state = excluded.state,
    host = excluded.host, machines = excluded.machines, names = excluded.names, players = excluded.players,
    listed = excluded.listed, mode = excluded.mode, created = excluded.created, updated = excluded.updated`;

const unique = (err) => /UNIQUE constraint failed/i.test(String(err?.message ?? err));

/** A room's registry row: writes it when it changed, deletes it when the room closes. In order: one
 * write at a time, chained. A write that fails is tried again with the next event. */
export class Registry {
  constructor(env, game, code) {
    this.db = env?.STATS ?? null;
    this.game = game;
    this.code = code;
    this.sig = null;                        // what was written last (JSON of the fields)
    this.at = 0;                            // and when
    this.tokens = BURST;
    this.tokenAt = 0;
    this.pendingAt = null;                  // a change waits for a token: written at this time at the latest
    this.aliasLost = false;                 // the alias's row was taken over (a claim that thought this room dead)
    this.confirmed = null;                  // [sig, at] of the last write that succeeded: kept in the attachments
    this.gone = false;
    this.chain = Promise.resolve();
  }

  /** after a reload: what the members' attachments say was written last */
  restore(reg) { if (Array.isArray(reg) && reg[1] > this.at) [this.sig, this.at] = reg; }

  /** the row's fields changed, or it is 5 minutes old: written now, or when a token is free */
  sync(f, now) {
    if (!this.db || this.gone) return;
    if (this.aliasLost) f = { ...f, alias: null };
    const sig = JSON.stringify(f);
    if (sig === this.sig && now - this.at < REFRESH_MS) { this.pendingAt = null; this.waitFrom = null; return; }
    if (this.waitFrom == null) this.waitFrom = now;   // (memory only: a reload waits afresh, harmlessly)
    if (now - this.waitFrom < COALESCE_MS) { this.pendingAt = this.waitFrom + COALESCE_MS; return; }
    this.tokens = Math.min(BURST, this.tokens + (now - this.tokenAt) / REFILL_MS);
    this.tokenAt = now;
    if (this.tokens < 1) { this.pendingAt = now + Math.ceil((1 - this.tokens) * REFILL_MS); return; }
    this.tokens -= 1;
    this.pendingAt = null;
    this.waitFrom = null;
    this.sig = sig;
    this.at = now;
    this.enqueue(async () => {
      try {
        await this.upsert(f, now);
      } catch (err) {
        if (unique(err) && f.alias) {          // another room holds the alias now: this one goes on without it
          this.aliasLost = true;
          await this.upsert({ ...f, alias: null }, now);
        } else throw err;
      }
      this.confirmed = [sig, now];
    }, () => { if (this.sig === sig) this.sig = null; });
  }

  upsert(f, now) {
    return this.db.prepare(UPSERT).bind(this.game, this.code, f.alias, f.build, f.state, f.host, f.machines,
      f.names, f.players, f.listed, f.mode, f.created, now).run();
  }

  remove() {
    if (!this.db || this.gone) return;
    this.gone = true;
    this.pendingAt = null;
    this.enqueue(() => this.db.prepare('DELETE FROM net_rooms WHERE game = ? AND code = ?').bind(this.game, this.code).run());
  }

  enqueue(fn, onError = () => {}) {
    this.chain = this.chain.then(fn).catch((err) => {
      console.error('net registry:', String(err));
      onError();
    });
  }
}

/** the row's fields from a lasting room (net-rooms.js's Lasting) */
export function rowFields(L) {
  const r = L.room, list = L.list;
  return {
    alias: r.alias ?? null, build: r.build, state: PLAYING.has(r.state) ? 'playing' : 'lobby',
    host: list[0]?.d.platform ?? 'other', machines: list.map((m) => m.d.platform ?? 'other').join(' '),
    names: list.map((m) => m.d.name ?? '').join(','),   // checked at HELLO (net-modules.js helloName): set then, so no write of its own
    players: list.reduce((n, m) => n + (m.d.hello ? m.d.local : 0), 0),
    listed: r.listed ? 1 : 0, mode: r.mode, created: r.createdAt ?? 0,
  };
}

/** Is there a live room with this code? Its Durable Object says (classic rooms too, which never report). */
export async function roomExists(env, game, code) {
  const r = await env.NET_ROOM.get(env.NET_ROOM.idFromName(`${game}:${code}`)).fetch('https://room/exists');
  return (await r.text()) === '1';
}

/** the real code a live alias names, or null */
export async function aliasCode(env, game, alias, now = Date.now()) {
  if (!env.STATS) return null;
  try {
    const row = await env.STATS.prepare('SELECT code FROM net_rooms WHERE game = ? AND alias = ? AND updated > ?')
      .bind(game, alias, now - STALE_MS).first();
    return row?.code ?? null;
  } catch (err) {
    console.error('net registry: alias', String(err));
    return null;
  }
}

/** HELLO's chosen code for the room `code`: 'granted' when it is within the alphabet, no live room
 * has it, and no live alias holds it; 'live' when a live room or alias has it (a hit, for the failed-join
 * limit); else 'refused'. A stale holder (11 minutes) or one whose room is gone is deleted
 * in the same batch as the claim; the unique index decides between two live claims. The room's row is
 * written with the alias (listed off until the room's own first write, which follows at once). */
export async function claimAlias(env, room, want, platform, now) {
  const { game, code } = room;
  if (!ROOM_CODE.test(want)) return 'refused';
  if (want === code || permanentCodes(env, game).includes(want)) return 'live';   // (a permanent room's code: TAKEN)
  if (!env.STATS) return 'refused';
  try {
    if (await roomExists(env, game, want)) return 'live';
    const holder = await env.STATS.prepare('SELECT code, updated FROM net_rooms WHERE game = ? AND alias = ?')
      .bind(game, want).first();
    const stmts = [];
    if (holder && holder.code !== code) {
      if (holder.updated > now - STALE_MS && await roomExists(env, game, holder.code)) return 'live';
      stmts.push(env.STATS.prepare('DELETE FROM net_rooms WHERE game = ? AND code = ? AND alias = ?').bind(game, holder.code, want));
    }
    stmts.push(env.STATS.prepare(UPSERT).bind(game, code, want, room.build, 'lobby', platform, platform, '', 0, 0,
      room.mode ?? 0, room.createdAt ?? now, now));
    await env.STATS.batch(stmts);
    return 'granted';
  } catch (err) {
    if (unique(err)) return 'live';            // another claim won
    console.error('net registry: claim', String(err));
    return 'refused';
  }
}

/** The listed rooms of a game (of these builds, or all), open to a join: fewer than 4 machines and
 * fewer than 4 players, updated within 11 minutes, in the order they were made. The permanent rooms
 * (`perm`) come first, in their order: one with someone in it as its row (whatever its build: the caller
 * keeps the builds it wants), an empty one made here with state 'empty' and build null (any build may
 * join it), so that an empty one costs no row. */
export async function listedRooms(db, game, builds, now, perm = [], permBuild = null) {
  const b = builds ? [...new Set(builds)] : null;
  if (b && !b.includes(permBuild)) perm = [];   // (the permanent rooms are the current version's only)
  const sql = `SELECT code, alias, build, state, machines, names, players, mode FROM net_rooms
    WHERE game = ? AND updated > ? AND ((listed = 1${b ? ` AND build IN (${b.map(() => '?').join(', ')})` : ''})${
      perm.length ? ` OR code IN (${perm.map(() => '?').join(', ')})` : ''})
    ORDER BY created, code LIMIT ${LIST_LIMIT + perm.length}`;
  const { results } = await db.prepare(sql).bind(game, now - STALE_MS, ...(b ?? []), ...perm).all();
  const rows = results ?? [];
  for (const r of rows) if (perm.includes(r.alias)) r.alias = null;   // (an alias from before a code became permanent)
  const first = perm.map((code) => rows.find((r) => r.code === code)
    ?? { code, alias: null, build: permBuild, state: 'empty', machines: '', names: '', players: 0, mode: 0 });
  return [...first, ...rows.filter((r) => !perm.includes(r.code)
    && r.machines.split(' ').filter(Boolean).length < SLOTS && r.players < 4)];
}

/** the members' names in member order, '' for none (a row from before the column: all '') */
export function rowNames(r) {
  const n = r.machines.split(' ').filter(Boolean).length, names = String(r.names ?? '').split(',');
  return Array.from({ length: n }, (_, i) => names[i] ?? '');
}

/** a room's two lines in the list room: the room (`ANNA  DM  2P  WAIT`), then its members, each by its
 * name and machine or the machine alone (`  ANNA ZX48  BOB MZ800  CPC`, net-modules.js membersLine); an empty
 * permanent room `PLAY  EMPTY` and `  JOIN TO HOST` */
export function listRow(module, r) {
  if (r.state === 'empty') return [clean(`${r.code}  EMPTY`).trimEnd(), '  JOIN TO HOST'];
  const names = rowNames(r), ms = r.machines.split(' ').filter(Boolean);
  const full = ms.length >= SLOTS;           // (only a permanent room is listed full)
  return [clean(`${r.alias || r.code}  ${module.modeShort(r.mode)}  ${r.players}P  ${full ? 'FULL' : r.state === 'playing' ? 'PLAY' : 'WAIT'}`).trimEnd(),
    membersLine(ms.map((p, i) => (names[i] ? `${names[i]} ` : '') + (MACHINE_SHORT[p] ?? 'OTHER')))];
}

/** GET /net/rooms?game=<id>: the open rooms, for a web page (the title page's list); cached for 10 s per
 * colo. Only the games with a module (KNOWN_GAMES): another id would be a fresh D1 query past the cache.
 * Robots (`bot`: net-worker.js asks net-shared.js's isBot) get an empty list without a query (as /api/stats); never indexed (and /net/ is in robots.txt). */
export async function netRooms(request, env, ctx, bot = false) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'X-Robots-Tag': 'noindex' };
  if (request.method !== 'GET') return new Response('{"error":"GET only"}', { status: 405, headers });
  const url = new URL(request.url);
  const game = Number(url.searchParams.get('game') ?? 0x424E);
  if (!KNOWN_GAMES.has(game)) return new Response('{"error":"unknown game"}', { status: 400, headers });
  if (bot) {
    // (not cached anywhere: a shared proxy, or a browser once taken for a robot, must not keep an empty list)
    return new Response(JSON.stringify({ game, rooms: [] }), { headers: { ...headers, 'Cache-Control': 'private, no-store' } });
  }
  if (!env.STATS) return new Response('{"error":"registry not bound"}', { status: 503, headers });
  const key = new Request(new URL(`/net/rooms?game=${game}`, request.url), { method: 'GET' });
  // the browser gets no-store: the edge cache (caches.default, 10 s) is ours, and the zone's Browser Cache
  // TTL would otherwise turn a cached answer's max-age=10 into hours in the browser (a list frozen in it)
  const toBrowser = (r) => { const o = new Response(r.body, r); o.headers.set('Cache-Control', 'no-store'); return o; };
  const hit = await caches.default.match(key);
  if (hit) return toBrowser(hit);
  const module = moduleFor(game);
  let rooms;
  try {
    rooms = (await listedRooms(env.STATS, game, null, Date.now(), permanentCodes(env, game), permanentBuild(env))).map((r) => ({
      code: r.alias || r.code, mode: module.modeShort(r.mode), players: r.players,
      machines: r.machines.split(' ').filter(Boolean), names: rowNames(r), state: r.state, build: r.build,
    }));
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers });
  }
  const res = new Response(JSON.stringify({ game, rooms }), { headers: { ...headers, 'Cache-Control': 'public, max-age=10' } });
  ctx?.waitUntil?.(caches.default.put(key, res.clone()));
  return toBrowser(res);
}

// ---- the failed-join limit ----

/** The address a join counts against: the connecting address; IPv6 by its /64. With the Worker var
 * RELAY_TEST_XFF=1 (tests only) the last X-Forwarded-For entry before Cloudflare's own, as relay.py
 * believes the proxy's, so that a test can speak for several addresses. */
export function clientNet(request, env) {
  let ip = request.headers.get('CF-Connecting-IP') ?? '';
  if (env.RELAY_TEST_XFF === '1') {
    const xs = (request.headers.get('X-Forwarded-For') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xs.length && xs[xs.length - 1] === ip) xs.pop();
    if (xs.length) ip = xs[xs.length - 1];
  }
  return netOf(ip);
}

export function netOf(ip) {
  ip = ip.trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[1];
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], t = ip.includes('::') && tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

/** An address's key (clientNet's form: IPv4, or an IPv6 /64): an HMAC-SHA-256 keyed with the relay Worker's secret
 * STATS_SALT, cut to 128 bits, so that it cannot be turned back into the address by trying them all. null
 * without the secret: then nothing is stored and nothing is blocked (fail safe). Computed only in the
 * relay Worker's Durable Objects (the limiter, a room), whose env is the same for mzpico.com/net and the
 * api.mzpico.com shim: the failed-join count and a removal's block use the same key. */
export async function netKey(net, env) {
  const salt = env?.STATS_SALT;
  if (!salt || !net) return null;
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`mz-catalog|net-join|${net}`));
  return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The key of a request's address (see netKey); in a Durable Object only */
export function limitKey(request, env) { return netKey(clientNet(request, env), env); }
