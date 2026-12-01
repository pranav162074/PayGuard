import { Redis } from "ioredis";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { createLogger } from "../src/logger.js";
import type { PaymentIntent } from "../src/payments/models.js";
import { assessPayment, normalizeIp, type RiskDeps } from "../src/risk/engine.js";
import type { RiskDecision } from "../src/risk/models.js";
import { combine, evaluate, rulesSchema, type Features } from "../src/risk/rules.js";
import { FakeRazorpay } from "./fakeRazorpay.js";
import { addMember, bearer, signup, startTestApp, type TestApp } from "./helpers.js";

const KEYS = { keyId: "rzp_test_Fake1234", keySecret: "fake_key_secret_123" };
const DEVICE = "dev_0123456789abcdef";

let t: TestApp;
let rzp: FakeRazorpay;
let started = false;

afterEach(async () => {
  if (started) await t.close();
  started = false;
});

async function start(): Promise<void> {
  rzp = new FakeRazorpay(KEYS.keyId, KEYS.keySecret);
  t = await startTestApp({
    razorpayFetch: rzp.fetch,
    config: {
      razorpay: {
        test: KEYS,
        webhookSecret: null,
        live: null,
        apiUrl: "https://api.razorpay.test/v1",
      },
    },
  });
  started = true;
}

async function merchant() {
  const owner = await signup(t.app, { businessName: "Chai Point" });
  const created = await request(t.app)
    .post("/v1/api-keys")
    .set(bearer(owner.accessToken))
    .send({ name: "server", mode: "test" });
  return { owner, key: created.body.key as string };
}

async function intent(key: string, amount = 50_000, email: string | null = "asha@example.com") {
  const res = await request(t.app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount, ...(email ? { customer: { email } } : {}) });
  expect(res.status).toBe(201);
  return res.body as { id: string; client_secret: string };
}

/** A simulated payment from a customer at `ip` on `device`. */
// A public address (an Indian mobile network): documentation ranges count as private
function pay(key: string, id: string, ip = "49.36.12.7", device: string | null = DEVICE) {
  return request(t.app)
    .post(`/v1/payment_intents/${id}/test_actions`)
    .set(bearer(key))
    .send({
      outcome: "succeed",
      customer_context: { ip, ...(device ? { device_id: device } : {}) },
    });
}

async function payNew(
  key: string,
  opts: { amount?: number; email?: string | null; ip?: string; device?: string | null } = {},
) {
  const created = await intent(
    key,
    opts.amount,
    opts.email === undefined ? "asha@example.com" : opts.email,
  );
  return pay(key, created.id, opts.ip, opts.device === undefined ? DEVICE : opts.device);
}

const decisions = () =>
  t.app.locals.models.RiskDecision.find().sort({ createdAt: 1 }).lean<RiskDecision[]>();

function riskDeps(redis = t.redis): RiskDeps {
  return { config: t.config, logger: createLogger("silent"), models: t.app.locals.models, redis };
}

