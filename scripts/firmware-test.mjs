// workers/api-shim/firmware.js without a network: GitHub and the Cache API are
// stand-ins. Run: npm run test:firmware
import assert from 'node:assert/strict';
import { firmware } from '../workers/api-shim/firmware.js';

const file = new Uint8Array(512 * 100).map((_, i) => (i * 7) ^ (i >> 8));
let store, asked, tag, broken, gone, status;
const reset = () => { store = new Map(); asked = []; tag = 'v0.9.0'; broken = false; gone = false; status = 0; };
globalThis.caches = { default: {
  async match(k) { return store.has(k) ? new Response(store.get(k)) : undefined; },
  async put(k, r) { store.set(k, new Uint8Array(await r.arrayBuffer())); },
} };
globalThis.fetch = async (url) => {
  asked.push(url);
  if (broken) throw new Error('down');
  if (status && !url.endsWith('/releases/latest')) return new Response('busy', { status });
  if (url.endsWith('/releases/latest')) return new Response(null, { status: 302, headers: { Location: `https://github.com/MZPico/MZPico-firmware/releases/tag/${tag}` } });
  if (!gone && url.endsWith(`/download/${tag}/mzpico_deluxe_2m_w_${tag}.uf2`)) return new Response(file);
  return new Response('Not Found', { status: 404 });
};
const get = async (path, offer) => {
  const waits = [], counted = [];
  const r = await firmware(new URL(`http://api.mzpico.com${path}`), { waitUntil: (p) => waits.push(p) }, (row) => counted.push(row.join(' ')), offer);
  await Promise.all(waits);
  const body = new Uint8Array(await r.arrayBuffer());
  assert.equal(r.headers.get('Content-Length'), String(body.length), path);
  if (r.status !== 200) assert.notEqual(String.fromCharCode(body[0]), 'v', `${path}: an error the card would take for a version`);
  return { status: r.status, body, text: new TextDecoder().decode(body), counted };
};
const F = '/firmware/file?board=deluxe_2m_w&version=v0.9.0';

reset();
let r = await get('/firmware/latest?board=deluxe_2m_w');
assert.equal(r.text, `v0.9.0 ${file.length}\n`);
assert.deepEqual(r.counted, ['card-fw-check deluxe_2m_w']);
assert.equal(asked.length, 2);

// the whole file in pieces: from the cache, counted once
const got = [];
let n = 0;
for (let from = 0; from < file.length; from += 16384) {
  r = await get(`${F}&from=${from}&len=16384`);
  assert.equal(r.status, 200);
  got.push(...r.body);
  n += r.counted.length;
}
assert.deepEqual(new Uint8Array(got), file);
assert.equal(n, 1);
assert.equal(asked.length, 2, 'the cache was not used');

// refused without asking GitHub
for (const p of [`${F}&from=0&len=0`, `${F}&from=0&len=65537`, `${F}&from=-1&len=5`, `${F}&from=0x10&len=5`, `${F}&len=5`,
  '/firmware/file?board=deluxe_2m_w&version=../x&from=0&len=5', '/firmware/file?board=deluxe_2m_w&version=v0.9.0-rc1&from=0&len=5']) {
  assert.equal((await get(p)).status, 400, p);
}
for (const p of ['/firmware/latest', '/firmware/latest?board=deluxe_2m', '/firmware/latest?board=../../x_2m_w', '/firmware/other?board=deluxe_2m_w']) {
  assert.equal((await get(p)).status, 404, p);
}
assert.equal((await get(`${F}&from=${file.length}&len=5`)).status, 416);
assert.equal(asked.length, 2);

assert.equal((await get('/firmware/latest?board=frugal_16m_w')).status, 404, 'a variant without a file');
reset(); tag = 'v0.9.0-rc1';
assert.equal((await get('/firmware/latest?board=deluxe_2m_w')).status, 502, 'a test version');
reset(); broken = true;
assert.equal((await get('/firmware/latest?board=deluxe_2m_w')).status, 502, 'GitHub is down');
assert.equal(store.size, 0, 'a failure was cached');
// GitHub answers, but not with the file: no word of "no such board", and nothing remembered
broken = false;
for (status of [429, 503]) {
  store = new Map();
  assert.equal((await get('/firmware/latest?board=deluxe_2m_w')).status, 502, `GitHub says ${status}`);
  assert.equal(store.size, 1, 'more than the version was cached');
}
// a missing file is remembered, for a while
reset(); gone = true;
for (let i = 0; i < 20; i++) {
  assert.equal((await get(`${F}&from=0&len=5`)).status, 404);
  assert.equal((await get('/firmware/latest?board=deluxe_2m_w')).status, 404);
}
assert.equal(asked.length, 2, 'GitHub was asked again');
// invented versions never get to GitHub
reset();
for (let i = 0; i < 20; i++) assert.equal((await get(`/firmware/file?board=deluxe_2m_w&version=v1.2.${i}&from=0&len=5`)).status, 404);
assert.equal(asked.length, 1);
assert.equal(store.size, 1);
// a release published while a card is in the middle of the one before
reset();
await get(`${F}&from=0&len=5`);
tag = 'v0.9.1'; store.delete('https://mzpico.com/.firmware-cache/latest');
assert.equal((await get(`${F}&from=5&len=5`)).status, 200);
// FW_PREVIEW: a pre-release is offered, GitHub is not asked for the latest
const L = '/firmware/latest?board=deluxe_2m_w', N = '/firmware/file?board=deluxe_2m_w&version=v0.9.1';
reset(); tag = 'v0.9.1';
assert.equal((await get(L, 'v0.9.1')).text, `v0.9.1 ${file.length}\n`);
assert.deepEqual((await get(`${N}&from=16384&len=16384`, 'v0.9.1')).body, file.slice(16384, 32768));
assert.equal(asked.length, 1);
assert.ok(asked[0].endsWith('/download/v0.9.1/mzpico_deluxe_2m_w_v0.9.1.uf2'), asked[0]);
assert.deepEqual([...store.keys()], ['https://mzpico.com/.firmware-cache/preview/v0.9.1/deluxe_2m_w']);
// switched off again: the latest release, and nothing of the preview
tag = 'v0.9.0';
assert.equal((await get(L)).text, `v0.9.0 ${file.length}\n`);
assert.equal((await get(`${N}&from=0&len=5`)).status, 404, 'the preview is still there');
// not published yet; and a variable that is no release's name changes nothing
reset();
assert.equal((await get(L, 'v0.9.1')).status, 404);
for (const v of ['', 'latest', 'v0.9.1-rc1', '../v0.9.1', undefined]) assert.equal((await get(L, v)).text, `v0.9.0 ${file.length}\n`, `FW_PREVIEW ${v}`);
console.log('firmware route: ok');
