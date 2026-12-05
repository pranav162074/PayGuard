/**
 * How MongoDB runs PayGuard's hot queries, on a realistic volume: which index each uses, how
 * many keys and documents it reads to return how many, and how long it takes. The tool used
 * to find, and to check, every index in the models.
 *
 *     npm run explain -w apps/api -- --seed           # seed 200,000 payments first (a minute)
 *     npm run explain -w apps/api                     # explain against what's there
 *     npm run explain -w apps/api -- --seed --payments 50000
 *
 * Uses its own database (payguard_explain on MONGO_URL's server), never the app's: --seed
 * drops it. Indexes come from the models, as the app creates them.
 */
import { parseArgs } from "node:util";

import { Types } from "mongoose";

import { loadConfig } from "../config.js";
import { connectMongo } from "../db.js";
import { ensureIndexes, registerModels } from "../models/index.js";

const { values } = parseArgs({
  options: {
    seed: { type: "boolean", default: false },
    payments: { type: "string", default: "200000" },
    json: { type: "boolean", default: false },
  },
});

const config = loadConfig();
const url = new URL(config.mongoUrl);
url.pathname = "/payguard_explain";
const mongo = await connectMongo(url.toString());
const models = registerModels(mongo);

// Three merchants: one large (most of the volume), one medium, one small, as in real traffic
const BIG = new Types.ObjectId("665f00000000000000000001");
const MEDIUM = new Types.ObjectId("665f00000000000000000002");
const SMALL = new Types.ObjectId("665f00000000000000000003");
/** 80% of payments to the big merchant, 15% to the medium one, 5% to the small one */
const merchantFor = (r: number) => (r < 0.8 ? BIG : r < 0.95 ? MEDIUM : SMALL);
const DAY = 86_400_000;

/** Deterministic, so two runs explain the same data */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function seed(total: number) {
  await mongo.dropDatabase();
  await ensureIndexes(models);
  const random = rng(42);
  const now = Date.now();
  // Most payments succeed; a few fail, are abandoned or canceled; a handful are in flight
  const pick = (r: number) =>
    r < 0.84
      ? "succeeded"
      : r < 0.92
        ? "failed"
        : r < 0.96
          ? "requires_payment"
          : r < 0.99
            ? "canceled"
            : "processing";
  const BATCH = 10_000;
  for (let start = 0; start < total; start += BATCH) {
    const intents = [];
    const decisions = [];
    const events = [];
    const reviews = [];
    for (let i = start; i < Math.min(total, start + BATCH); i++) {
      const r = random();
      const merchantId = merchantFor(r);
      const mode = random() < 0.9 ? "live" : "test";
      const status = pick(random());
      const createdAt = new Date(now - random() * 90 * DAY);
      const id = `pi_x${i.toString(36).padStart(12, "0")}`;
      const withGateway = mode === "live";
      intents.push({
        _id: id,
        merchantId,
        mode,
        amount: Math.round(100 + random() ** 3 * 5_000_000),
        currency: "INR",
        status,
        description: null,
        receipt: null,
        metadata: {},
        customer: { email: `c${Math.floor(random() * 40_000)}@example.com`, phone: null },
        clientSecret: `${id}_secret`,
        fee: status === "succeeded" ? 200 : null,
        amountRefunded: 0,
        failureReason: status === "failed" ? "insufficient_funds" : null,
        succeededAt: status === "succeeded" ? createdAt : null,
        canceledAt: status === "canceled" ? createdAt : null,
        gateway: withGateway
          ? {
              provider: "razorpay",
              orderId: `order_x${i.toString(36)}`,
              paymentId: status === "succeeded" ? `pay_x${i.toString(36)}` : null,
              method: random() < 0.6 ? "upi" : "card",
              checkedAt: createdAt,
            }
          : null,
        version: 1,
        createdAt,
        updatedAt: createdAt,
      });
      if (status !== "requires_payment") {
        const decision = random() < 0.95 ? "allow" : random() < 0.7 ? "review" : "block";
        decisions.push({
          _id: `rd_x${i.toString(36)}`,
          merchantId,
          mode,
          paymentIntentId: id,
          decision,
          score: 0,
          reasons: [],
          features: {},
          degraded: false,
          latencyMs: 3,
          engineVersion: "x",
          rulesVersion: 0,
          label: null,
          createdAt,
        });
        if (decision === "review") {
          reviews.push({
            _id: `rv_x${i.toString(36)}`,
            merchantId,
            mode,
            decisionId: `rd_x${i.toString(36)}`,
            paymentIntentId: id,
            // Recent ones still open; older ones decided
            status: now - createdAt.getTime() < 2 * DAY ? "open" : "approved",
            priority: Math.floor(random() * 100),
            email: null,
            claim: null,
            createdAt,
            updatedAt: createdAt,
          });
        }
      }
      // Every change is an event; all but the last few minutes' are delivered
      const delivered = now - createdAt.getTime() > 5 * 60_000;
      events.push({
        _id: `evt_x${i.toString(36)}`,
        merchantId,
        mode,
        type: `payment_intent.${status === "requires_payment" ? "created" : status}`,
        paymentIntentId: id,
        data: {},
        deliveredAt: delivered ? createdAt : null,
        fanoutClaimedAt: null,
        traceparent: null,
        createdAt,
      });
    }
    await Promise.all([
      models.PaymentIntent.collection.insertMany(intents as never[], { ordered: false }),
      models.RiskDecision.collection.insertMany(decisions as never[], { ordered: false }),
      models.PaymentEvent.collection.insertMany(events as never[], { ordered: false }),
      reviews.length
        ? models.RiskReview.collection.insertMany(reviews as never[], { ordered: false })
        : Promise.resolve(),
    ]);
    process.stdout.write(`\rseeded ${Math.min(total, start + BATCH)} of ${total} payments`);
  }
  process.stdout.write("\n");
}

