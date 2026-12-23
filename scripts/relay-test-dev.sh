#!/bin/sh
# The relay's Worker under `wrangler dev` with the test settings, for BomberNet's protocol tests
# (relay/test_relay.py, relay/test_rooms.py; BomberNet #116):
#   npm run dev:relay:test -- <BomberNet checkout> [port]       (default port 8787)
# then, in the BomberNet checkout:
#   python3 relay/test_relay.py ws://127.0.0.1:8787/net
#   python3 relay/test_rooms.py ws://127.0.0.1:8787/net
# The settings are test_rooms.py's SETTINGS (read from the file, so they follow it), with
# RELAY_TEST_EVICT=1 (the eviction hooks) and RELAY_TEST_XFF=1 (X-Forwarded-For believed: the
# failed-join limit's addresses) and a test STATS_SALT (the limiter's key). Local only: a local D1 (the schema applied fresh) in a scratch
# directory, removed on exit; nothing reaches Cloudflare. Never deploy with these vars.
set -eu
BN=${1:?usage: relay-test-dev.sh <BomberNet checkout> [port]}
PORT=${2:-8787}
WRANGLER=${WRANGLER:-npx --yes wrangler@4.177.0}
cd "$(dirname "$0")/.."
STATE=$(mktemp -d)
trap 'rm -rf "$STATE"' EXIT
trap 'exit 143' TERM INT
VARS=$(python3 -I - "$BN/relay/test_rooms.py" <<'PY'
import ast, sys
tree = ast.parse(open(sys.argv[1]).read())
# SETTINGS and the constants it uses (GAME, BUILD = ...; "RELAY_PERMANENT_BUILD": str(BUILD))
want = [n for n in tree.body if isinstance(n, ast.Assign) and any(
    getattr(t, "id", None) in ("SETTINGS", "GAME") or isinstance(t, ast.Tuple) and any(getattr(e, "id", None) == "BUILD" for e in t.elts)
    for t in n.targets)]
ns = {"__builtins__": {"str": str}}
exec(compile(ast.Module(body=want, type_ignores=[]), sys.argv[1], "exec"), ns)
if "SETTINGS" not in ns:
    sys.exit("no SETTINGS in " + sys.argv[1])
# the Worker's own #117 limits that relay.py lacks, out of the way (unless SETTINGS says otherwise): the
# tests create far more than RELAY_CREATES (10) rooms from one address in RELAY_CREATE_WINDOW_S, and
# t_paced sends 900 inputs at once, past RELAY_MSG_BURST (600: closed 1008 "too many messages")
settings = {"RELAY_CREATES": "100000", "RELAY_MSG_RATE": "100000", "RELAY_MSG_BURST": "100000", **ns["SETTINGS"]}
# STATS_SALT: a secret when deployed; here a test value, without which the limiter and the removal
# block key nothing (net-registry.js netKey) and t_join_limit, t_remove... cannot pass
settings.update(RELAY_TEST_EVICT="1", RELAY_TEST_XFF="1", STATS_SALT="relay-test")
print(" ".join(f"--var {k}:{v}" for k, v in settings.items()))
PY
)
$WRANGLER d1 execute STATS --local --persist-to "$STATE" -c wrangler.relay.jsonc --file workers/site/schema.sql > "$STATE/schema.log" 2>&1 \
  || { cat "$STATE/schema.log"; exit 1; }
# (no exec: the trap removes the state when wrangler ends)
# shellcheck disable=SC2086
$WRANGLER dev -c wrangler.relay.jsonc --local --persist-to "$STATE" --ip 127.0.0.1 --port "$PORT" $VARS
