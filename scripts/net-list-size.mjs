// The list room's viewer attachment (workers/site/net-list.js) must stay under the runtime's 2 KB
// (serializeAttachment throws past it, and a woken viewer would come back stale). The worst case:
// LIST_MAX rooms in its snapshot (codes only), every row shown 30 columns long and highlighted, the
// outbox full of 30-column lines, the largest counts and times. Run by `npm run validate`.
import { viewerData, LIST_MAX, OUTBOX_MAX } from '../workers/site/net-list.js';
import { toHex } from '../workers/site/net-rooms.js';
import { ROWS, COLS } from '../workers/site/net-modules.js';

const LIMIT = 2048;
const now = 1.8e12;
const d = viewerData({ game: 0x424E, platform: 'zx-spectrum-next', bin: true }, 0xFFFF, now);
d.snap = Array.from({ length: LIST_MAX }, (_, i) => `R${String(i).padStart(3, '0')}`);
d.rows = Array.from({ length: ROWS }, () => ['W'.repeat(COLS), true]);
d.outbox = Array.from({ length: OUTBOX_MAX }, () => [toHex([0x01, 0x87]) + toHex(new TextEncoder().encode('W'.repeat(COLS))), 'go']);
Object.assign(d, { sent: 1e9, acked: 1e9, keys: 255, lastSeen: now, lastKey: now, snapAt: now, sel: LIST_MAX - 1,
  version: 255, local: 3, nops: 4, go: true, quiet: true });
const size = new TextEncoder().encode(JSON.stringify(d)).length;
console.log(`net-list: a viewer's attachment at most ${size} bytes of ${LIMIT} (LIST_MAX ${LIST_MAX})`);
if (size >= LIMIT) { console.error('net-list: the viewer attachment can exceed 2 KB'); process.exit(1); }
