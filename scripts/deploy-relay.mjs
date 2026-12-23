// Deploy the relay's own Worker (BomberNet #115):
//   node scripts/deploy-relay.mjs staging|production [--no-rooms-check] [--force]
//   (npm run deploy:relay:staging, npm run deploy:relay; options after `--`)
// A relay deploy restarts every room and drops its sockets (every machine in a match or a lobby sees
// CONNECTION LOST), so it is only done when the relay changed, from a clean tree on the right branch,
// tested, and with nobody playing. In order, it stops:
//   - on another branch than staging (staging) or main (production);
//   - with uncommitted changes in the tree (the deploy would not be the commit it names);
//   - unless the relay tests' latest push run (.github/workflows/relay.yml) on the last commit that changed the
//     relay (RELAY_PATHS) succeeded;
//   - while the host's /net/rooms lists a room with players, or cannot be read.
// --no-rooms-check skips only the last (the first production deploy: mzpico.com/net/rooms answers 404
// until the site has the relay's binding, and the new Worker has no rooms anyway). --force skips the
// branch, tree and CI checks (the rooms check stays unless --no-rooms-check too).
// The deploy's message is the commit, so `npx wrangler deployments list -c <config>` tells which relay runs.
// Always with the config's own vars: test settings belong to `wrangler dev` (npm run dev:relay:test).
import { execFileSync } from 'node:child_process';

const TARGETS = {
  staging: { config: 'wrangler.relay.staging.jsonc', host: 'staging.mzpico.com', branch: 'staging' },
  production: { config: 'wrangler.relay.jsonc', host: 'mzpico.com', branch: 'main' },
};
// the relay's files: its code, its configs, and what tests it (the CI job's paths, less schema.sql)
const RELAY_PATHS = ['workers/site/net*', 'wrangler.relay.jsonc', 'wrangler.relay.staging.jsonc', 'scripts/relay-test*',
  '.github/workflows/relay.yml'];
const OPTIONS = new Set(['--no-rooms-check', '--force']);

const [which, ...rest] = process.argv.slice(2);
const target = TARGETS[which];
if (!target || rest.some((a) => !OPTIONS.has(a))) {
  console.error('usage: node scripts/deploy-relay.mjs staging|production [--no-rooms-check] [--force]');
  process.exit(2);
}
const force = rest.includes('--force'), roomsCheck = !rest.includes('--no-rooms-check');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const stop = (why, how) => { console.error(`${why}: not deploying${how ? ` (${how})` : ''}`); process.exit(1); };

// the branch and the tree
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== target.branch) {
  if (!force) stop(`on ${branch}, not ${target.branch}`, '--force to deploy anyway');
  console.warn(`on ${branch}, not ${target.branch} (--force)`);
}
const dirty = git('status', '--porcelain');
if (dirty) {
  if (!force) stop('uncommitted changes in the tree', 'commit them, or --force');
  console.warn('uncommitted changes in the tree (--force)');
}

// the relay tests on the last commit that changed the relay: its latest run must have succeeded
const sha = git('rev-parse', 'HEAD');
const relaySha = git('log', '-1', '--format=%H', '--', ...RELAY_PATHS);
let ci = null;
try {
  const runs = JSON.parse(execFileSync('gh', ['api', `repos/MZPico/mz-catalog/actions/workflows/relay.yml/runs?head_sha=${relaySha}&event=push&per_page=20`,
    '--jq', '[.workflow_runs[] | {id, created_at, status, conclusion}]'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  runs.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  ci = runs[0] ? (runs[0].conclusion ?? runs[0].status) : 'none';
} catch (err) {
  ci = `unknown (gh: ${String(err.stderr ?? err).trim().split('\n')[0]})`;
}
console.log(`relay tests on ${relaySha.slice(0, 7)}, the last commit that changed the relay: ${ci}`);
if (ci !== 'success') {
  if (!force) stop('the relay tests have not passed on it', 'push it and wait for the run, or --force');
  console.warn('the relay tests have not passed on it (--force)');
}

// nobody playing
if (roomsCheck) {
  // a browser's User-Agent: robots get an empty list (net-registry.js netRooms)
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
  let rooms;
  try {
    const r = await fetch(`https://${target.host}/net/rooms`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    ({ rooms } = await r.json());
  } catch (err) {
    stop(`${target.host}/net/rooms could not be read (${err})`, '--no-rooms-check if no relay answers there yet');
  }
  for (const x of rooms) console.log(`  ${x.code} ${x.state} ${x.players}P build ${x.build} ${(x.names ?? []).join(' ')}`);
  const busy = rooms.filter((x) => x.players > 0);
  if (busy.length) stop(`${busy.length} room(s) with players (${busy.map((x) => x.code).join(' ')})`, 'try again later');
} else {
  console.warn(`${target.host}/net/rooms not checked (--no-rooms-check)`);
}

// (npx: the repo's own wrangler, pinned in devDependencies)
const message = `${sha.slice(0, 7)}${dirty ? ' (with local changes)' : ''}`;
execFileSync('npx', ['wrangler', 'deploy', '-c', target.config, '--message', message], { stdio: 'inherit' });
