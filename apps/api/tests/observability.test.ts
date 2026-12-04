import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import type { Worker } from "bullmq";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import type { Config } from "../src/config.js";
import { dispatchEvents } from "../src/webhooks/delivery.js";
import { startWebhookWorker } from "../src/webhooks/queue.js";
import {
  bearer,
  memoryLogger,
  signup,
  spans,
  startTestApp,
  testConfig,
  type TestApp,
} from "./helpers.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const METRICS_TOKEN = "metrics-token-for-tests-0123456789";

let t: TestApp | null = null;
let worker: Worker | null = null;
let receiver: Server | null = null;

afterEach(async () => {
  await worker?.close();
  worker = null;
  if (receiver) {
    receiver.close();
    await once(receiver, "close");
  }
  receiver = null;
  await t?.close();
  t = null;
});

async function start(
  observability: Partial<Config["observability"]> = {},
  extra: Parameters<typeof startTestApp>[0] = {},
) {
  const base = testConfig();
  t = await startTestApp({
    ...extra,
    config: {
      ...extra.config,
      observability: { ...base.observability, ...observability },
      webhooks: {
        ...base.webhooks,
        allowPrivateUrls: true, // the receiver is on 127.0.0.1
        retryBaseMs: 20,
        retryMaxMs: 50,
        dispatchIntervalMs: 0, // dispatched by hand
      },
    },
  });
  return t;
}

async function merchant(app: TestApp["app"]) {
  const owner = await signup(app, { businessName: "Chai Point" });
  const key = (
    await request(app)
      .post("/v1/api-keys")
      .set(bearer(owner.accessToken))
      .send({ name: "server", mode: "test" })
  ).body.key as string;
  return { owner, key };
}

async function paid(app: TestApp["app"], key: string): Promise<string> {
  const created = await request(app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount: 25_000 })
    .expect(201);
  await request(app)
    .post(`/v1/payment_intents/${created.body.id}/test_actions`)
    .set(bearer(key))
    .send({
      outcome: "succeed",
      customer_context: { ip: "49.36.12.7", device_id: "dev_obs_0000001" },
    })
    .expect(200);
  return created.body.id as string;
}

function scrape(app: TestApp["app"], token?: string) {
  const req = request(app).get("/metrics");
  return token ? req.set("Authorization", `Bearer ${token}`) : req;
}

/** A sample's value from the exposition text: name{labels} value */
function sample(body: string, name: string, labels: Record<string, string> = {}): number {
  const want = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  for (const line of body.split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (!want.every((w) => line.includes(w))) continue;
    return Number(line.split(" ")[1]);
  }
  return Number.NaN;
}

