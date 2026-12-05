#!/bin/bash
# Runs the k6 load test against a running API and records the result in results/<name>.json.
#
#   loadtest/run.sh baseline                 30 payments/s + 60 reads/s over 10 merchants, 2 minutes
#   RATE=40 MERCHANTS=1 DURATION=1m loadtest/run.sh x
#
# The API must allow the load: start it with API_RATE_LIMIT_PER_MINUTE high (the per-key
# limit is 100 a minute by default), SIGNUP_LIMIT_PER_IP high (each run signs up a merchant),
# WEBHOOK_ALLOW_PRIVATE_URLS=true (the receiver is local) and LOG_LEVEL=warn
# (loadtest/RESULTS.md has the exact command). Uses k6 from PATH, or its Docker image.
set -euo pipefail
NAME=${1:?usage: run.sh <name>}
HERE=$(cd "$(dirname "$0")" && pwd)
BASE_URL=${BASE_URL:-http://localhost:4000}
METRICS_TOKEN=${METRICS_TOKEN:-}
WORK=$(mktemp -d)
trap 'kill "$RECEIVER" 2>/dev/null || true; rm -rf "$WORK"' EXIT

scrape() {
  if [[ -n $METRICS_TOKEN ]]; then
    curl -sf -H "Authorization: Bearer $METRICS_TOKEN" "$BASE_URL/metrics"
  else
    curl -sf "$BASE_URL/metrics"
  fi
}

node "$HERE/receiver.mjs" 8099 &
RECEIVER=$!
sleep 1
scrape >"$WORK/before.txt"

args=(run --quiet --summary-export "$WORK/summary.json"
  -e BASE_URL="$BASE_URL" -e RATE="${RATE:-50}" -e DURATION="${DURATION:-2m}"
  -e MERCHANTS="${MERCHANTS:-10}" -e WEBHOOK_URL=http://127.0.0.1:8099/hooks)
status=0
if command -v k6 >/dev/null; then
  k6 "${args[@]}" "$HERE/payments.js" || status=$?
else
  docker run --rm --network host -u "$(id -u)" -v "$HERE:/scripts:ro" -v "$WORK:$WORK" \
    grafana/k6:latest "${args[@]}" /scripts/payments.js || status=$?
fi

# Let the last webhooks land, then read the server's side
sleep 15
scrape >"$WORK/after.txt"
mkdir -p "$HERE/results"
node "$HERE/report.mjs" "$WORK/before.txt" "$WORK/after.txt" "$WORK/summary.json" \
  "$HERE/results/$NAME.json"
echo "received by the merchant's endpoint: $(curl -s localhost:8099)"
exit $status
