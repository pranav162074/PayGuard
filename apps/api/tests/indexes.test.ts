import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { returningCustomerFilter } from "../src/risk/engine.js";
import { startTestApp, type TestApp } from "./helpers.js";

/**
 * The hot queries use the indexes meant for them. Found with src/scripts/explain.ts, which
 * shows the before and after on 200,000 payments (loadtest/RESULTS.md); these guard against a
 * query or an index changing so that MongoDB quietly falls back to reading everything.
 */
let t: TestApp;
const merchantId = new Types.ObjectId();
const STATUSES = ["succeeded", "succeeded", "succeeded", "failed", "canceled", "requires_payment"];

beforeAll(async () => {
  t = await startTestApp();
  const now = Date.now();
  const docs = Array.from({ length: 3000 }, (_, i) => ({
    _id: `pi_idx${i}`,
    merchantId,
    mode: "live",
    amount: 100 + ((i * 7919) % 500_000),
    currency: "INR",
    status: STATUSES[i % STATUSES.length],
    customer: { email: `c${i % 400}@example.com`, phone: null },
    clientSecret: `pi_idx${i}_secret`,
    amountRefunded: 0,
    metadata: {},
    version: 1,
    createdAt: new Date(now - i * 60_000),
    updatedAt: new Date(now - i * 60_000),
  }));
  await t.app.locals.models.PaymentIntent.collection.insertMany(docs as never[]);
});

afterAll(async () => {
  await t.close();
});

type Plan = { stage: string; indexName?: string; inputStage?: Plan; inputStages?: Plan[] };

function indexes(plan: Plan | undefined): string[] {
  if (!plan) return [];
  return [
    ...(plan.indexName ? [plan.indexName] : []),
    ...indexes(plan.inputStage),
    ...(plan.inputStages ?? []).flatMap(indexes),
  ];
}

async function explain(query: { explain: (v: string) => Promise<unknown> }) {
  const e = (await query.explain("executionStats")) as {
    queryPlanner: { winningPlan: Plan & { queryPlan?: Plan } };
    executionStats: { totalDocsExamined: number; nReturned: number };
  };
  const plan = e.queryPlanner.winningPlan.queryPlan ?? e.queryPlanner.winningPlan;
  return { indexes: indexes(plan), ...e.executionStats };
}

describe("hot queries use their indexes", () => {
  it("the risk engine's returning-customer check reads only that customer's payments", async () => {
    const filter = returningCustomerFilter({ _id: "pi_new", merchantId }, "c7@example.com");
    const plan = await explain(t.app.locals.models.PaymentIntent.find(filter).limit(50));
    expect(plan.indexes).toEqual(["merchantId_1_customer.email_1_status_1"]);
    expect(plan.totalDocsExamined).toBe(plan.nReturned);
  });

  it("listing payments by status reads only that status", async () => {
    const plan = await explain(
      t.app.locals.models.PaymentIntent.find({ merchantId, mode: "live", status: "canceled" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(21),
    );
    expect(plan.indexes).toEqual(["merchantId_1_mode_1_status_1_createdAt_-1__id_-1"]);
    expect(plan.totalDocsExamined).toBe(21);
  });

  it("the AI search's largest-first sort comes from an index, not memory", async () => {
    const plan = await explain(
      t.app.locals.models.PaymentIntent.find({ merchantId, mode: "live" })
        .sort({ amount: -1, createdAt: -1 })
        .limit(20),
    );
    expect(plan.indexes).toEqual(["merchantId_1_mode_1_amount_-1_createdAt_-1"]);
    expect(plan.totalDocsExamined).toBe(20);
  });
});
