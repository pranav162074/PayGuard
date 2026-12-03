import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { addDays, dayOf, daysFrom, isDay, startOf } from "../src/analytics/days.js";
import { computeDays, ratesOf } from "../src/analytics/pipelines.js";
import { readDays, rebuild, recompute } from "../src/analytics/rollup.js";
import { relevant, startDailyTotals, type DailyTotalsStream } from "../src/analytics/stream.js";
import { createLogger } from "../src/logger.js";
import { addMember, bearer, signup, startTestApp, type Session, type TestApp } from "./helpers.js";

const TZ = "Asia/Kolkata";
let t: TestApp;
let started = false;
let streams: DailyTotalsStream[] = [];

afterEach(async () => {
  await Promise.all(streams.map((s) => s.stop()));
  streams = [];
  if (started) await t.close();
  started = false;
});

const models = () => t.app.locals.models;
let devices = 0;

async function start() {
  t = await startTestApp();
  started = true;
  const owner = await signup(t.app, { businessName: "Chai Point" });
  const key = (
    await request(t.app)
      .post("/v1/api-keys")
      .set(bearer(owner.accessToken))
      .send({ name: "s", mode: "test" })
  ).body.key as string;
  return { owner, key };
}

/** A payment, finished the way asked; returns its id */
async function pay(
  key: string,
  amount: number,
  outcome: "succeed" | "fail" | "open" | "cancel",
  email = "asha@example.com",
) {
  const created = await request(t.app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount, customer: { email } })
    .expect(201);
  const id = created.body.id as string;
  if (outcome === "succeed" || outcome === "fail") {
    devices += 1;
    await request(t.app)
      .post(`/v1/payment_intents/${id}/test_actions`)
      .set(bearer(key))
      .send({
        outcome,
        failure_reason: outcome === "fail" ? "insufficient_funds" : undefined,
        customer_context: {
          ip: "49.36.12.7",
          device_id: `dev_an_${String(devices).padStart(8, "0")}`,
        },
      })
      .expect(200);
  } else if (outcome === "cancel") {
    await request(t.app).post(`/v1/payment_intents/${id}/cancel`).set(bearer(key)).expect(200);
  }
  return id;
}

/** Moves a payment, and its risk decisions, to an instant in the past */
async function backdate(paymentId: string, iso: string) {
  const at = new Date(iso);
  await models().PaymentIntent.collection.updateOne({ _id: paymentId } as never, {
    $set: { createdAt: at },
  });
  await models().RiskDecision.collection.updateMany(
    { paymentIntentId: paymentId },
    { $set: { createdAt: at } },
  );
}

const merchantOf = (s: Session) => s.merchantId;

async function waitFor(check: () => Promise<boolean>, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out");
}

/**
 * Two days of payments, at instants chosen to sit either side of IST midnight:
 * 2026-11-09T19:00Z is 00:30 on the 10th in India, but still the 9th in UTC.
 *  10 Nov: 10,000 and 20,000 succeed, one fails (a refund of 2,000 on the 20,000 one,
 *          made on the 11th)
 *  11 Nov: 5,000 succeeds, one left open, one canceled
 */
async function seed(key: string) {
  const a1 = await pay(key, 10_000, "succeed");
  const a2 = await pay(key, 20_000, "succeed");
  const a3 = await pay(key, 7_000, "fail");
  const b1 = await pay(key, 5_000, "succeed");
  const b2 = await pay(key, 3_000, "open");
  const b3 = await pay(key, 4_000, "cancel");
  await backdate(a1, "2026-11-09T19:00:00Z");
  await backdate(a2, "2026-11-10T08:00:00Z");
  await backdate(a3, "2026-11-10T18:29:00Z"); // 23:59 IST
  await backdate(b1, "2026-11-10T18:31:00Z"); // 00:01 IST on the 11th
  await backdate(b2, "2026-11-11T10:00:00Z");
  await backdate(b3, "2026-11-11T12:00:00Z");
  const refund = await request(t.app)
    .post(`/v1/payment_intents/${a2}/refunds`)
    .set(bearer(key))
    .send({ amount: 2_000 })
    .expect(201);
  await models().Refund.collection.updateOne(
    { _id: refund.body.id },
    {
      $set: { createdAt: new Date("2026-11-11T09:00:00Z") },
    },
  );
  // A reviewer later confirmed the 10,000 payment as fraud
  await models().RiskDecision.collection.updateMany(
    { paymentIntentId: a1 },
    { $set: { label: { value: "fraud", source: "review", note: null, by: null, at: new Date() } } },
  );
  return { a1, a2, a3, b1, b2, b3 };
}

