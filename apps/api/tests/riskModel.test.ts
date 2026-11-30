import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { createLogger } from "../src/logger.js";
import type { PaymentIntent } from "../src/payments/models.js";
import { assessPayment, type RiskDeps } from "../src/risk/engine.js";
import { buildFeatures } from "../src/risk/features.js";
import type { RiskDecision } from "../src/risk/models.js";
import {
  bias,
  contributions,
  margin,
  predict,
  train,
  type Booster,
} from "../src/risk/model/gbdt.js";
import { MemoryVelocity } from "../src/risk/model/memoryVelocity.js";
import {
  averagePrecision,
  confusion,
  rates,
  rocAuc,
  thresholdForFpr,
} from "../src/risk/model/metrics.js";
import { Random } from "../src/risk/model/random.js";
import {
  forgetServingModels,
  registerModel,
  servingModels,
  setStatus,
} from "../src/risk/model/registry.js";
import { replay } from "../src/risk/model/replay.js";
import { generate, SCENARIOS } from "../src/risk/model/synthetic.js";
import { trainModel, type ModelArtifact } from "../src/risk/model/trainer.js";
import { COLUMN_NAMES, FEATURE_SET, toVector } from "../src/risk/model/vector.js";
import { combine, evaluate } from "../src/risk/rules.js";
import { velocity, recordOutcome } from "../src/risk/velocity.js";
import { addMember, bearer, signup, startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
let started = false;

afterEach(async () => {
  if (started) await t.close();
  started = false;
});

async function start(): Promise<void> {
  forgetServingModels();
  t = await startTestApp();
  started = true;
}

const models = () => t.app.locals.models;

/** A small simulation, trained once and shared: training is the slow part */
let trained: { artifact: ModelArtifact; rows: ReturnType<typeof replay> } | null = null;
function smallModel() {
  if (!trained) {
    const rows = replay(generate({ seed: 3, days: 24, customersPerMerchant: 900 }));
    trained = { artifact: trainModel(rows, { trees: 120 }), rows };
  }
  return trained;
}

/** A model that scores by amount alone: above ₹10,000 is risky. Predictable on purpose */
function amountModel(version: string, review = 0.5, block: number | null = null): ModelArtifact {
  const column = COLUMN_NAMES.indexOf("log_amount");
  const booster: Booster = {
    baseScore: -3,
    gain: COLUMN_NAMES.map((_, i) => (i === column ? 1 : 0)),
    trees: [
      {
        feature: [column, -1, -1],
        threshold: [Math.log(1_000_000), 0, 0],
        missingLeft: [1, 0, 0],
        left: [1, -1, -1],
        right: [2, -1, -1],
        value: [0, -1, 6],
      },
    ],
  };
  const artifact = smallModel().artifact;
  return { ...artifact, version, booster, thresholds: { review, block } };
}

async function merchantWithKey() {
  const owner = await signup(t.app, { businessName: "Model Shop" });
  const created = await request(t.app)
    .post("/v1/api-keys")
    .set(bearer(owner.accessToken))
    .send({ name: "server", mode: "test" });
  return { owner, key: created.body.key as string };
}

async function pay(key: string, amount: number, email: string, device = "dev_model_0001") {
  const created = await request(t.app)
    .post("/v1/payment_intents")
    .set(bearer(key))
    .send({ amount, customer: { email } });
  expect(created.status).toBe(201);
  const res = await request(t.app)
    .post(`/v1/payment_intents/${created.body.id}/test_actions`)
    .set(bearer(key))
    .send({ outcome: "succeed", customer_context: { ip: "49.36.12.7", device_id: device } });
  return { id: created.body.id as string, res };
}

const decisionFor = (paymentIntentId: string) =>
  models().RiskDecision.findOne({ paymentIntentId }).lean<RiskDecision>();

describe("features shared by training and serving", () => {
  it("the in-memory replay computes exactly what Redis computes", async () => {
    await start();
    const r = new Random(42);
    const memory = new MemoryVelocity();
    const ips = ["49.36.12.7", "106.51.3.9", "157.45.8.1"];
    const devices = ["dev_a_000000001", "dev_b_000000002", "dev_c_000000003", null];
    const emails = ["asha@example.com", "ravi@example.com", "kiran@mailinator.com", null];
    let now = Date.now();
    for (let i = 0; i < 400; i += 1) {
      // Mostly seconds apart, sometimes an hour or a day: windows fill and empty
      now += r.chance(0.03) ? r.int(1, 25) * 3_600_000 : r.int(1, 120) * 1000;
      const signals = {
        merchantId: "m_parity",
        attemptId: `att_${i}`,
        amount: Math.round(r.logNormal(80_000, 0.9)),
        currency: "INR",
        ip: r.chance(0.1) ? null : r.pick(ips),
        deviceId: r.pick(devices),
        email: r.pick(emails),
      };
      const fromRedis = await velocity(t.redis, signals, now);
      const fromMemory = memory.velocity(signals, now);
      expect(fromMemory, `attempt ${i}`).toEqual(fromRedis);
      const features = buildFeatures({ ...signals, at: now }, fromRedis, 0);
      const decision = combine(evaluate(features, []));
      await recordOutcome(t.redis, signals, decision, now);
      memory.recordOutcome(signals, decision, now);
    }
  });

  it("turns features into the model's columns, with unknowns as NaN", () => {
    const features = buildFeatures(
      { amount: 50_000, currency: "INR", email: null, ip: "49.36.12.7", deviceId: null, at: 0 },
      {
        "velocity.ip.10m": 2,
        "velocity.ip.1h": 3,
        "velocity.device.10m": null,
        "velocity.device.1h": null,
        "velocity.email.1h": null,
        "velocity.email.24h": null,
        "amount_sum.email.24h": null,
        "distinct.emails_per_device.24h": null,
        "distinct.devices_per_email.24h": null,
        "distinct.ips_per_email.24h": null,
        "failures.ip.1h": 0,
        new_device_for_email: null,
        amount_zscore: null,
      },
      0,
    );
    const v = toVector(features);
    const at = (name: string) => v[COLUMN_NAMES.indexOf(name)];
    expect(v).toHaveLength(COLUMN_NAMES.length);
    expect(at("log_amount")).toBeCloseTo(Math.log(50_000));
    expect(at("velocity.ip.1h")).toBe(3);
    expect(at("has_email")).toBe(0);
    expect(at("velocity.email.1h")).toBeNaN();
    expect(at("customer.successful_payments")).toBeNaN();
    // Midnight UTC is 05:30 in India
    expect(at("hour_sin")).toBeCloseTo(Math.sin((2 * Math.PI * 5) / 24));
    expect(FEATURE_SET).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("the trees", () => {
  function data(n: number, seed: number) {
    const r = new Random(seed);
    const x: Float64Array[] = [];
    const y: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = r.next();
      const b = r.next();
      const unknown = r.chance(0.2);
      // Fraud is the combination (a AND b), or a missing value; neither alone
      const fraud = (a > 0.7 && b > 0.7) || (unknown && r.chance(0.8));
      x.push(Float64Array.from([a, b, unknown ? Number.NaN : r.next()]));
      y.push(fraud ? 1 : 0);
    }
    return { x, y: Uint8Array.from(y) };
  }

  it("learn interactions and which way missing values go", () => {
    const { booster } = train(data(4000, 1), data(1000, 2), { trees: 80, seed: 5 });
    expect(predict(booster, [0.9, 0.9, 0.5])).toBeGreaterThan(0.8);
    expect(predict(booster, [0.9, 0.1, 0.5])).toBeLessThan(0.1);
    expect(predict(booster, [0.1, 0.9, 0.5])).toBeLessThan(0.1);
    expect(predict(booster, [0.1, 0.1, Number.NaN])).toBeGreaterThan(0.6);
  });

  it("are deterministic, and explain each score exactly", () => {
    const one = train(data(2000, 1), data(500, 2), { trees: 30, seed: 9 }).booster;
    const two = train(data(2000, 1), data(500, 2), { trees: 30, seed: 9 }).booster;
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    const x = [0.95, 0.85, 0.2];
    const parts = contributions(one, x);
    const sum = parts.reduce((s, v) => s + v, 0);
    expect(bias(one) + sum).toBeCloseTo(margin(one, x), 10);
    // a and b pushed it up; the third feature is noise
    expect(parts[0]).toBeGreaterThan(0);
    expect(parts[1]).toBeGreaterThan(0);
    // A trained model survives JSON: it is what's stored
    const restored = JSON.parse(JSON.stringify(one)) as Booster;
    expect(predict(restored, x)).toBe(predict(one, x));
  });

  it("stop early when validation loss stops improving", () => {
    const result = train(data(1500, 1), data(500, 2), { trees: 400, earlyStopping: 10 });
    expect(result.curve.length).toBeLessThan(400);
    expect(result.booster.trees.length).toBe(result.bestIteration);
  });
});

describe("metrics", () => {
  it("measure ranking and catch rates", () => {
    const fraud = [true, true, false, false, false];
    expect(rocAuc([0.9, 0.8, 0.3, 0.2, 0.1], fraud)).toBe(1);
    expect(rocAuc([0.1, 0.2, 0.3, 0.8, 0.9], fraud)).toBe(0);
    expect(rocAuc([0.5, 0.5, 0.5, 0.5, 0.5], fraud)).toBe(0.5);
    // Ranks of the fraud: 1st and 3rd → (1/1 + 2/3) / 2
    expect(averagePrecision([0.9, 0.5, 0.7, 0.2, 0.1], fraud)).toBeCloseTo((1 + 2 / 3) / 2);
    const c = confusion([true, false, true, false, false], fraud);
    expect(rates(c)).toEqual({
      catchRate: 0.5,
      falsePositiveRate: 1 / 3,
      precision: 0.5,
      flagged: 2,
    });
    // At most 1 in 3 good payments flagged: down to 0.5 (the next fraud costs nothing more),
    // not to 0.2 (a second good payment)
    expect(thresholdForFpr([0.9, 0.5, 0.7, 0.2, 0.1], fraud, 0.34)).toBe(0.5);
    expect(thresholdForFpr([0.9, 0.5, 0.7, 0.2, 0.1], fraud, 0.3)).toBe(0.9);
  });
});

describe("training", () => {
  it("simulates every scenario, reproducibly", () => {
    const a = generate({ seed: 1, days: 14, customersPerMerchant: 1500 });
    const b = generate({ seed: 1, days: 14, customersPerMerchant: 1500 });
    expect(a).toEqual(b);
    const seen = new Set(a.map((x) => x.scenario));
    expect([...seen].sort()).toEqual([...SCENARIOS].sort());
    const fraudRate = a.filter((x) => x.fraud).length / a.length;
    expect(fraudRate).toBeGreaterThan(0.01);
    expect(fraudRate).toBeLessThan(0.15);
    expect(a.every((x, i) => i === 0 || x.at >= (a[i - 1]?.at ?? 0))).toBe(true);
  });

  it("produces a model that catches more than the rules at the same false-positive rate", () => {
    const { artifact } = smallModel();
    const e = artifact.evaluation;
    expect(artifact.featureSet).toBe(FEATURE_SET);
    expect(e.rocAuc).toBeGreaterThan(0.95);
    expect(e.modelAtRulesFpr.catchRate).toBeGreaterThan(e.rules.catchRate + 0.1);
    expect(e.modelAtRulesFpr.falsePositiveRate).toBeLessThanOrEqual(e.rules.falsePositiveRate);
    // Thresholds were chosen on validation data to keep review within ~2% of good payments
    expect(e.model.falsePositiveRate).toBeLessThan(0.04);
    if (artifact.thresholds.block !== null) {
      expect(artifact.thresholds.block).toBeGreaterThanOrEqual(artifact.thresholds.review);
    }
    expect(artifact.importance[0]?.share).toBeGreaterThan(0);
    // Friendly fraud is invisible by design: proof the data isn't trivially separable
    expect(e.scenarios.friendly_fraud?.model ?? 0).toBeLessThanOrEqual(
      (e.scenarios.friendly_fraud?.rows ?? 0) / 2,
    );
  });
});

describe("versions", () => {
  it("one active and one shadow at a time; promotion retires; a rollback is a promotion", async () => {
    await start();
    await registerModel(models(), amountModel("v1"), { status: "shadow" });
    await registerModel(models(), amountModel("v2"), { status: "shadow" });
    const status = async (id: string) => (await models().RiskModel.findById(id).lean())?.status;
    expect(await status("v1")).toBe("candidate");
    expect(await status("v2")).toBe("shadow");

    await setStatus(models(), "v1", "active");
    await setStatus(models(), "v2", "active");
    expect(await status("v1")).toBe("retired");
    expect(await status("v2")).toBe("active");
    await setStatus(models(), "v1", "active");
    expect([await status("v1"), await status("v2")]).toEqual(["active", "retired"]);

    // Two promotions at once still leave exactly one active model
    await registerModel(models(), amountModel("v3"));
    await Promise.allSettled([
      setStatus(models(), "v2", "active"),
      setStatus(models(), "v3", "active"),
    ]);
    expect(await models().RiskModel.countDocuments({ status: "active" })).toBe(1);

    // A model trained on other features can't be served
    await models().RiskModel.create({
      _id: "old-features",
      status: "candidate",
      featureSet: "000000000000",
      artifact: { ...amountModel("old-features"), featureSet: "000000000000" },
    });
    await expect(setStatus(models(), "old-features", "active")).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe("serving", () => {
  it("the active model's score is part of the decision, with the features behind it", async () => {
    await start();
    await registerModel(models(), amountModel("amount-v1"));
    await setStatus(models(), "amount-v1", "active");
    const { key } = await merchantWithKey();

    const small = await pay(key, 50_000, "ravi@example.com");
    expect(small.res.status).toBe(200);
    const smallDecision = await decisionFor(small.id);
    expect(smallDecision?.decision).toBe("allow");
    expect(smallDecision?.model).toMatchObject({ version: "amount-v1", action: "allow" });

    const big = await pay(key, 2_000_000, "meera@example.com");
    expect(big.res.status).toBe(200);
    const bigDecision = await decisionFor(big.id);
    expect(bigDecision?.decision).toBe("review");
    expect(bigDecision?.model?.action).toBe("review");
    expect(bigDecision?.model?.score).toBeGreaterThan(0.9);
    expect(bigDecision?.model?.top[0]).toMatchObject({ feature: "log_amount" });
    const reason = bigDecision?.reasons.find((r) => r.source === "model");
    expect(reason).toMatchObject({ rule: "model", action: "review" });

    // Blocking above its block threshold, before the payment reaches Razorpay
    await registerModel(models(), amountModel("amount-v2", 0.5, 0.9));
    await setStatus(models(), "amount-v2", "active");
    const blocked = await pay(key, 3_000_000, "kiran@example.com");
    expect(blocked.res.status).toBe(402);
    expect((await decisionFor(blocked.id))?.decision).toBe("block");
  });

  it("the shadow model is scored and recorded, never acted on", async () => {
    await start();
    await registerModel(models(), amountModel("shadow-v1", 0.5, 0.6), { status: "shadow" });
    const { key } = await merchantWithKey();
    const big = await pay(key, 2_000_000, "repeat@example.com");
    expect(big.res.status).toBe(200);
    const d = await decisionFor(big.id);
    expect(d?.shadow).toMatchObject({ version: "shadow-v1", action: "block" });
    expect(d?.model).toBeNull();
    expect(d?.reasons.some((r) => r.source === "model")).toBe(false);
  });

  it("sits out when velocity is unavailable: its inputs would be wrong", async () => {
    await start();
    await registerModel(models(), amountModel("amount-v1"));
    await setStatus(models(), "amount-v1", "active");
    const { key } = await merchantWithKey();
    const created = await request(t.app)
      .post("/v1/payment_intents")
      .set(bearer(key))
      .send({ amount: 2_000_000, customer: { email: "x@example.com" } });
    const intent = await models().PaymentIntent.findById(created.body.id).lean<PaymentIntent>();
    if (!intent) throw new Error("no intent");
    const deps: RiskDeps = {
      config: t.config,
      logger: createLogger("silent"),
      models: models(),
      // A Redis that never answers
      redis: { pipeline: () => ({ exec: () => new Promise(() => undefined) }) } as never,
    };
    const result = await assessPayment(deps, intent, {
      ip: "49.36.12.7",
      deviceId: "dev_model_0001",
      userAgent: null,
    });
    expect(result.degraded).toBe(true);
    const d = await models().RiskDecision.findById(result.decisionId).lean();
    expect(d?.model).toBeNull();
    expect(d?.decision).toBe("review");
  });

  it("still decides in well under 50 ms with a real model active and another in shadow", async () => {
    await start();
    const real = smallModel().artifact;
    await registerModel(models(), { ...real, version: "real-active" });
    await setStatus(models(), "real-active", "active");
    await registerModel(models(), { ...real, version: "real-shadow" }, { status: "shadow" });
    const serving = await servingModels(models());
    expect(serving.active?.version).toBe("real-active");
    const { key } = await merchantWithKey();
    const ids: string[] = [];
    // Under the API's rate limit: each payment is two requests
    for (let i = 0; i < 30; i += 1) {
      const { id, res } = await pay(
        key,
        40_000 + i * 100,
        `c${i}@example.com`,
        `dev_lat_${String(i).padStart(8, "0")}`,
      );
      expect([200, 402]).toContain(res.status);
      ids.push(id);
    }
    const latencies = (
      await models()
        .RiskDecision.find({ paymentIntentId: { $in: ids } })
        .select({ latencyMs: 1, model: 1, shadow: 1 })
        .lean()
    ).map((d) => {
      expect(d.model?.version).toBe("real-active");
      expect(d.shadow?.version).toBe("real-shadow");
      return d.latencyMs;
    });
    latencies.sort((a, b) => a - b);
    expect(latencies[Math.floor(latencies.length * 0.95)]).toBeLessThan(50);
  });
});

describe("catch-rate tracking", () => {
  it("labels decisions and compares rules, the active model and the shadow on real outcomes", async () => {
    await start();
    await registerModel(models(), amountModel("active-v1", 0.5));
    await setStatus(models(), "active-v1", "active");
    // The shadow flags nothing at all (threshold above any score)
    await registerModel(models(), amountModel("shadow-v1", 1.01), { status: "shadow" });
    const { owner, key } = await merchantWithKey();

    const big1 = await pay(key, 2_000_000, "fraud1@example.com", "dev_lab_00000001");
    const big2 = await pay(key, 2_500_000, "legit1@example.com", "dev_lab_00000002");
    const small1 = await pay(key, 30_000, "fraud2@example.com", "dev_lab_00000003");
    const small2 = await pay(key, 40_000, "legit2@example.com", "dev_lab_00000004");
    const label = async (paymentId: string, value: string) => {
      const d = await decisionFor(paymentId);
      return request(t.app)
        .post(`/v1/risk/decisions/${d?._id}/label`)
        .set(bearer(owner.accessToken))
        .send({ label: value, note: "chargeback received" });
    };
    const labelled = await label(big1.id, "fraud");
    expect(labelled.status).toBe(200);
    expect(labelled.body.label).toMatchObject({ value: "fraud", source: "merchant" });
    await label(big2.id, "legit");
    await label(small1.id, "fraud");
    await label(small2.id, "legit");
    expect((await label(big1.id, "maybe")).status).toBe(422);

    const res = await request(t.app)
      .get("/v1/risk/performance?days=7")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.labelled).toEqual({ fraud: 2, legit: 2 });
    // The decision flagged both big payments: one fraud caught, one good customer bothered
    expect(res.body.decision).toMatchObject({
      caught: 1,
      falseAlarms: 1,
      catchRate: 0.5,
      falsePositiveRate: 0.5,
    });
    // These amounts trip no rule: everything the decision caught, the model caught
    expect(res.body.rules).toMatchObject({ caught: 0, falseAlarms: 0, catchRate: 0 });
    const byVersion = Object.fromEntries(
      (res.body.models as { version: string; catchRate: number }[]).map((m) => [m.version, m]),
    );
    expect(byVersion["active-v1"]).toMatchObject({ role: "active", caught: 1, catchRate: 0.5 });
    expect(byVersion["shadow-v1"]).toMatchObject({ role: "shadow", caught: 0, falseAlarms: 0 });

    const listed = await request(t.app).get("/v1/risk/models").set(bearer(owner.accessToken));
    expect(listed.body.data.map((m: { version: string }) => m.version).sort()).toEqual([
      "active-v1",
      "shadow-v1",
    ]);
    expect(listed.body.data[0].evaluation.roc_auc).toBeGreaterThan(0.9);

    // Labelling is the merchant's: another merchant can't touch these decisions
    const other = await signup(t.app, { businessName: "Other" });
    const d = await decisionFor(big1.id);
    const foreign = await request(t.app)
      .post(`/v1/risk/decisions/${d?._id}/label`)
      .set(bearer(other.accessToken))
      .send({ label: "legit" });
    expect(foreign.status).toBe(404);
    // And a developer (no risk:review) can't label at all
    const dev = await addMember(t.app, owner, "developer");
    const denied = await request(t.app)
      .post(`/v1/risk/decisions/${d?._id}/label`)
      .set(bearer(dev.accessToken))
      .send({ label: "legit" });
    expect(denied.status).toBe(403);
  });
});
