import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { createLogger } from "../src/logger.js";
import type { PaymentIntent } from "../src/payments/models.js";
import { assessPayment } from "../src/risk/engine.js";
import type { RiskDecision, RiskReview } from "../src/risk/models.js";
import { CLAIM_MS } from "../src/risk/reviews.js";
import { addMember, bearer, signup, startTestApp, type Session, type TestApp } from "./helpers.js";

let t: TestApp;
let started = false;

afterEach(async () => {
  if (started) await t.close();
  started = false;
});

async function start() {
  t = await startTestApp();
  started = true;
  const owner = await signup(t.app, { businessName: "Review Shop" });
  const key = (
    await request(t.app)
      .post("/v1/api-keys")
      .set(bearer(owner.accessToken))
      .send({ name: "server", mode: "test" })
  ).body.key as string;
  const ana = await addMember(t.app, owner, "analyst");
  const ravi = await addMember(t.app, owner, "analyst");
  return { owner, key, ana, ravi };
}

const models = () => t.app.locals.models;

/** A paid payment the rules send to review (throwaway email domain) */
let devices = 0;
async function reviewedPayment(
  key: string,
  amount = 80_000,
  email = `buyer${Math.random()}@mailinator.com`,
) {
  // A device each: one device paying as many people is blocked, not reviewed
  devices += 1;
  const created = await request(t.app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount, customer: { email } });
  const paid = await request(t.app)
    .post(`/v1/payment_intents/${created.body.id}/test_actions`)
    .set(bearer(key))
    .send({
      outcome: "succeed",
      customer_context: {
        ip: "49.36.12.7",
        device_id: `dev_review_${String(devices).padStart(6, "0")}`,
      },
    });
  expect(paid.status).toBe(200);
  expect(paid.body.risk.decision).toBe("review");
  return created.body.id as string;
}

/** A reviewed payment that hasn't been paid: decided as the checkout opens */
async function reviewedUnpaid(key: string) {
  const created = await request(t.app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount: 90_000, customer: { email: "later@mailinator.com" } });
  const intent = await models().PaymentIntent.findById(created.body.id).lean<PaymentIntent>();
  if (!intent) throw new Error("no intent");
  const decided = await assessPayment(
    { config: t.config, logger: createLogger("silent"), models: models(), redis: t.redis },
    intent,
    { ip: "49.36.12.7", deviceId: "dev_review_0002", userAgent: null },
  );
  expect(decided.decision).toBe("review");
  return created.body.id as string;
}

const as = (s: Session) => bearer(s.accessToken);
const api = {
  list: (s: Session, status = "open") =>
    request(t.app).get(`/v1/risk/reviews?status=${status}`).set(as(s)),
  get: (s: Session, id: string) => request(t.app).get(`/v1/risk/reviews/${id}`).set(as(s)),
  next: (s: Session) => request(t.app).post("/v1/risk/reviews/next").set(as(s)),
  claim: (s: Session, id: string) => request(t.app).post(`/v1/risk/reviews/${id}/claim`).set(as(s)),
  release: (s: Session, id: string) =>
    request(t.app).post(`/v1/risk/reviews/${id}/release`).set(as(s)),
  resolve: (s: Session, id: string, body: object) =>
    request(t.app).post(`/v1/risk/reviews/${id}/resolve`).set(as(s)).send(body),
};

