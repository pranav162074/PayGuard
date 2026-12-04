/**
 * Prometheus metrics. Counters and histograms are process-wide (one set, however many apps a
 * test starts); gauges that read the database or the queues are per app, computed when
 * Prometheus scrapes. Every name here is checked to exist by the tests that read the alert
 * rules and the Grafana dashboard, so neither can point at a metric that isn't there.
 *
 * Labels are kept to small, fixed sets (a route's template, never its URL; a status class,
 * never a merchant), so the number of series stays bounded.
 */
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

import { activeIds } from "./tracing.js";

// OpenMetrics, so latency samples can carry exemplars: the trace id of one request in that
// bucket, which Grafana links to the trace
export type OpenMetrics = typeof Registry.OPENMETRICS_CONTENT_TYPE;
export const registry = new Registry<OpenMetrics>();
registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);
collectDefaultMetrics({ register: registry, prefix: "payguard_" });

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export const httpDuration = new Histogram({
  name: "payguard_http_request_duration_seconds",
  help: "API requests, by route template and status code",
  labelNames: ["method", "route", "status"] as const,
  buckets: SECONDS,
  enableExemplars: true,
  registers: [registry],
});

export const payments = new Counter({
  name: "payguard_payments_total",
  help: "Payment intents reaching a status: created, processing, succeeded, failed, canceled",
  labelNames: ["mode", "status"] as const,
  registers: [registry],
});

export const riskDuration = new Histogram({
  name: "payguard_risk_decision_duration_seconds",
  help: "Time to decide on a payment attempt (rules, velocity, model)",
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
  enableExemplars: true,
  registers: [registry],
});

export const riskDecisions = new Counter({
  name: "payguard_risk_decisions_total",
  help: "Risk decisions, by outcome; degraded: taken without velocity data",
  labelNames: ["decision", "degraded"] as const,
  registers: [registry],
});

export const webhookDeliveries = new Counter({
  name: "payguard_webhook_deliveries_total",
  help: "Webhook delivery attempts, by outcome: succeeded, retry, dead, skipped",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const webhookLag = new Histogram({
  name: "payguard_webhook_delivery_lag_seconds",
  help: "From the event happening to the merchant's server accepting it (retries included)",
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600],
  enableExemplars: true,
  registers: [registry],
});

export const webhookAttemptDuration = new Histogram({
  name: "payguard_webhook_attempt_duration_seconds",
  help: "How long merchants' servers take to answer one delivery attempt",
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const gatewayRequests = new Histogram({
  name: "payguard_gateway_request_duration_seconds",
  help: "Calls to Razorpay, by operation and outcome (ok, error: Razorpay said no, unavailable)",
  labelNames: ["operation", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const reconciliationRuns = new Counter({
  name: "payguard_reconciliation_runs_total",
  help: "Nightly reconciliation runs, by outcome",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const aiRequests = new Counter({
  name: "payguard_ai_requests_total",
  help: "Calls to the AI analyst's model, by outcome (ok, or unavailable: no answer, or a bad one)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const aiCost = new Counter({
  name: "payguard_ai_cost_usd_total",
  help: "Estimated spend on the AI analyst's model, from token counts and AI_*_USD_PER_MTOK",
  registers: [registry],
});

export const analyticsFlush = new Gauge({
  name: "payguard_analytics_last_recompute_timestamp_seconds",
  help: "When the change stream last recomputed daily totals (unix time)",
  registers: [registry],
});

/** Status codes as classes (2xx, 4xx...) keep the label set small; 404 and 429 stay exact */
export function statusLabel(status: number): string {
  return status === 404 || status === 429 ? String(status) : `${Math.floor(status / 100)}xx`;
}

/** Observes with the current trace as the exemplar, when there is one */
export function observeWithTrace<T extends string>(
  histogram: Histogram<T>,
  seconds: number,
  labels: Partial<Record<T, string>> = {},
): void {
  const ids = activeIds();
  if (ids) {
    // prom-client types exemplar labels as the metric's own label names; any name is valid
    const exemplarLabels = { trace_id: ids.traceId } as Partial<Record<T, string>>;
    histogram.observe({ labels, value: seconds, exemplarLabels });
  } else {
    histogram.observe(labels, seconds);
  }
}

/** Times an async call into a histogram */
export async function timed<T, L extends string>(
  histogram: Histogram<L>,
  labels: (result: { ok: boolean; error?: unknown }) => Partial<Record<L, string>>,
  fn: () => Promise<T>,
): Promise<T> {
  const start = process.hrtime.bigint();
  const seconds = () => Number(process.hrtime.bigint() - start) / 1e9;
  try {
    const result = await fn();
    histogram.observe(labels({ ok: true }), seconds());
    return result;
  } catch (error) {
    histogram.observe(labels({ ok: false, error }), seconds());
    throw error;
  }
}