type Stage = { stage: string; indexName?: string; inputStage?: Stage; inputStages?: Stage[] };
type Plan = {
  name: string;
  plan: string;
  index: string;
  keysExamined: number;
  docsExamined: number;
  returned: number;
  ms: number;
};

function shape(stage: Stage | undefined): { plan: string; indexes: string[] } {
  if (!stage) return { plan: "", indexes: [] };
  const children = [
    ...(stage.inputStage ? [stage.inputStage] : []),
    ...(stage.inputStages ?? []),
  ].map(shape);
  const inner = children.map((c) => c.plan).join(" + ");
  return {
    plan: inner ? `${stage.stage}(${inner})` : stage.stage,
    indexes: [...(stage.indexName ? [stage.indexName] : []), ...children.flatMap((c) => c.indexes)],
  };
}

type Explained = {
  queryPlanner?: { winningPlan?: Stage & { queryPlan?: Stage } };
  executionStats?: {
    totalKeysExamined: number;
    totalDocsExamined: number;
    nReturned: number;
    executionTimeMillis: number;
  };
  stages?: { $cursor?: Explained }[];
};

function summarize(name: string, raw: Explained): Plan {
  // An aggregation's explain wraps the find's in its first stage
  const e = raw.stages?.[0]?.$cursor ?? raw;
  const winning = e.queryPlanner?.winningPlan;
  const { plan, indexes } = shape(winning?.queryPlan ?? winning);
  const stats = e.executionStats;
  return {
    name,
    plan,
    index: indexes.join(", ") || "(none)",
    keysExamined: stats?.totalKeysExamined ?? -1,
    docsExamined: stats?.totalDocsExamined ?? -1,
    returned: stats?.nReturned ?? -1,
    ms: stats?.executionTimeMillis ?? -1,
  };
}

const big = BIG;
const now = new Date();