describe("the queue", () => {
  it("opens one case per review decision, highest priority first", async () => {
    const { key, ana } = await start();
    const low = await reviewedPayment(key, 50_000);
    const high = await reviewedPayment(key, 60_000);
    // The model is surer about one of them
    await models().RiskReview.updateOne({ paymentIntentId: high }, { $set: { priority: 0.93 } });

    const list = await api.list(ana);
    expect(list.status).toBe(200);
    expect(list.body.open).toBe(2);
    expect(list.body.data.map((r: { payment_intent: string }) => r.payment_intent)).toEqual([
      high,
      low,
    ]);
    expect(list.body.data[1]).toMatchObject({
      status: "open",
      amount: 50_000,
      claim: null,
      flagged_by: [expect.stringMatching(/throwaway|disposable/i)],
    });
    expect(await models().RiskReview.countDocuments()).toBe(2);
  });

  it("gives two analysts different cases, even when they ask at the same moment", async () => {
    const { key, ana, ravi } = await start();
    const ids = [];
    for (let i = 0; i < 6; i += 1) ids.push(await reviewedPayment(key, 40_000 + i));
    const claims = await Promise.all(
      Array.from({ length: 6 }, (_, i) => api.next(i % 2 === 0 ? ana : ravi)),
    );
    // Each analyst holds one case at a time: asking again returns the case they already have
    const anaCases = new Set(
      claims.filter((_, i) => i % 2 === 0).map((c) => (c.body as { id: string }).id),
    );
    const raviCases = new Set(
      claims.filter((_, i) => i % 2 === 1).map((c) => (c.body as { id: string }).id),
    );
    expect(anaCases.size).toBe(1);
    expect(raviCases.size).toBe(1);
    expect([...anaCases][0]).not.toBe([...raviCases][0]);
    const claimed = await models()
      .RiskReview.find({ claim: { $ne: null } })
      .lean<RiskReview[]>();
    expect(claimed).toHaveLength(2);
  });

  it("won't let a second analyst take a claimed case, until the claim runs out", async () => {
    const { key, ana, ravi } = await start();
    await reviewedPayment(key);
    const mine = await api.next(ana);
    expect(mine.body.claim).toMatchObject({ name: "Member", mine: true });

    const taken = await api.claim(ravi, mine.body.id);
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("claimed_by_someone_else");
    expect((await api.next(ravi)).status).toBe(204);
    expect((await api.resolve(ravi, mine.body.id, { outcome: "approved" })).status).toBe(409);
    // Seen from the other side: who has it, and not "mine"
    const seen = await api.get(ravi, mine.body.id);
    expect(seen.body.claim).toMatchObject({ mine: false });

    // Ana walks away; her lease runs out
    await models().RiskReview.updateOne(
      { _id: mine.body.id },
      { $set: { "claim.expiresAt": new Date(Date.now() - 1000) } },
    );
    const takeover = await api.next(ravi);
    expect(takeover.body.id).toBe(mine.body.id);
    expect(takeover.body.history.map((h: { type: string }) => h.type)).toEqual([
      "opened",
      "claimed",
      "taken_over",
    ]);
    // Ana's old screen can't decide it any more
    const stale = await api.resolve(ana, mine.body.id, { outcome: "approved" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("claimed_by_someone_else");
  });

  it("renews the lease while the analyst works, and lets them hand a case back", async () => {
    const { key, ana, ravi } = await start();
    await reviewedPayment(key);
    const first = await api.next(ana);
    const renewed = await api.claim(ana, first.body.id);
    expect(new Date(renewed.body.claim.expires_at).getTime()).toBeGreaterThan(
      Date.now() + CLAIM_MS - 5000,
    );
    const released = await api.release(ana, first.body.id);
    expect(released.body.claim).toBeNull();
    expect((await api.next(ravi)).body.id).toBe(first.body.id);
  });
});

describe("deciding", () => {
  it("approving labels the decision legit: training data, and counted in catch rates", async () => {
    const { key, owner, ana } = await start();
    const paymentId = await reviewedPayment(key);
    const c = await api.next(ana);
    const detail = await api.get(ana, c.body.id);
    expect(detail.body.risk_decision.reasons[0]).toMatchObject({ action: "review" });
    expect(detail.body.payment).toMatchObject({ id: paymentId, status: "succeeded" });

    const done = await api.resolve(ana, c.body.id, {
      outcome: "approved",
      note: "Known customer, called them",
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      status: "resolved",
      claim: null,
      resolution: {
        outcome: "approved",
        by: "Member",
        action: "none",
        note: "Known customer, called them",
      },
    });
    const decision = await models().RiskDecision.findById(c.body.decision).lean<RiskDecision>();
    expect(decision?.label).toMatchObject({ value: "legit", source: "review" });
    const perf = await request(t.app).get("/v1/risk/performance?days=1").set(as(owner));
    expect(perf.body.labelled).toEqual({ fraud: 0, legit: 1 });
    // Decided is decided
    expect((await api.resolve(ana, c.body.id, { outcome: "rejected" })).status).toBe(409);
    expect((await api.list(ana, "resolved")).body.data).toHaveLength(1);
  });

  it("rejecting an unpaid payment cancels it, so it can't complete", async () => {
    const { key, ana } = await start();
    const paymentId = await reviewedUnpaid(key);
    const c = await api.next(ana);
    const done = await api.resolve(ana, c.body.id, {
      outcome: "rejected",
      note: "Card testing pattern",
    });
    expect(done.body.resolution).toMatchObject({ outcome: "rejected", action: "canceled" });
    const intent = await models().PaymentIntent.findById(paymentId).lean<PaymentIntent>();
    expect(intent?.status).toBe("canceled");
    const decision = await models().RiskDecision.findById(c.body.decision).lean<RiskDecision>();
    expect(decision?.label?.value).toBe("fraud");
  });

  it("refunds a rejected paid payment only for someone allowed to move money", async () => {
    const { key, owner, ana } = await start();
    const paymentId = await reviewedPayment(key, 120_000);
    const c = await api.next(ana);
    // An analyst can reject, but not refund
    const refused = await api.resolve(ana, c.body.id, { outcome: "rejected", refund: true });
    expect(refused.status).toBe(403);
    await api.release(ana, c.body.id);

    const ownerCase = await api.next(owner);
    const done = await api.resolve(owner, ownerCase.body.id, { outcome: "rejected", refund: true });
    expect(done.status).toBe(200);
    expect(done.body.resolution).toMatchObject({
      action: "refunded",
      refund: expect.stringMatching(/^re_/),
    });
    const refund = await models().Refund.findById(done.body.resolution.refund).lean();
    expect(refund).toMatchObject({
      paymentIntentId: paymentId,
      amount: 120_000,
      reason: "fraudulent",
    });
    // Refunding an approval makes no sense, and a resolved case can't be decided again
    expect(
      (await api.resolve(owner, ownerCase.body.id, { outcome: "approved", refund: true })).status,
    ).toBe(422);
    expect((await api.resolve(owner, ownerCase.body.id, { outcome: "approved" })).status).toBe(409);
  });

  it("shows the customer's other payments and past reviews", async () => {
    const { key, ana } = await start();
    const email = "repeat@mailinator.com";
    const first = await reviewedPayment(key, 30_000, email);
    const c1 = await api.next(ana);
    await api.resolve(ana, c1.body.id, { outcome: "approved" });
    await reviewedPayment(key, 35_000, email);
    const c2 = await api.next(ana);
    const detail = await api.get(ana, c2.body.id);
    expect(detail.body.customer.payments.map((p: { id: string }) => p.id)).toEqual([first]);
    expect(detail.body.customer.past_reviews).toEqual([
      expect.objectContaining({ outcome: "approved", amount: 30_000 }),
    ]);
  });
});

describe("access", () => {
  it("is for people with risk:review, scoped to their merchant", async () => {
    const { key, owner, ana } = await start();
    await reviewedPayment(key);
    const dev = await addMember(t.app, owner, "developer");
    expect((await api.list(dev)).status).toBe(403);
    // API keys can't work the queue: a case is decided by a named person
    const viaKey = await request(t.app).get("/v1/risk/reviews").set(bearer(key));
    expect(viaKey.status).toBe(403);
    const other = await signup(t.app, { businessName: "Elsewhere" });
    expect((await api.list(other)).body.data).toHaveLength(0);
    const c = await api.next(ana);
    expect((await api.get(other, c.body.id)).status).toBe(404);
    expect((await api.claim(other, c.body.id)).status).toBe(404);
  });
});
