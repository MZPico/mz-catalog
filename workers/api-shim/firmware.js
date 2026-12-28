// The MZPico card's firmware update over the air (MZPico-firmware #63).
//
// The card speaks no TLS, so it cannot reach GitHub: this fetches the files of
// the project's latest GitHub release and hands them over on plain HTTP.
// Nothing here has to be trusted: the card installs a file only when the
// signature inside it is good, it is newer than its own firmware, and it has
// the version that was offered.
//
//   GET /firmware/latest?board=deluxe_2m_w
//     -> "v0.9.0 1757696\n"      the latest release and its file's size
//   GET /firmware/file?board=deluxe_2m_w&version=v0.9.0&from=16384&len=16384
//     -> those bytes of the file (fewer at its end), nothing around them
//
// The card asks for the file piece by piece: it writes one to the SD card
// before it asks for the next, and repeats a lost one. The version is in every
// request, so a release published in between cannot mix two files.
// Both answers carry a Content-Length and are never chunked. Errors are a
// status and a text that does not begin with "v"; the card reads only the body.
//
// The variable FW_PREVIEW ("v0.8.0") offers that version instead of the latest
// release: to try a pre-release's files on this very route before it becomes the
// latest. EVERY card that asks gets it, so it is not for good (README).

const RELEASES = 'https://github.com/MZPico/MZPico-firmware/releases';
const BOARD = /^(deluxe|frugal)_(2m|16m)_w$/;          // only a Pico W can ask
const VERSION = /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/;        // a release, never a test version
const MAX_PIECE = 65536;
const MAX_FILE = 4 * 1024 * 1024;
const LATEST_TTL = 300;
const FILE_TTL = 86400;
const MISSING_TTL = 300;        // "there is no such file" is remembered too, or every such request goes to GitHub

const reply = (body, type, status = 200) => {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return new Response(bytes, {
    status,
    headers: {
      'Content-Type': type,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'close',
    },
  });
};
const fail = (status, text) => reply(`${text}\n`, 'text/plain', status);

// The Cache API under keys of our own: GitHub answers with redirects to signed
// addresses that expire, which must not be what is cached. load() gives bytes,
// or null for "there is none", kept as an empty entry; when it throws, nothing
// is kept
async function cached(ctx, key, ttl, load) {
  const id = `https://mzpico.com/.firmware-cache/${key}`;
  let bytes;
  const hit = await caches.default.match(id);
  if (hit) bytes = new Uint8Array(await hit.arrayBuffer());
  else {
    bytes = (await load()) ?? new Uint8Array(0);
    const age = bytes.byteLength ? ttl : MISSING_TTL;
    ctx.waitUntil(caches.default.put(id, new Response(bytes, { headers: { 'Cache-Control': `public, max-age=${age}` } })));
  }
  return bytes.byteLength ? bytes : null;
}

class Outdated extends Error {}

// github.com/.../releases/latest redirects to the tag's page. Unlike GitHub's
// API this has no small limit per address, and Workers share theirs
async function latestVersion(ctx) {
  const bytes = await cached(ctx, 'latest', LATEST_TTL, async () => {
    const r = await fetch(`${RELEASES}/latest`, { redirect: 'manual' });
    if (r.status >= 400) throw new Error(`GitHub: ${r.status}`);
    const tag = r.headers.get('Location')?.match(/\/releases\/tag\/([^/?#]+)$/)?.[1] ?? '';
    return VERSION.test(tag) ? new TextEncoder().encode(tag) : null;
  });
  return bytes && new TextDecoder().decode(bytes);
}

// Only the latest release's file is asked for at GitHub; an older one is there
// as long as the cache has it (a card may be in the middle of it)
// A pre-release's files may be replaced: they are kept apart, and not for long
const releaseFile = (ctx, board, version, latest, preview) =>
  cached(ctx, `${preview ? 'preview/' : ''}${version}/${board}`, preview ? LATEST_TTL : FILE_TTL, async () => {
    if (version !== (latest ?? await latestVersion(ctx))) throw new Outdated();
    const r = await fetch(`${RELEASES}/download/${version}/mzpico_${board}_${version}.uf2`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub: ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    // a UF2 file is a whole number of 512-byte blocks
    return bytes.byteLength && bytes.byteLength % 512 === 0 && bytes.byteLength <= MAX_FILE ? bytes : null;
  });

const number = (s) => (/^\d{1,8}$/.test(s ?? '') ? Number(s) : -1);

/**
 * Answers /firmware/...; count([metric, key]) is called for what is worth
 * counting, `offer` is FW_PREVIEW (anything but a release's name: not set).
 */
export async function firmware(url, ctx, count, offer) {
  const preview = VERSION.test(offer ?? '') ? offer : null;
  const q = url.searchParams;
  const board = q.get('board') ?? '';
  if (!BOARD.test(board)) return fail(404, 'no such board');
  try {
    if (url.pathname === '/firmware/latest') {
      const version = preview ?? await latestVersion(ctx);
      if (!version) return fail(502, 'no release found');
      const file = await releaseFile(ctx, board, version, version, !!preview);
      if (!file) return fail(404, 'no file for this board');
      count(['card-fw-check', board]);
      return reply(`${version} ${file.byteLength}\n`, 'text/plain');
    }
    if (url.pathname === '/firmware/file') {
      const version = q.get('version') ?? '';
      const from = number(q.get('from')), len = number(q.get('len'));
      if (!VERSION.test(version) || from < 0 || len < 1 || len > MAX_PIECE) return fail(400, 'bad request');
      const asked = version === preview;
      const file = await releaseFile(ctx, board, version, asked ? version : undefined, asked);
      if (!file) return fail(404, 'no such file');
      if (from >= file.byteLength) return fail(416, 'past the end');
      if (from === 0) count(['card-fw-dl', `${board} ${version}`]);
      return reply(file.subarray(from, from + len), 'application/octet-stream');
    }
  } catch (e) {
    if (e instanceof Outdated) return fail(404, 'no such file');
    return fail(502, 'GitHub does not answer');
  }
  return fail(404, 'not found');
}
