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
//    A burst of BURST writes goes at once, then one per REFILL_MS: a pending
//    change goes with the next event, or with the room's alarm. The row is
//    deleted when the room closes;
//  - a join reads D1 only when its code is no room (the alias lookup); a create
//    reads one row per random code (is it a live alias?);
//  - the list room reads the listed rooms of its viewers' builds every
//    RELAY_LIST_S while it has viewers; GET /net/rooms is cached for 10 s;
//  - the failed-join count lives in the Cache API (per data centre, no D1, no
//    Durable Object): a soft limit.

import { moduleFor, MACHINE_SHORT, SLOTS, PLAYING, clean } from './net-modules.js';

export const STALE_MS = 11 * 60 * 1000;     // a row not updated for this long is ignored (its room died unseen)
const REFRESH_MS = 5 * 60 * 1000;           // a room rewrites its row on a wake when it is this old
const BURST = 6, REFILL_MS = 15 * 1000;     // a room's row writes: a burst at once, then one per REFILL_MS
const LIST_LIMIT = 200;                     // rows read by one list query at most
export const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;   // real codes: no I, no O

const UPSERT = `INSERT INTO net_rooms (game, code, alias, build, state, host, machines, players, listed, mode, created, updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (game, code) DO UPDATE SET alias = excluded.alias, build = excluded.build, state = excluded.state,
    host = excluded.host, machines = excluded.machines, players = excluded.players, listed = excluded.listed,
    mode = excluded.mode, created = excluded.created, updated = excluded.updated`;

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
    if (sig === this.sig && now - this.at < REFRESH_MS) { this.pendingAt = null; return; }
    this.tokens = Math.min(BURST, this.tokens + (now - this.tokenAt) / REFILL_MS);
    this.tokenAt = now;
    if (this.tokens < 1) { this.pendingAt = now + Math.ceil((1 - this.tokens) * REFILL_MS); return; }
    this.tokens -= 1;
    this.pendingAt = null;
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
      f.players, f.listed, f.mode, f.created, now).run();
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
  if (want === code) return 'live';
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
    stmts.push(env.STATS.prepare(UPSERT).bind(game, code, want, room.build, 'lobby', platform, platform, 0, 0,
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
 * fewer than 4 players, updated within 11 minutes, in the order they were made. */
export async function listedRooms(db, game, builds, now) {
  const b = builds ? [...new Set(builds)] : null;
  const sql = `SELECT code, alias, build, state, machines, players, mode FROM net_rooms
    WHERE game = ?${b ? ` AND build IN (${b.map(() => '?').join(', ')})` : ''} AND listed = 1 AND updated > ?
    ORDER BY created, code LIMIT ${LIST_LIMIT}`;
  const { results } = await db.prepare(sql).bind(game, ...(b ?? []), now - STALE_MS).all();
  return (results ?? []).filter((r) => r.machines.split(' ').filter(Boolean).length < SLOTS && r.players < 4);
}

/** a room's row in the list room: `ANNA  DM  2P  WAIT  MZ800 ZX48`, cut at 30 columns */
export function listRow(module, r) {
  const machines = r.machines.split(' ').filter(Boolean).map((p) => MACHINE_SHORT[p] ?? 'OTHER').join(' ');
  return clean(`${r.alias || r.code}  ${module.modeShort(r.mode)}  ${r.players}P  ${r.state === 'playing' ? 'PLAY' : 'WAIT'}  ${machines}`).trimEnd();
}

/** GET /net/rooms?game=<id>: the open rooms, for a web page; cached for 10 s */
export async function netRooms(request, env, ctx) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  if (request.method !== 'GET') return new Response('{"error":"GET only"}', { status: 405, headers });
  const url = new URL(request.url);
  const game = Number(url.searchParams.get('game') ?? 0x424E);
  if (!Number.isInteger(game) || game < 0 || game > 0xFFFF) return new Response('{"error":"bad game"}', { status: 400, headers });
  if (!env.STATS) return new Response('{"error":"registry not bound"}', { status: 503, headers });
  const key = new Request(new URL(`/net/rooms?game=${game}`, request.url), { method: 'GET' });
  const hit = await caches.default.match(key);
  if (hit) return hit;
  const module = moduleFor(game);
  let rooms;
  try {
    rooms = (await listedRooms(env.STATS, game, null, Date.now())).map((r) => ({
      code: r.alias || r.code, mode: module.modeShort(r.mode), players: r.players,
      machines: r.machines.split(' ').filter(Boolean), state: r.state, build: r.build,
    }));
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers });
  }
  const res = new Response(JSON.stringify({ game, rooms }), { headers: { ...headers, 'Cache-Control': 'public, max-age=10' } });
  ctx?.waitUntil?.(caches.default.put(key, res.clone()));
  return res;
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

/** The count's cache key: the same for mzpico.com/net and the api.mzpico.com shim (one host, one fixed
 * salt: the shim has a STATS_SALT of its own), so an address has one count; staging has its own host */
export async function limitKey(request, env) {
  const data = new TextEncoder().encode(`mz-catalog|net-join|${clientNet(request, env)}`);
  const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `https://${env.SITE_HOST ?? 'mzpico.com'}/net/limit/${hex.slice(0, 32)}`;
}

/** the address's failed joins within the window: their times. The window slides, as relay.py's */
async function recentFails(cache, key, S, now) {
  const hit = await cache.match(key);
  const times = hit ? await hit.json().catch(() => []) : [];
  return (Array.isArray(times) ? times : []).filter((t) => t > now - S.joinWindow);
}

/** The owner's decision: an address past the limit is refused every join, a correct code or a live
 * alias too, so that a guesser cannot tell them from wrong ones. Asked before any lookup, so the
 * refusal is the same, as quick, for any code. A refused join is not counted: the block ends when the
 * window has moved on. Creates and LIST are no joins to a room and are never asked about. */
export async function joinBlocked(key, S, now = Date.now()) {
  const cache = globalThis.caches?.default;
  if (!cache) return false;
  try {
    return (await recentFails(cache, new Request(key), S, now)).length >= S.joinFails;
  } catch (err) {
    console.error('net join limit:', String(err));
    return false;
  }
}

/** a join to a code that is neither a live room nor a live alias, or a chosen code that a live one has:
 * counted against the address, under a hash of it (`key`, from limitKey), for the window. Not atomic: a
 * soft limit */
export async function countFailedJoin(key, S, now = Date.now()) {
  const cache = globalThis.caches?.default;
  if (!cache) return;
  try {
    key = new Request(key);
    const times = await recentFails(cache, key, S, now);
    times.push(now);
    await cache.put(key, new Response(JSON.stringify(times), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${Math.ceil(S.joinWindow / 1000)}` },
    }));
  } catch (err) { console.error('net join limit:', String(err)); }
}
