// The list room (BomberNet/docs/rooms-design.md, "Choosing a room on the
// machine"; docs/net-protocol.md, "The list room and reserved codes"; the
// reference is BomberNet's relay/relay.py, ListRoom): the NetRoom Durable
// Object named `<game>:LIST`, one for all viewers of a game. A join to LIST
// takes any build; each viewer sees the listed lasting rooms of its own game and
// build (from the registry, net-registry.js), 3 to a page and two lines each, with its own
// highlight. SPACE sends GO with the room's real code, and then nothing more
// goes to that viewer.
//
// Each viewer's state is its socket's attachment (kind 'V'), as a lasting room's
// members. The registry is read when a viewer says HELLO and every RELAY_LIST_S
// while someone is viewing: one query for the builds being viewed, and one alarm
// each time (a row written). This object answers IDLE itself (net.js clears the
// runtime's auto-response here), because a viewer after GO must get nothing,
// not even a pong; viewers are few, and stay a short while.

import { moduleFor, permanentBuild, permanentCodes, ROWS, SLOTS, centre, leftRight } from './net-modules.js';
import { listedRooms, listRow } from './net-registry.js';
import { relaySettings, toHex, fromHex, sameMenu, RELAY_ADDR } from './net-rooms.js';

export const LIST_CODE = 'LIST';
const PER_PAGE = 3;                         // rooms a page: two lines each
export const WINDOW = 4, OUTBOX_MAX = 8;
export const LIST_MAX = 48;                 // rooms a viewer can page through (16 pages): its attachment, which holds
                                            // only their codes, stays under 2 KB (scripts/net-list-size.mjs)
const HELLO_FRESH_MS = 1000;                // a HELLO reads the registry unless the last read is this fresh
const UP_IDLE = 0x80, UP_HELLO = 0x81, UP_KEYS = 0x82;
const DN_NOP = 0x00, DN_LINE = 0x01, DN_GO = 0x03, DN_MENU = 0x05;
const K_UP = 0x01, K_DOWN = 0x02, K_RIGHT = 0x04, K_LEFT = 0x08, K_SPACE = 0x10, K_BREAK = 0x80;
const E_PARAM = 10;
const LOBBY_VERSION = 2;                    // 2 has MENU (net-rooms.js)

const send = (ws, data) => { try { ws.send(typeof data === 'string' ? data : JSON.stringify(data)); } catch { /* closing */ } };
const int = (v, d) => { const n = Math.trunc(Number(v ?? d)); return Number.isFinite(n) ? n : d; };

/** A fresh viewer's attachment (kind 'V'); `a` is the socket's handshake attachment. */
export function viewerData(a, build, now) {
  return {
    kind: 'V', game: a.game, build, platform: a.platform, bin: !!a.bin,
    hello: false, version: 0, local: 1, sent: 0, acked: 0, nops: 4, outbox: [], rows: Array(ROWS).fill(null),
    keys: 0, lastSeen: now, lastKey: now, snap: [], snapAt: 0, sel: 0, go: false, quiet: false,
    menu: [0, 0, 0], kseq: 0, kack: 0,         // MENU as sent, KEYS' numbers (net-rooms.js memberData)
  };
}

export class ListRoom {
  constructor(host) {
    this.h = host;                          // the NetRoom: ctx, env, room ({kind: 'list', game})
    this.S = relaySettings(host.env);
    this.game = host.room.game;
    this.module = moduleFor(this.game);
    this.cache = new Map();                 // ws -> { ws, d (the attachment), saved (its JSON), want }
    this.data = new Map();                  // build -> { at, rooms: [[real code, row]] }
    this.alarmAt = undefined;               // unknown until read
  }

  viewer(ws) {
    let v = this.cache.get(ws);
    if (!v) {
      let d = null;
      try { d = ws.deserializeAttachment(); } catch { /* */ }
      if (!d || d.kind !== 'V') return null;
      d.snap = (d.snap ?? []).map((x) => (Array.isArray(x) ? x[0] : x));   // (codes; before, [code, lines])
      v = { ws, d, saved: JSON.stringify(d), want: null };
      this.cache.set(ws, v);
    }
    return v;
  }

  viewers() {
    const out = [];
    for (const ws of this.h.ctx.getWebSockets()) { const v = this.viewer(ws); if (v) out.push(v); }
    return out;
  }

  save(v) {
    const s = JSON.stringify(v.d);
    if (s === v.saved) return;
    try { v.ws.serializeAttachment(v.d); v.saved = s; } catch (err) { console.error('list room: attachment', String(err)); }
  }

  /** a join to LIST, any build: the viewer's own view, filtered by its build */
  async join(ws, a, build, now) {
    const d = viewerData(a, build, now);
    try { ws.serializeAttachment(d); } catch { /* */ }
    send(ws, { op: 'room', code: LIST_CODE, slot: 0, slots: SLOTS, bytes: 4, settings: '' });
    await this.arm(now);
  }

  close(ws) {
    try { ws.serializeAttachment({ kind: 'closed' }); } catch { /* */ }
    this.cache.delete(ws);
  }