describe("deciding", () => {
  it("allows an ordinary payment, and saves why with every feature", async () => {
    await start();
    const { key } = await merchant();

    const res = await payNew(key);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "succeeded", risk: { decision: "allow" } });
    const [saved] = await decisions();
    expect(saved).toMatchObject({
      decision: "allow",
      reasons: [],
      degraded: false,
      engineVersion: "rules+model-1",
      context: { ip: "49.36.12.7", deviceId: DEVICE },
    });
    expect(saved?.features).toMatchObject({
      amount: 50_000,
      "velocity.ip.10m": 1,
      "velocity.email.24h": 1,
      "distinct.emails_per_device.24h": 1,
      new_device_for_email: true,
      "customer.successful_payments": 0,
      email_domain: "example.com",
      disposable_email: false,
      ip_private: false,
    });
    // Timed, and recorded. How fast is measured over many decisions in "decides in well
    // under 50 ms": a single cold first decision (new connections, scripts loading) isn't
    expect(saved?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("blocks card testing: many attempts from one IP", async () => {
    await start();
    const { key } = await merchant();

    const results = [];
    for (let i = 0; i < 11; i++) {
      results.push(
        await payNew(key, { email: `buyer${i}@example.com`, device: `device-${i}-abcdef` }),
      );
    }

    expect(results.slice(0, 9).map((r) => r.status)).toEqual(Array(9).fill(200));
    expect(results[9]?.status).toBe(402);
    expect(results[9]?.body.error).toEqual({
      code: "payment_blocked",
      message:
        "This payment can't be completed. If you think this is a mistake, contact the merchant.",
    });
    // The customer isn't told which rule caught them; the merchant can see it
    expect(JSON.stringify(results[9]?.body)).not.toContain("card");
    const blocked = (await decisions()).filter((d) => d.decision === "block");
    expect(blocked[0]?.reasons.map((r) => r.rule)).toEqual(["builtin-card-testing-ip"]);
    expect(blocked[0]?.reasons[0]?.values).toEqual({ "velocity.ip.10m": 10 });
  });

  it("blocks one device paying as many customers", async () => {
    await start();
    const { key } = await merchant();
    const statuses = [];
    for (const name of ["a", "b", "c", "d"]) {
      statuses.push(
        (
          await payNew(key, {
            email: `${name}@example.com`,
            ip: `198.51.100.${name.charCodeAt(0)}`,
          })
        ).status,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 402]);
    const last = (await decisions()).at(-1);
    expect(last?.reasons.map((r) => r.rule)).toEqual(["builtin-device-many-emails"]);
  });

  it("sends a large first payment to review, and trusts a returning customer", async () => {
    await start();
    const { key } = await merchant();

    const first = await payNew(key, { amount: 6_000_000, email: "big@example.com" });
    const again = await payNew(key, { amount: 6_000_000, email: "big@example.com" });

    expect(first.body.risk.decision).toBe("review");
    // Review doesn't stop the payment: a person checks it afterwards (#12)
    expect(first.body.status).toBe("succeeded");
    expect(again.body.risk.decision).toBe("allow");
    const [, second] = await decisions();
    expect(second?.features).toMatchObject({ "customer.successful_payments": 1 });
  });

  it("flags amounts that are unusual for the merchant", async () => {
    await start();
    const { key } = await merchant();
    const deps = riskDeps();
    // A history of ₹400–600 payments
    for (let i = 0; i < 30; i++) {
      const created = await intent(key, 40_000 + ((i * 7919) % 20_000), `c${i}@example.com`);
      const doc = await t.app.locals.models.PaymentIntent.findById(
        created.id,
      ).lean<PaymentIntent>();
      await assessPayment(deps, doc as PaymentIntent, {
        ip: `203.0.113.${i}`,
        deviceId: `device-${i}-history`,
        userAgent: null,
      });
    }
    await new Promise((r) => setTimeout(r, 50)); // outcomes are recorded after the response

    const odd = await payNew(key, {
      amount: 2_000_000,
      email: "new@example.com",
      ip: "192.0.2.200",
      device: "device-odd-123",
    });

    expect(odd.body.risk.decision).toBe("review");
    const last = (await decisions()).at(-1);
    expect(last?.reasons.map((r) => r.rule)).toEqual(["builtin-amount-anomaly"]);
    expect(last?.features as Features).toMatchObject({ amount_zscore: expect.any(Number) });
    expect((last?.features as Features).amount_zscore).toBeGreaterThan(3);
  });

  it("reviews when velocity data is unavailable, instead of failing the payment", async () => {
    await start();
    const { key } = await merchant();
    const down = new Redis("redis://127.0.0.1:1", {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    });
    down.on("error", () => undefined);
    const created = await intent(key);
    const doc = await t.app.locals.models.PaymentIntent.findById(created.id).lean<PaymentIntent>();

    const result = await assessPayment(riskDeps(down), doc as PaymentIntent, {
      ip: "203.0.113.9",
      deviceId: DEVICE,
      userAgent: null,
    });
    down.disconnect();

    expect(result).toMatchObject({ decision: "review", degraded: true });
    expect(result.reasons.map((r) => r.rule)).toEqual(["engine-degraded"]);
    expect(result.latencyMs).toBeLessThan(100);
  });

  it("decides in well under 50 ms", async () => {
    await start();
    const { key } = await merchant();
    const deps = riskDeps();
    const latencies: number[] = [];
    for (let i = 0; i < 100; i++) {
      const created = await intent(key, 50_000, `p${i % 25}@example.com`);
      const doc = await t.app.locals.models.PaymentIntent.findById(
        created.id,
      ).lean<PaymentIntent>();
      const started = performance.now();
      await assessPayment(deps, doc as PaymentIntent, {
        ip: `203.0.113.${i % 50}`,
        deviceId: `device-${i % 30}-perf`,
        userAgent: "test",
      });
      latencies.push(performance.now() - started);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? Infinity;
    // Including saving the decision and updating the payment
    expect(p95).toBeLessThan(50);
  });
});

describe("checkout", () => {
  it("decides before Razorpay sees the attempt, once per attempt", async () => {
    await start();
    const { owner, key } = await merchant();
    await request(t.app)
      .post("/v1/risk/lists")
      .set(bearer(owner.accessToken))
      .send({ list: "block", type: "email", value: "Fraud@Example.com", reason: "chargebacks" });
    const ok = await intent(key, 50_000, "asha@example.com");
    const bad = await intent(key, 50_000, "fraud@example.com");

    const open = (id: string, secret: string) =>
      request(t.app)
        .get(`/v1/checkout/${id}`)
        .query({ client_secret: secret })
        .set("X-PayGuard-Device", DEVICE)
        .set("X-Forwarded-For", "203.0.113.50");
    const first = await open(ok.id, ok.client_secret);
    const refresh = await open(ok.id, ok.client_secret);
    const blocked = await open(bad.id, bad.client_secret);

    expect(first.status).toBe(200);
    expect(first.body.razorpay.order_id).toEqual(expect.any(String));
    expect(refresh.status).toBe(200);
    expect(blocked.status).toBe(402);
    // One decision for the refreshed page; no order for the blocked one
    const saved = await decisions();
    expect(saved.map((d) => [d.paymentIntentId, d.decision])).toEqual([
      [ok.id, "allow"],
      [bad.id, "block"],
    ]);
    expect(saved[0]?.context?.deviceId).toBe(DEVICE);
    expect(rzp.orders.size).toBe(1);
    expect(saved[1]?.reasons[0]).toMatchObject({ rule: "list-block-email", source: "list" });
  });
});

describe("lists and merchant rules", () => {
  it("blocks and allows by list, with normalization, ranges and expiry", async () => {
    await start();
    const { owner, key } = await merchant();
    const add = (body: object) =>
      request(t.app).post("/v1/risk/lists").set(bearer(owner.accessToken)).send(body);

    const range = await add({ list: "block", type: "ip_range", value: "198.51.100.0/24" });
    const dup = await add({ list: "block", type: "ip_range", value: "198.51.100.0/24" });
    const badCidr = await add({ list: "block", type: "ip_range", value: "10.0.0.0/2" });
    const vip = await add({ list: "allow", type: "email", value: "VIP@Example.com" });
    await add({
      list: "block",
      type: "email",
      value: "expired@example.com",
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });

    const fromRange = await payNew(key, { ip: "198.51.100.77", email: "x@example.com" });
    const vipBig = await payNew(key, {
      email: "vip@example.com",
      amount: 9_000_000,
      ip: "192.0.2.1",
    });
    const expired = await payNew(key, {
      email: "expired@example.com",
      ip: "192.0.2.2",
      device: "device-expired-1",
    });

    expect(range.status).toBe(201);
    expect(dup.status).toBe(409);
    expect(badCidr.status).toBe(422);
    expect(vip.body.value).toBe("vip@example.com");
    expect(fromRange.status).toBe(402);
    // Allow-listed: the large-first-payment review doesn't apply
    expect(vipBig.body.risk.decision).toBe("allow");
    expect(expired.status).toBe(200);
    const removed = await request(t.app)
      .delete(`/v1/risk/lists/${range.body.id}`)
      .set(bearer(owner.accessToken));
    expect(removed.status).toBe(204);
    expect(
      (await payNew(key, { ip: "198.51.100.78", email: "y@example.com", device: "device-after-1" }))
        .status,
    ).toBe(200);
  });

  it("lets merchants write rules, validated when saved, versioned, and tried before saving", async () => {
    await start();
    const { owner, key } = await merchant();
    const analyst = await addMember(t.app, owner, "analyst");
    const put = (body: object, token = owner.accessToken) =>
      request(t.app).put("/v1/risk/rules").set(bearer(token)).send(body);
    const domainRule = {
      id: "block-evil-domain",
      name: "Known bad domain",
      action: "block",
      when: { all: [{ field: "email_domain", op: "in", value: ["evil.test"] }] },
    };

    const unknownField = await put({
      version: 0,
      rules: [{ ...domainRule, when: { all: [{ field: "bogus", op: "==", value: 1 }] } }],
    });
    const wrongType = await put({
      version: 0,
      rules: [{ ...domainRule, when: { all: [{ field: "amount", op: ">", value: "big" }] } }],
    });
    const reserved = await put({ version: 0, rules: [{ ...domainRule, id: "builtin-mine" }] });
    const byAnalyst = await put({ version: 0, rules: [domainRule] }, analyst.accessToken);
    const saved = await put({
      version: 0,
      rules: [domainRule],
      disabled_builtins: ["builtin-big-first-payment"],
    });
    const stale = await put({ version: 0, rules: [] });

    expect(unknownField.status).toBe(422);
    expect(wrongType.status).toBe(422);
    expect(reserved.status).toBe(422);
    expect(byAnalyst.status).toBe(403);
    expect(saved.body).toMatchObject({
      version: 1,
      disabled_builtins: ["builtin-big-first-payment"],
    });
    expect(stale.status).toBe(409);

    const evil = await payNew(key, { email: "m@evil.test" });
    const bigNew = await payNew(key, {
      email: "new@example.com",
      amount: 6_000_000,
      ip: "192.0.2.9",
      device: "device-big-1",
    });
    expect(evil.status).toBe(402);
    expect(bigNew.body.risk.decision).toBe("allow"); // that built-in was turned off
    const evilDecision = (await decisions()).find((d) => d.decision === "block");
    expect(evilDecision).toMatchObject({
      rulesVersion: 1,
      reasons: [expect.objectContaining({ source: "merchant" })],
    });

    const tried = await request(t.app)
      .post("/v1/risk/rules/test")
      .set(bearer(analyst.accessToken))
      .send({ features: { "velocity.ip.10m": 12, email_domain: "fine.test" } });
    expect(tried.body).toMatchObject({
      decision: "block",
      reasons: [expect.objectContaining({ rule: "builtin-card-testing-ip" })],
    });
    const listed = await request(t.app).get("/v1/risk/rules").set(bearer(analyst.accessToken));
    expect(
      listed.body.builtin.find((r: { id: string }) => r.id === "builtin-big-first-payment").enabled,
    ).toBe(false);
    expect(listed.body.features.length).toBeGreaterThan(15);
    const viaKey = await request(t.app).get("/v1/risk/rules").set(bearer(key));
    expect(viaKey.status).toBe(403);
    const reviewQueue = await request(t.app)
      .get("/v1/risk/decisions?decision=block")
      .set(bearer(analyst.accessToken));
    expect(reviewQueue.body.data).toHaveLength(1);
  });
});

describe("the rule language", () => {
  it("combines: block beats everything, an allow rule can waive a review but not a block", () => {
    const r = (
      action: "allow" | "review" | "block",
      source: "builtin" | "merchant" = "builtin",
    ) => ({ rule: action, name: action, action, source, values: {} });
    expect(combine([])).toBe("allow");
    expect(combine([r("review")])).toBe("review");
    expect(combine([r("review"), r("allow", "merchant")])).toBe("allow");
    expect(combine([r("block"), r("allow", "merchant")])).toBe("block");
    expect(rulesSchema.safeParse([{ id: "x", name: "x", action: "block", when: {} }]).success).toBe(
      false,
    );
  });

  it("never matches on a feature it couldn't compute", () => {
    const features = { "velocity.ip.10m": null } as unknown as Features;
    expect(evaluate(features, [])).toEqual([]);
    expect(normalizeIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeIp("not-an-ip")).toBeNull();
  });
});