describe("days", () => {
  it("buckets by the zone's calendar day, not UTC's", () => {
    expect(dayOf(new Date("2026-11-09T19:00:00Z"), TZ)).toBe("2026-11-10");
    expect(dayOf(new Date("2026-11-09T18:29:59Z"), TZ)).toBe("2026-11-09");
    expect(startOf("2026-11-10", TZ).toISOString()).toBe("2026-11-09T18:30:00.000Z");
    // A zone with daylight saving: the day it starts begins at 05:00Z, the next at 04:00Z
    expect(startOf("2026-03-08", "America/New_York").toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    expect(startOf("2026-03-09", "America/New_York").toISOString()).toBe(
      "2026-03-09T04:00:00.000Z",
    );
  });

  it("validates and walks dates", () => {
    expect(isDay("2026-02-28")).toBe(true);
    expect(isDay("2026-02-30")).toBe(false);
    expect(isDay("26-2-1")).toBe(false);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysFrom("2026-02-27", "2026-03-01")).toEqual([
      "2026-02-27",
      "2026-02-28",
      "2026-03-01",
    ]);
  });
});

describe("the numbers", () => {
  it("counts payments on their IST day, with refunds and risk on theirs", async () => {
    const { owner, key } = await start();
    await seed(key);
    const scope = { merchantId: merchantOf(owner), mode: "test" as const };
    const days = await computeDays(models(), scope, "2026-11-09", "2026-11-12", TZ);
    expect([...days.keys()]).toEqual(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(days.get("2026-11-09")?.payments.created).toBe(0);

    const tenth = days.get("2026-11-10");
    expect(tenth?.payments).toEqual({
      created: 3,
      succeeded: 2,
      failed: 1,
      canceled: 0,
      open: 0,
      volume: 30_000,
      fees: 600, // 2% of 30,000
    });
    expect(tenth?.refunds).toEqual({ count: 0, amount: 0 });
    // Risk decisions are taken on succeeding: two that day, one later confirmed fraud
    expect(tenth?.risk.decisions).toBe(2);
    expect(tenth?.risk.fraud).toBe(1);

    const eleventh = days.get("2026-11-11");
    expect(eleventh?.payments).toMatchObject({
      created: 3,
      succeeded: 1,
      failed: 0,
      canceled: 1,
      open: 1,
      volume: 5_000,
    });
    expect(eleventh?.refunds).toEqual({ count: 1, amount: 2_000 });

    expect(ratesOf(tenth ?? (null as never))).toMatchObject({
      success_rate: 0.6667,
      conversion_rate: 0.6667,
      fraud_rate: 0.5,
      refund_rate: 0,
    });
  });

  it("serves them over the API, live and from the stored totals, identically", async () => {
    const { owner, key } = await start();
    await seed(key);
    const range = "from=2026-11-09&to=2026-11-12&mode=test";
    const live = await request(t.app)
      .get(`/v1/analytics/daily?${range}&source=live`)
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(live.body.days).toHaveLength(4);
    expect(live.body.totals.payments).toMatchObject({ created: 6, succeeded: 3, volume: 35_000 });
    expect(live.body.totals.success_rate).toBe(0.75); // 3 of 4 finished
    expect(live.body.totals.refund_rate).toBe(0.0571); // 2,000 of 35,000

    // Before anything is stored: zeros, not an error
    const empty = await request(t.app)
      .get(`/v1/analytics/daily?${range}`)
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(empty.body.totals.payments.created).toBe(0);
    expect(empty.body.computed_at).toBeNull();

    await rebuild(models(), TZ, 5, new Date("2026-11-12T12:00:00Z"));
    const stored = await request(t.app)
      .get(`/v1/analytics/daily?${range}`)
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(stored.body.source).toBe("rollup");
    expect(stored.body.days).toEqual(live.body.days);
    expect(stored.body.totals).toEqual(live.body.totals);
  });

  it("recomputing a day twice stores the same thing once", async () => {
    const { owner, key } = await start();
    await seed(key);
    const k = `${merchantOf(owner)}:test:2026-11-10`;
    await recompute(models(), [k, `${merchantOf(owner)}:test:2026-11-11`], TZ);
    const first = await models().DailyTotal.findById(k).lean();
    await recompute(models(), [k], TZ);
    const second = await models().DailyTotal.findById(k).lean();
    expect(await models().DailyTotal.countDocuments()).toBe(2);
    expect(second?.payments).toEqual(first?.payments);
    expect(second?.risk).toEqual(first?.risk);
  });

  it("keeps merchants and modes apart", async () => {
    const { owner, key } = await start();
    await seed(key);
    const other = await signup(t.app, { businessName: "Other", email: "o@example.com" });
    const scope = { merchantId: merchantOf(other), mode: "test" as const };
    const days = await computeDays(models(), scope, "2026-11-10", "2026-11-11", TZ);
    expect([...days.values()].every((d) => d.payments.created === 0)).toBe(true);
    const live = await computeDays(
      models(),
      { merchantId: merchantOf(owner), mode: "live" },
      "2026-11-10",
      "2026-11-11",
      TZ,
    );
    expect([...live.values()].every((d) => d.payments.created === 0)).toBe(true);
  });

  it("breaks a range down by method, decline reason and risk rule", async () => {
    const { owner, key } = await start();
    const ok = await pay(key, 10_000, "succeed");
    await pay(key, 5_000, "fail");
    await pay(key, 6_000, "fail");
    // A throwaway email domain sends a payment to review
    await pay(key, 250_000, "succeed", "kiran.shah@mailinator.com");
    await models().PaymentIntent.collection.updateOne({ _id: ok } as never, {
      $set: { "gateway.method": "upi" },
    });
    const res = await request(t.app)
      .get("/v1/analytics/breakdown?mode=test")
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(res.body.methods).toContainEqual({
      method: "upi",
      succeeded: 1,
      failed: 0,
      volume: 10_000,
      success_rate: 1,
    });
    expect(res.body.failure_reasons).toEqual([{ reason: "insufficient_funds", count: 2 }]);
    const rule = (res.body.risk_rules as { rule: string; review: number }[]).find(
      (r) => r.review > 0,
    );
    expect(rule?.rule).toMatch(/disposable|email/);
  });
});

describe("the API", () => {
  it("is for signed-in people with analytics access, not API keys", async () => {
    const { owner, key } = await start();
    const analyst = await addMember(t.app, owner, "analyst");
    await request(t.app).get("/v1/analytics/daily").set(bearer(analyst.accessToken)).expect(200);
    await request(t.app).get("/v1/analytics/daily").set(bearer(key)).expect(403);
    await request(t.app).get("/v1/analytics/daily").expect(401);
  });

  it("defaults to the last 30 days and refuses bad ranges", async () => {
    const { owner } = await start();
    const auth = bearer(owner.accessToken);
    const res = await request(t.app).get("/v1/analytics/daily").set(auth).expect(200);
    expect(res.body.days).toHaveLength(30);
    expect(res.body.to).toBe(dayOf(new Date(), TZ));
    expect(res.body.timezone).toBe(TZ);
    const week = await request(t.app).get("/v1/analytics/daily?days=7").set(auth).expect(200);
    expect(week.body.from).toBe(addDays(dayOf(new Date(), TZ), -6));
    expect(week.body.days).toHaveLength(7);
    const bad = async (q: string, status = 400) =>
      (await request(t.app).get(`/v1/analytics/daily?${q}`).set(auth).expect(status)).body
        .error as { code: string; message: string };
    expect((await bad("from=2026-11-10&to=2026-11-01")).message).toMatch(/after/);
    expect((await bad("from=2026-01-01&to=2026-12-01&source=live")).message).toMatch(/92 days/);
    // Not a date at all: the usual validation error
    await bad("from=2026-02-30", 422);
    // The stored totals allow a year
    await request(t.app)
      .get("/v1/analytics/daily?from=2026-01-01&to=2026-12-01")
      .set(auth)
      .expect(200);
  });
});

describe("the change stream", () => {
  const begin = (opts: { flushMs?: number } = {}) => {
    const s = startDailyTotals({
      mongo: t.mongo,
      models: models(),
      logger: createLogger("silent"),
      timezone: TZ,
      flushMs: opts.flushMs ?? 50,
      rebuildDays: 3,
    });
    streams.push(s);
    return s;
  };

  const today = async (owner: Session) =>
    models()
      .DailyTotal.findById(`${merchantOf(owner)}:test:${dayOf(new Date(), TZ)}`)
      .lean();

  it("keeps today's totals current as payments happen and are labelled", async () => {
    const { owner, key } = await start();
    const before = await pay(key, 1_000, "succeed"); // before the stream: found by the rebuild
    const s = begin();
    await s.ready;
    expect((await today(owner))?.payments?.succeeded).toBe(1);

    await pay(key, 2_500, "succeed");
    await pay(key, 900, "fail");
    // Creating a payment and failing it are separate changes, which may land in separate
    // recomputes: wait for the day as a whole, not just the count
    await waitFor(async () => {
      const p = (await today(owner))?.payments;
      return p?.created === 3 && p.succeeded === 2 && p.failed === 1;
    });
    expect((await today(owner))?.payments).toMatchObject({ volume: 3_500, open: 0 });

    await models().RiskDecision.updateOne(
      { paymentIntentId: before },
      { $set: { label: { value: "fraud", source: "merchant", at: new Date() } } },
    );
    await waitFor(async () => (await today(owner))?.risk?.fraud === 1);

    // The stored day matches the live computation exactly
    const live = await request(t.app)
      .get("/v1/analytics/daily?source=live&mode=test")
      .set(bearer(owner.accessToken));
    const stored = await request(t.app)
      .get("/v1/analytics/daily?mode=test")
      .set(bearer(owner.accessToken));
    expect(stored.body.totals).toEqual(live.body.totals);
  });

  it("resumes where it stopped instead of rebuilding", async () => {
    const { owner, key } = await start();
    const first = begin();
    await first.ready;
    await pay(key, 1_000, "succeed");
    await waitFor(async () => (await today(owner))?.payments?.created === 1);
    await first.stop();
    const state = await models().AnalyticsState.findById("daily_totals").lean();
    expect(state?.resumeToken).toBeTruthy();

    // Happens while nothing is watching
    await pay(key, 2_000, "succeed");
    await pay(key, 3_000, "succeed");

    const second = begin();
    await second.ready;
    await waitFor(async () => (await today(owner))?.payments?.created === 3);
    const after = await models().AnalyticsState.findById("daily_totals").lean();
    expect(after?.rebuiltAt).toEqual(state?.rebuiltAt); // resumed, not rebuilt
  });

  it("rebuilds when its saved position can't be resumed", async () => {
    const { owner, key } = await start();
    await pay(key, 1_000, "succeed");
    await models().AnalyticsState.create({
      _id: "daily_totals",
      // Not a token the server can parse. (One older than the oplog, the real-world case,
      // fails the same way, with ChangeStreamHistoryLost; a test database's oplog is never
      // old enough to show that.)
      resumeToken: { _data: "not-a-token" },
      rebuiltAt: null,
      updatedAt: new Date(),
    });
    const s = begin();
    await s.ready;
    const state = await models().AnalyticsState.findById("daily_totals").lean();
    expect(state?.rebuiltAt).toBeInstanceOf(Date);
    expect((await today(owner))?.payments?.succeeded).toBe(1);
    await pay(key, 2_000, "succeed");
    await waitFor(async () => (await today(owner))?.payments?.succeeded === 2);
  });

  it("ignores updates that don't move a number", () => {
    const change = (coll: string, fields: Record<string, unknown>) =>
      ({
        operationType: "update",
        ns: { db: "x", coll },
        updateDescription: { updatedFields: fields, removedFields: [] },
      }) as never;
    expect(relevant(change("payment_intents", { "gateway.checkedAt": new Date() }))).toBe(false);
    expect(relevant(change("payment_intents", { status: "succeeded", version: 2 }))).toBe(true);
    expect(relevant(change("risk_decisions", { "label.value": "fraud" }))).toBe(true);
    expect(relevant(change("risk_decisions", { label: {} }))).toBe(true);
    expect(relevant(change("refunds", { "gateway.checkedAt": new Date() }))).toBe(false);
    expect(relevant({ operationType: "insert" } as never)).toBe(true);
    expect(relevant({ operationType: "delete" } as never)).toBe(false);
  });

  it("stores days read back as zeros for gaps", async () => {
    const { owner } = await start();
    const { days, computedAt } = await readDays(
      models(),
      { merchantId: merchantOf(owner), mode: "test" },
      "2026-11-01",
      "2026-11-03",
    );
    expect(days.size).toBe(3);
    expect(computedAt).toBeNull();
  });
});
