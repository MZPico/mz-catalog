// Deploy the relay's own Worker (BomberNet #115): node scripts/deploy-relay.mjs staging|production [--force]
// (npm run deploy:relay:staging, npm run deploy:relay). A relay deploy restarts every room and drops its
// sockets (every machine in a match or a lobby sees CONNECTION LOST), so this asks the host's
// /net/rooms first and stops while any room has players; --force deploys anyway. The deploy's message is
// the commit, so `npx wrangler deployments list -c <config>` tells which relay runs.
// Deploy it only when the relay changed: `git diff <that commit> -- workers/site/net* wrangler.relay*`.
// It also stops when the relay tests' CI run failed on this commit.
// Always with the config's own vars: test settings belong to `wrangler dev` (npm run dev:relay:test).
import { execFileSync } from 'node:child_process';

const TARGETS = {
  staging: { config: 'wrangler.relay.staging.jsonc', host: 'staging.mzpico.com' },
  production: { config: 'wrangler.relay.jsonc', host: 'mzpico.com' },
};
const [which, ...rest] = process.argv.slice(2);
const target = TARGETS[which];
if (!target || rest.some((a) => a !== '--force')) {
  console.error('usage: node scripts/deploy-relay.mjs staging|production [--force]');
  process.exit(2);
}
const force = rest.includes('--force');

// a browser's User-Agent: robots get an empty list (net-registry.js netRooms)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
let busy = null;
try {
  const r = await fetch(`https://${target.host}/net/rooms`, { headers: { 'User-Agent': UA } });
  const { rooms } = await r.json();
  busy = rooms.filter((x) => x.players > 0);
  for (const x of rooms) console.log(`  ${x.code} ${x.state} ${x.players}P build ${x.build} ${(x.names ?? []).join(' ')}`);
} catch (err) {
  console.error(`${target.host}/net/rooms: ${err}`);
}
if (busy === null && !force) { console.error('the rooms could not be read: not deploying (--force to deploy anyway)'); process.exit(1); }
if (busy?.length && !force) {
  console.error(`${busy.length} room(s) with players (${busy.map((x) => x.code).join(' ')}): not deploying, try again later (--force to drop them)`);
  process.exit(1);
}
// The relay tests' CI run (.github/workflows/relay.yml) on this commit: a failed one stops the deploy. None
// (gh missing, the commit not pushed, or no relay file changed in it) is only a warning.
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let ci = '';
try {
  ci = execFileSync('gh', ['api', `repos/MZPico/mz-catalog/commits/${sha}/check-runs`, '--jq',
    '[.check_runs[] | select(.name | startswith("relay tests")) | .conclusion // .status] | join(" ")'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch { /* no gh, or offline */ }
if (!ci) console.warn(`no relay tests run found for ${sha.slice(0, 7)} (see .github/workflows/relay.yml)`);
else console.log(`relay tests on ${sha.slice(0, 7)}: ${ci}`);
if (ci && !ci.split(' ').includes('success') && !force) {
  console.error('the relay tests did not pass on this commit: not deploying (--force to deploy anyway)');
  process.exit(1);
}
const commit = sha.slice(0, 7);
const dirty = execFileSync('git', ['status', '--porcelain', '--', 'workers/site', 'wrangler.relay.jsonc', 'wrangler.relay.staging.jsonc'], { encoding: 'utf8' }).trim();
execFileSync('npx', ['wrangler', 'deploy', '-c', target.config, '--message', `${commit}${dirty ? ' (with local changes)' : ''}`], { stdio: 'inherit' });