  drop(v, slot, reason) {
    send(v.ws, reason ? { op: 'dropped', slot, reason } : { op: 'dropped', slot });
    this.close(v.ws);
    try { v.ws.close(1000, reason ?? 'dropped'); } catch { /* */ }
  }

  async onMessage(ws, msg, now) {
    const v = this.viewer(ws);
    if (!v) return;
    const d = v.d;
    d.lastSeen = now;
    if (d.go) return this.save(v);           // after GO nothing goes to it, not even a pong
    const op = msg.op;
    if (op === 'msg') {
      const to = int(msg.to, -1), data = String(msg.data ?? '');
      if (data.length > 64) send(ws, { op: 'error', code: E_PARAM, text: 'msg too long' });
      else if (to !== RELAY_ADDR) send(ws, { op: 'error', code: E_PARAM, text: 'no messages in the list room' });
      else {
        const b = fromHex(data);
        if (b && b.length) {
          if (b[0] === UP_IDLE) send(ws, { op: 'pong' });
          else if (b[0] === UP_HELLO && b.length >= 3 && !d.hello && !v.loading) {
            v.loading = true;                    // (its first lines wait for the list: not an empty one first)
            await this.fetch([d.build], now, HELLO_FRESH_MS);
            v.loading = false;
            d.hello = true;
            d.version = Math.min(b[1], LOBBY_VERSION);
            d.local = Math.min(Math.max(b[2], 1), 3);
            this.read(v, now);
          } else if (b[0] === 0x85 && b.length >= 5) {   // a BYE (BomberNet docs/net-protocol.md, "Diagnostics"): logged only
            console.log(`room LIST: BYE in the list room ${d.platform ?? 'other'} "${d.ua ?? '-'}" why ${b[1]} at ${b[2] | (b[3] << 8)} err ${b[4]}`);
          } else if (b[0] === UP_KEYS && b.length >= 3) {
            if (!this.data.has(d.build) && !v.loading) {   // (woken: the lines are read again, the snap kept by code)
              v.loading = true;
              await this.fetch([d.build], now, HELLO_FRESH_MS);
              v.loading = false;
              if (this.data.has(d.build)) this.read(v, now);
            }
            d.kseq = b.length > 3 ? b[3] : 0;
            this.onKeys(v, b[1], b[2], now);
          }
        }
      }
    } else if (op === 'ping') send(ws, { op: 'pong', t: msg.t });
    else if (op === 'leave') {
      this.close(ws);
      try { ws.close(1000, 'leave'); } catch { /* */ }
      return;
    } else if (op === 'create' || op === 'join') send(ws, { op: 'error', code: E_PARAM, text: 'already in a room' });
    else if (op !== 'input' && op !== 'hash' && op !== 'ready') send(ws, { op: 'error', code: E_PARAM, text: 'unknown op' });
    this.refresh(v, now);
    this.save(v);
  }

  /** the registry's listed rooms for these builds, unless read within `fresh` ms */
  async fetch(builds, now, fresh) {
    const want = [...new Set(builds)].filter((b) => !(now - (this.data.get(b)?.at ?? -Infinity) < fresh));
    if (!want.length || !this.h.env.STATS) return;
    let rows;
    try { rows = await listedRooms(this.h.env.STATS, this.game, want, now, permanentCodes(this.h.env, this.game), permanentBuild(this.h.env)); } catch (err) {
      console.error('list room: read', String(err));
      return;
    }
    for (const b of want) this.data.set(b, { at: now, rooms: [] });
    for (const r of rows) {                  // (an empty permanent room, build null: in every build's list)
      for (const b of r.build == null ? want : [r.build]) this.data.get(b)?.rooms.push([r.code, listRow(this.module, r)]);
    }
  }

  /** what the viewer's list shows, from the latest read; the highlight stays on its room */
  read(v, now) {
    const d = v.d;
    const keep = d.snap[d.sel] ?? null;
    d.snap = (this.data.get(d.build)?.rooms ?? []).slice(0, LIST_MAX).map(([c]) => c);   // codes only: the lines are in this.data
    d.snapAt = now;
    const i = d.snap.indexOf(keep);
    if (i >= 0) d.sel = i;
    d.sel = Math.min(d.sel, Math.max(0, d.snap.length - 1));
  }

  /** the viewer's 8 rows, or null while its build's lines are not read (after a wake): nothing is redrawn */
  rows(v) {
    const d = v.d, n = d.snap.length, data = this.data.get(d.build);
    if (!data) return null;
    const lines = new Map(data.rooms);
    const pages = Math.max(1, Math.ceil(n / PER_PAGE)), page = Math.floor(d.sel / PER_PAGE);
    const R = Array.from({ length: ROWS }, () => ['', false]);
    R[0] = [leftRight('OPEN ROOMS', `PAGE ${page + 1} OF ${pages}`), false];
    if (!n) R[1] = [centre('NO OPEN ROOMS - HOST ONE'), false];
    for (let i = 0; i < PER_PAGE; i++) {
      const k = page * PER_PAGE + i;
      if (k >= n) continue;                  // both lines of the chosen room highlighted
      const [l1, l2] = lines.get(d.snap[k]) ?? [d.snap[k], ''];   // (a room gone from the read: its code alone)
      R[1 + 2 * i] = [l1, k === d.sel];
      R[2 + 2 * i] = [l2, k === d.sel];
    }
    R[7] = [centre('SPACE JOIN  BREAK LEAVE'), false];
    return R;
  }

