// Reads two scrapes of the API's /metrics (before and after a run) and the k6 summary, and
// prints and saves what happened: k6's view (rates, latency) and the server's (fraud-check
// latency, webhook lag, what's still queued).
//
//   node report.mjs before.txt after.txt summary.json results/<name>.json
import { readFileSync, writeFileSync } from "node:fs";

const [beforeFile, afterFile, summaryFile, outFile] = process.argv.slice(2);

function parse(text) {
  const samples = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-z_:]+)(\{[^}]*\})? ([0-9.eE+-]+|NaN|\+Inf)/.exec(line);
    if (!m) continue;
    const labels = Object.fromEntries(
      [...(m[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]),
    );
    samples.push({ name: m[1], labels, value: Number(m[3]) });
  }
  return samples;
}

const before = parse(readFileSync(beforeFile, "utf8"));
const after = parse(readFileSync(afterFile, "utf8"));
const key = (s) => `${s.name}${JSON.stringify(s.labels)}`;
const beforeBy = new Map(before.map((s) => [key(s), s.value]));
const delta = (name, match = {}) =>
  after
    .filter((s) => s.name === name && Object.entries(match).every(([k, v]) => s.labels[k] === v))
    .map((s) => ({ ...s, value: s.value - (beforeBy.get(key(s)) ?? 0) }));

/** A quantile from the change in a histogram's buckets over the run */
function quantile(q, name) {
  const buckets = delta(`${name}_bucket`)
    .map((s) => ({ le: s.labels.le === "+Inf" ? Infinity : Number(s.labels.le), n: s.value }))
    .sort((a, b) => a.le - b.le);
  const total = buckets.at(-1)?.n ?? 0;
  if (!total) return null;
  const rank = q * total;
  let prevLe = 0;
  let prevN = 0;
  for (const b of buckets) {
    if (b.n >= rank) {
      if (b.le === Infinity) return prevLe;
      // Linear within the bucket, as Prometheus's histogram_quantile does
      return prevLe + ((b.le - prevLe) * (rank - prevN)) / Math.max(b.n - prevN, 1);
    }
    prevLe = b.le;
    prevN = b.n;
  }
  return null;
}

const sum = (rows) => rows.reduce((a, s) => a + s.value, 0);
const gauge = (name, match = {}) =>
  sum(
    after.filter(
      (s) => s.name === name && Object.entries(match).every(([k, v]) => s.labels[k] === v),
    ),
  );

const summary = JSON.parse(readFileSync(summaryFile, "utf8"));
const m = summary.metrics;
const dur = (name) => m[`http_req_duration{name:${name}}`];
const ms = (x) => (x == null ? null : Math.round(x * 10) / 10);

const result = {
  at: new Date().toISOString(),
  k6: {
    requests_per_second: ms(m.http_reqs?.rate),
    failed_rate: m.http_req_failed?.value ?? m.http_req_failed?.rate,
    dropped_iterations: m.dropped_iterations?.count ?? 0,
    payments_succeeded: m.payments_succeeded?.count ?? 0,
    payments_blocked: m.payments_blocked?.count ?? 0,
    p95_ms: {
      create: ms(dur("create")?.["p(95)"]),
      pay: ms(dur("pay")?.["p(95)"]),
      list: ms(dur("list")?.["p(95)"]),
      get: ms(dur("get")?.["p(95)"]),
    },
    p50_ms: {
      create: ms(dur("create")?.med),
      pay: ms(dur("pay")?.med),
      list: ms(dur("list")?.med),
      get: ms(dur("get")?.med),
    },
    thresholds_passed: Object.values(m).every((x) =>
      Object.values(x.thresholds ?? {}).every((t) =>
        typeof t === "object" ? t.ok !== false : t !== true,
      ),
    ),
  },
  server: {
    risk_decision_p95_ms: ms(
      (quantile(0.95, "payguard_risk_decision_duration_seconds") ?? 0) * 1000,
    ),
    risk_decision_p99_ms: ms(
      (quantile(0.99, "payguard_risk_decision_duration_seconds") ?? 0) * 1000,
    ),
    webhook_lag_p50_s: ms(quantile(0.5, "payguard_webhook_delivery_lag_seconds")),
    webhook_lag_p95_s: ms(quantile(0.95, "payguard_webhook_delivery_lag_seconds")),
    webhooks_delivered: sum(delta("payguard_webhook_deliveries_total", { outcome: "succeeded" })),
    webhook_queue_waiting_after: gauge("payguard_webhook_queue_jobs", { state: "waiting" }),
    outbox_pending_after: gauge("payguard_outbox_pending_events"),
  },
};
console.log(JSON.stringify(result, null, 2));
if (outFile) writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