/** The queries the app runs most, written as the code writes them */
const QUERIES: [string, () => Promise<unknown>][] = [
  [
    "List payments, newest first (GET /v1/payment_intents)",
    () =>
      models.PaymentIntent.find({ merchantId: big, mode: "live" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(21)
        .explain("executionStats"),
  ],
  [
    "List failed payments (?status=failed)",
    () =>
      models.PaymentIntent.find({ merchantId: big, mode: "live", status: "failed" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(21)
        .explain("executionStats"),
  ],
  [
    "Payments being processed (?status=processing)",
    () =>
      models.PaymentIntent.find({ merchantId: big, mode: "live", status: "processing" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(21)
        .explain("executionStats"),
  ],
  [
    "AI search: largest succeeded payments over ₹10,000",
    () =>
      models.PaymentIntent.find({
        merchantId: big,
        mode: "live",
        status: { $in: ["succeeded"] },
        amount: { $gte: 1_000_000 },
      })
        .sort({ amount: -1, createdAt: -1 })
        .limit(20)
        .explain("executionStats"),
  ],
  [
    "Risk: is this a returning customer?",
    () =>
      models.PaymentIntent.find({
        merchantId: big,
        "customer.email": { $eq: "c123@example.com", $type: "string" },
        status: "succeeded",
        _id: { $ne: "pi_new" },
      })
        .limit(50)
        .explain("executionStats"),
  ],
  [
    "Outbox: next event to dispatch",
    () =>
      models.PaymentEvent.find({
        deliveredAt: null,
        $or: [
          { fanoutClaimedAt: null },
          { fanoutClaimedAt: { $lt: new Date(now.getTime() - 60_000) } },
        ],
      })
        .sort({ createdAt: 1, _id: 1 })
        .limit(1)
        .explain("executionStats"),
  ],
  [
    "Review queue: next case for an analyst",
    () =>
      models.RiskReview.find({ merchantId: big, mode: "live", status: "open", claim: null })
        .sort({ priority: -1, createdAt: 1 })
        .limit(1)
        .explain("executionStats"),
  ],
  [
    "Metrics: open reviews, all merchants",
    () => models.RiskReview.find({ status: "open" }).select({ _id: 1 }).explain("executionStats"),
  ],
  [
    "Reconciler: unfinished gateway payments to re-check",
    () =>
      models.PaymentIntent.find({
        status: { $in: ["requires_payment", "processing", "failed"] },
        "gateway.orderId": { $type: "string" },
        createdAt: { $gte: new Date(now.getTime() - DAY) },
        updatedAt: { $lt: new Date(now.getTime() - 60_000) },
        $or: [
          { "gateway.checkedAt": null },
          { "gateway.checkedAt": { $lt: new Date(now.getTime() - 60_000) } },
        ],
      })
        .sort({ "gateway.checkedAt": 1 })
        .limit(50)
        .explain("executionStats"),
  ],
  [
    "Analytics: 90 days of one merchant, by day",
    () =>
      models.PaymentIntent.aggregate([
        {
          $match: {
            merchantId: big,
            mode: "live",
            createdAt: { $gte: new Date(now.getTime() - 90 * DAY) },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            n: { $sum: 1 },
          },
        },
      ]).explain("executionStats"),
  ],
];

async function main() {
  if (values.seed) await seed(Number(values.payments));
  else await ensureIndexes(models); // the models' current indexes, on data seeded earlier
  const counts = await models.PaymentIntent.estimatedDocumentCount();
  if (counts === 0) {
    console.error("No data: run with --seed first");
    process.exitCode = 1;
    return;
  }
  const plans: Plan[] = [];
  for (const [name, run] of QUERIES) {
    // Twice: the first warms the cache, the second is reported
    await run();
    plans.push(summarize(name, (await run()) as Explained));
  }
  if (values.json) {
    console.log(JSON.stringify({ payments: counts, plans }, null, 2));
  } else {
    console.log(`\n${counts.toLocaleString("en-IN")} payments\n`);
    for (const p of plans) {
      console.log(p.name);
      console.log(`  ${p.plan}   index: ${p.index}`);
      console.log(
        `  keys ${p.keysExamined}, documents ${p.docsExamined}, returned ${p.returned}, ${p.ms} ms\n`,
      );
    }
  }
}

try {
  await main();
} finally {
  await mongo.close();
}