  onKeys(v, keys, count, now) {
    const d = v.d;
    const delta = (count - d.acked) & 0xFF;      // KEYS' received count acknowledges up to it
    if (delta !== 0 && delta <= d.sent - d.acked) d.acked += delta;
    const prev = d.keys;
    d.keys = keys;
    let edge = keys & ~prev;
    if (edge) d.kack = d.kseq;
    if (keys & K_BREAK) edge &= ~K_SPACE;
    if (keys) d.lastKey = now;
    if (d.go || !edge) return;
    const n = d.snap.length;
    if (edge & K_UP && d.sel > 0) d.sel -= 1;
    if (edge & K_DOWN && d.sel < n - 1) d.sel += 1;
    if (edge & K_LEFT && d.sel >= PER_PAGE) d.sel = (Math.floor(d.sel / PER_PAGE) - 1) * PER_PAGE;
    if (edge & K_RIGHT && (Math.floor(d.sel / PER_PAGE) + 1) * PER_PAGE < n) d.sel = (Math.floor(d.sel / PER_PAGE) + 1) * PER_PAGE;
    if (edge & K_SPACE && n) {
      d.go = true;
      d.outbox.push([toHex([DN_GO]) + toHex(new TextEncoder().encode(d.snap[d.sel])), 'go']);
      if (d.outbox.length > OUTBOX_MAX) d.outbox.splice(0, d.outbox.length - OUTBOX_MAX);
    }
  }

  refresh(v, now) {
    if (v.d.hello && !v.d.go) {
      v.want = this.rows(v);
      if (v.want) {                          // MENU: the page's rooms, two rows each
        const d = v.d, base = Math.floor(d.sel / PER_PAGE) * PER_PAGE;
        let first = 0;
        for (let i = 0; i < PER_PAGE; i++) if (base + i < d.snap.length) first |= 2 << (2 * i);
        v.wantMenu = [first, first | (first << 1), first ? d.kack : 0];
      }
    }
    this.flush(v);
  }

  /** what the window allows: GO first, then the rows that changed, then NOPs */
  flush(v) {
    const d = v.d;
    if (d.quiet || !d.hello) return;
    while (d.sent - d.acked < WINDOW) {
      let hex, tag = null;
      if (d.outbox.length) [hex, tag] = d.outbox.shift();
      else {
        const want = v.want ?? [];
        const i = want.findIndex((w, i) => !d.rows[i] || d.rows[i][0] !== w[0] || d.rows[i][1] !== w[1]);
        if (i >= 0) {
          d.rows[i] = want[i];
          const [text, hl] = want[i];
          hex = toHex([DN_LINE, i | (hl ? 0x80 : 0)]) + toHex(new TextEncoder().encode(text));
        } else if (d.version >= 2 && !sameMenu(d.menu, v.wantMenu)) {   // after the lines (net-rooms.js flush)
          d.menu = [...v.wantMenu];
          hex = toHex([DN_MENU, ...d.menu]);
        } else if (d.nops && d.sent === d.acked) {
          d.nops--;
          hex = toHex([DN_NOP]);
        } else break;
      }
      send(v.ws, { op: 'msg', from: RELAY_ADDR, data: hex });
      d.sent++;
      if (tag === 'go') { d.quiet = true; break; }
    }
  }

  /** every RELAY_LIST_S while someone views: the silent and the idle are dropped, the rest read afresh */
  async alarm(now) {
    this.alarmAt = null;
    const live = [];
    for (const v of this.viewers()) {
      let seen = v.d.lastSeen;
      try { const t = this.h.ctx.getWebSocketAutoResponseTimestamp(v.ws); if (t) seen = Math.max(seen, t.getTime()); } catch { /* */ }
      if (now - seen >= this.S.silent) this.drop(v, 0);
      else if (now - v.d.lastKey >= this.S.idle) this.drop(v, -1, 'idle');
      else live.push(v);
    }
    const looking = live.filter((v) => v.d.hello && !v.d.go);
    if (looking.length) await this.fetch(looking.map((v) => v.d.build), now, 0);
    for (const v of looking) {
      if (!this.cache.has(v.ws)) continue;      // (gone while the registry was read)
      this.read(v, now);
      this.refresh(v, now);
      this.save(v);
    }
    if (this.viewers().length) await this.arm(now);
  }

  async arm(now) {
    if (this.alarmAt === undefined) this.alarmAt = await this.h.ctx.storage.getAlarm();
    if (this.alarmAt != null && this.alarmAt > now - 60000) return;   // (one long overdue is set again)
    this.alarmAt = now + this.S.list;
    try { await this.h.ctx.storage.setAlarm(this.alarmAt); } catch (err) {
      console.error('list room: setAlarm', String(err));
      this.alarmAt = null;
    }
  }
}
