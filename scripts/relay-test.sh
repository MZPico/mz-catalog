#!/bin/sh
# BomberNet's relay tests against this repo's relay Worker under `wrangler dev` (BomberNet #116; the CI
# job relay-tests in .github/workflows/relay.yml):
#   sh scripts/relay-test.sh <BomberNet checkout> [python]
# Starts scripts/relay-test-dev.sh on 127.0.0.1:8787, runs relay/test_relay.py and relay/test_rooms.py
# against ws://127.0.0.1:8787/net, stops it. Exit status: the tests' failures (0: all passed).
# The Worker's log is in $RELAY_DEV_LOG (default $TMPDIR/relay-dev.log).
set -u
BN=${1:?usage: relay-test.sh <BomberNet checkout> [python]}
PY=${2:-python3}
cd "$(dirname "$0")/.."
LOG=${RELAY_DEV_LOG:-${TMPDIR:-/tmp}/relay-dev.log}
mkdir -p "$(dirname "$LOG")"
# a relay left running there would be tested instead, with whatever settings it has
if curl -s -o /dev/null http://127.0.0.1:8787/; then echo "127.0.0.1:8787 is taken: stop what runs there first"; exit 98; fi
setsid sh scripts/relay-test-dev.sh "$BN" 8787 > "$LOG" 2>&1 &   # (its own process group: stopped as one)
DEV=$!
stop() { kill -TERM -"$DEV" 2>/dev/null; wait "$DEV" 2>/dev/null; }   # (dash's kill takes no "--")
trap stop EXIT
up=0
for i in $(seq 240); do
  if curl -s -o /dev/null -A Mozilla/5.0 http://127.0.0.1:8787/net/rooms; then up=1; break; fi
  kill -0 "$DEV" 2>/dev/null || break
  sleep 0.5
done
[ "$up" = 1 ] || { echo "the relay did not start"; tail -40 "$LOG"; exit 99; }
fails=0
"$PY" "$BN/relay/test_relay.py" ws://127.0.0.1:8787/net || fails=$((fails + $?))
"$PY" "$BN/relay/test_rooms.py" ws://127.0.0.1:8787/net || fails=$((fails + $?))
echo "relay tests against the Worker: $fails failure(s)"
exit "$fails"