async function waitFor<T>(check: () => T | null | undefined | false, ms = 8000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("/metrics", () => {
  it("is open in development and test, needs its token when one is set, and is off in production", async () => {
    const open = await start();
    await scrape(open.app).expect(200);
    await open.close();
    t = null;

    const guarded = await start({ metricsToken: METRICS_TOKEN, metricsEnabled: true });
    const refused = await scrape(guarded.app).expect(401);
    expect(refused.headers["www-authenticate"]).toMatch(/Bearer/);
    await scrape(guarded.app, "wrong-token-of-the-same-length-000").expect(401);
    const ok = await scrape(guarded.app, METRICS_TOKEN).expect(200);
    expect(ok.headers["content-type"]).toMatch(/openmetrics/);
    expect(ok.text.trimEnd().endsWith("# EOF")).toBe(true);
    // One document: the process metrics' end marker is gone, the app gauges' is last
    expect(ok.text.match(/# EOF/g)).toHaveLength(1);
    await guarded.close();
    t = null;

    const production = await start({ metricsToken: null, metricsEnabled: false });
    await scrape(production.app).expect(404);
  });

  it("labels requests by route template and status class, never by id", async () => {
    const { app } = await start();
    const { key } = await merchant(app);
    const id = await paid(app, key);
    await request(app).get(`/v1/payment_intents/${id}`).set(bearer(key)).expect(200);
    await request(app).get("/v1/payment_intents/pi_doesnotexist").set(bearer(key)).expect(404);
    await request(app).get("/no/such/route").expect(404);

    const body = (await scrape(app)).text;
    expect(body).not.toContain(id);
    const count = (route: string, status: string) =>
      sample(body, "payguard_http_request_duration_seconds_count", {
        method: "GET",
        route,
        status,
      });
    expect(count("/v1/payment_intents/:id", "2xx")).toBeGreaterThanOrEqual(1);
    expect(count("/v1/payment_intents/:id", "404")).toBeGreaterThanOrEqual(1);
    expect(count("unmatched", "404")).toBeGreaterThanOrEqual(1);
    // A latency sample carries the trace of a request as its exemplar
    expect(body).toMatch(
      /payguard_http_request_duration_seconds_bucket\{[^}]*\} \d+ # \{trace_id="[0-9a-f]{32}"\}/,
    );
  });

  it("counts payments and risk decisions, and reports the backlog", async () => {
    const { app } = await start();
    const before = (await scrape(app)).text;
    const succeeded = (b: string) =>
      sample(b, "payguard_payments_total", { mode: "test", status: "succeeded" });
    const allowed = (b: string) =>
      sample(b, "payguard_risk_decisions_total", { decision: "allow", degraded: "false" });
    const { key } = await merchant(app);
    await paid(app, key);
    const after = (await scrape(app)).text;

    expect((succeeded(after) || 0) - (succeeded(before) || 0)).toBe(1);
    expect((allowed(after) || 0) - (allowed(before) || 0)).toBe(1);
    expect(sample(after, "payguard_risk_decision_duration_seconds_count")).toBeGreaterThan(0);
    // Two events (created, succeeded) wait in the outbox until a dispatcher runs
    expect(sample(after, "payguard_outbox_pending_events")).toBe(2);
    expect(sample(after, "payguard_outbox_oldest_pending_seconds")).toBeGreaterThanOrEqual(0);
    expect(sample(after, "payguard_webhook_queue_jobs", { state: "waiting" })).toBe(0);
    expect(sample(after, "payguard_risk_reviews_open")).toBe(0);
    expect(sample(after, "payguard_reconciliation_open_mismatches")).toBe(0);
    expect(after).toContain("payguard_nodejs_eventloop_lag_p99_seconds");
  });
});

describe("traces", () => {
  it("follow a payment from the API request through the queue to the merchant's webhook", async () => {
    const { app } = await start();
    const { owner, key } = await merchant(app);
    // The merchant's server
    const received: IncomingHttpHeaders[] = [];
    receiver = createServer((req, res) => {
      received.push(req.headers);
      req.resume();
      req.on("end", () => res.end("ok"));
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks`;
    await request(app)
      .post("/v1/webhook_endpoints")
      .set(bearer(owner.accessToken))
      .send({ url, enabled_events: ["payment_intent.succeeded"] })
      .expect(201);
    worker = startWebhookWorker(app.locals.webhooks);

    spans.reset();
    await paid(app, key);
    await dispatchEvents(app.locals.webhooks);
    await waitFor(() => received.length === 1);
    const REQUEST = "POST /v1/payment_intents/:id/test_actions";
    const ancestry = (s: ReadableSpan, byId: Map<string, ReadableSpan>): string[] => {
      const names: string[] = [];
      for (
        let p = s.parentSpanContext && byId.get(s.parentSpanContext.spanId);
        p;
        p = p.parentSpanContext && byId.get(p.parentSpanContext.spanId)
      ) {
        names.push(p.name);
      }
      return names;
    };
    // A parent span ends after its children (the queue's span after the delivery's): wait
    // until every span from the delivery up to the request has been recorded
    const { all, chain } = await waitFor(() => {
      const finished = spans.getFinishedSpans();
      const byId = new Map(finished.map((s) => [s.spanContext().spanId, s]));
      const delivered = finished.find((s) => s.name === "webhook.deliver");
      const names = delivered ? ancestry(delivered, byId) : [];
      return names.at(-1) === REQUEST ? { all: finished, chain: names } : null;
    });

    const requestSpan = all.find((s) => s.name === REQUEST);
    const deliver = all.find((s) => s.name === "webhook.deliver");
    expect(requestSpan).toBeDefined();
    expect(deliver).toBeDefined();
    if (!requestSpan || !deliver) return;

    // One trace, from the request to the delivery, through the dispatcher and the queue
    expect(deliver.spanContext().traceId).toBe(requestSpan.spanContext().traceId);
    expect(chain).toContain("webhook.dispatch");
    expect(chain.some((n) => n.includes("webhook-deliveries"))).toBe(true);
    expect(deliver.attributes["payguard.outcome"]).toBe("succeeded");
    expect(deliver.attributes["http.response.status_code"]).toBe(200);

    // The risk check inside the request is part of it too
    const risk = all.find((s) => s.name === "risk.assess");
    expect(risk?.spanContext().traceId).toBe(requestSpan.spanContext().traceId);
    expect(risk?.attributes["payguard.risk.decision"]).toBe("allow");

    // Our trace ids stay ours: the merchant isn't sent a traceparent
    expect(received[0]?.traceparent).toBeUndefined();

    // And the lag of that delivery is in the histogram
    const body = (await scrape(app)).text;
    expect(sample(body, "payguard_webhook_delivery_lag_seconds_count")).toBeGreaterThan(0);
    expect(
      sample(body, "payguard_webhook_deliveries_total", { outcome: "succeeded" }),
    ).toBeGreaterThan(0);
  });

  it("continue a caller's trace, and put the trace id on log lines", async () => {
    const log = memoryLogger();
    const { app } = await start({}, { logger: log.logger });
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    await request(app)
      .get("/v1/payment_intents")
      .set("traceparent", `00-${traceId}-00f067aa0ba902b7-01`)
      .expect(401);
    const line = log
      .lines()
      .find((l) => (l.req as { url?: string } | undefined)?.url === "/v1/payment_intents");
    expect(line?.trace_id).toBe(traceId);
    expect(line?.span_id).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("alerts and the dashboard", () => {
  // Every metric they use must be one the API exposes: a typo'd alert never fires
  async function exposed(): Promise<Set<string>> {
    const { app } = await start();
    const { key } = await merchant(app);
    await paid(app, key);
    const body = (await scrape(app)).text;
    const names = new Set<string>();
    for (const line of body.split("\n")) {
      const m = /^# (?:TYPE|HELP) (\S+)/.exec(line);
      if (m?.[1]) names.add(m[1]);
    }
    // Counters are exposed as name_total (OpenMetrics names the family without it)
    for (const n of [...names]) names.add(`${n}_total`);
    return names;
  }

  const used = (exprs: string[]) => {
    const out = new Set<string>();
    for (const e of exprs) {
      for (const m of e.matchAll(/\bpayguard_[a-z0-9_]+/g)) {
        out.add(m[0].replace(/_(bucket|count|sum)$/, ""));
      }
    }
    return out;
  };

  it("use only metrics that exist", async () => {
    const names = await exposed();
    const alerts = parseYaml(
      readFileSync(`${ROOT}observability/prometheus/alerts.yml`, "utf8"),
    ) as { groups: { rules: { alert: string; expr: string }[] }[] };
    const alertExprs = alerts.groups.flatMap((g) => g.rules.map((r) => r.expr));
    const dashboard = JSON.parse(
      readFileSync(`${ROOT}observability/grafana/dashboards/payguard.json`, "utf8"),
    ) as { panels: { targets?: { expr: string }[] }[] };
    const panelExprs = dashboard.panels.flatMap((p) => (p.targets ?? []).map((x) => x.expr));

    expect(alertExprs.length).toBeGreaterThan(10);
    expect(panelExprs.length).toBeGreaterThan(20);
    const missing = [...used([...alertExprs, ...panelExprs])].filter((n) => !names.has(n));
    expect(missing).toEqual([]);
  });

  it("give every alert a severity, a summary and a description", () => {
    const alerts = parseYaml(
      readFileSync(`${ROOT}observability/prometheus/alerts.yml`, "utf8"),
    ) as {
      groups: {
        rules: {
          alert: string;
          labels: { severity: string };
          annotations: { summary: string; description: string };
        }[];
      }[];
    };
    for (const rule of alerts.groups.flatMap((g) => g.rules)) {
      expect(["critical", "warning"], rule.alert).toContain(rule.labels.severity);
      expect(rule.annotations.summary, rule.alert).toBeTruthy();
      expect(rule.annotations.description, rule.alert).toBeTruthy();
    }
  });
});
