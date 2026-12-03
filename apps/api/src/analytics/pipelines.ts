/**
 * The analytics numbers, computed from the source collections with aggregation pipelines.
 * The single definition of every metric: the daily totals (rollup.ts) store exactly what
 * these return, and ?source=live runs them directly, so the two can be compared.
 */
import { Types, type PipelineStage } from "mongoose";

import type { KeyMode, Models } from "../models/index.js";
import { daysFrom, rangeOf, type Day } from "./days.js";

export type DayNumbers = {
  payments: {
    created: number;
    succeeded: number;
    failed: number;
    canceled: number;
    /** Not finished: waiting for the customer, or with the bank */
    open: number;
    /** Gross volume: what succeeded payments took, in paise */
    volume: number;
    /** PayGuard's fees on them */
    fees: number;
  };
  refunds: { count: number; amount: number };
  risk: {
    decisions: number;
    allow: number;
    review: number;
    block: number;
    /** Decisions labelled afterwards: confirmed fraud (a reviewer, the merchant, a chargeback) */
    fraud: number;
    legit: number;
  };
};

export const emptyDay = (): DayNumbers => ({
  payments: { created: 0, succeeded: 0, failed: 0, canceled: 0, open: 0, volume: 0, fees: 0 },
  refunds: { count: 0, amount: 0 },
  risk: { decisions: 0, allow: 0, review: 0, block: 0, fraud: 0, legit: 0 },
});

export type Scope = { merchantId: string | Types.ObjectId; mode: KeyMode };

const isStatus = (status: string) => ({ $cond: [{ $eq: ["$status", status] }, 1, 0] });
const amountIf = (status: string, field: string) => ({
  $cond: [{ $eq: ["$status", status] }, { $ifNull: [field, 0] }, 0],
});

/**
 * The pipelines for one merchant, mode and range, grouped by day in the zone. Each starts
 * with a $match on { merchantId, mode, createdAt } that the collections' indexes serve.
 */
export function dailyPipelines(scope: Scope, from: Day, to: Day, timezone: string) {
  const { start, end } = rangeOf(from, to, timezone);
  const match: PipelineStage.Match = {
    $match: {
      merchantId: new Types.ObjectId(scope.merchantId.toString()),
      mode: scope.mode,
      createdAt: { $gte: start, $lt: end },
    },
  };
  const day = { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone } };
  const payments: PipelineStage[] = [
    match,
    {
      $group: {
        _id: day,
        created: { $sum: 1 },
        succeeded: { $sum: isStatus("succeeded") },
        failed: { $sum: isStatus("failed") },
        canceled: { $sum: isStatus("canceled") },
        open: {
          $sum: { $cond: [{ $in: ["$status", ["requires_payment", "processing"]] }, 1, 0] },
        },
        volume: { $sum: amountIf("succeeded", "$amount") },
        fees: { $sum: amountIf("succeeded", "$fee") },
      },
    },
  ];
  const refunds: PipelineStage[] = [
    // A failed refund gave nothing back (its ledger entry was reversed)
    { $match: { ...match.$match, status: { $in: ["pending", "succeeded"] } } },
    { $group: { _id: day, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
  ];
  const risk: PipelineStage[] = [
    match,
    {
      $group: {
        _id: day,
        decisions: { $sum: 1 },
        allow: { $sum: { $cond: [{ $eq: ["$decision", "allow"] }, 1, 0] } },
        review: { $sum: { $cond: [{ $eq: ["$decision", "review"] }, 1, 0] } },
        block: { $sum: { $cond: [{ $eq: ["$decision", "block"] }, 1, 0] } },
        fraud: { $sum: { $cond: [{ $eq: ["$label.value", "fraud"] }, 1, 0] } },
        legit: { $sum: { $cond: [{ $eq: ["$label.value", "legit"] }, 1, 0] } },
      },
    },
  ];
  return { payments, refunds, risk };
}

type Grouped<T> = T & { _id: Day };

/** Every day of the range, with zeros where nothing happened */
export async function computeDays(
  models: Models,
  scope: Scope,
  from: Day,
  to: Day,
  timezone: string,
): Promise<Map<Day, DayNumbers>> {
  const p = dailyPipelines(scope, from, to, timezone);
  const [payments, refunds, risk] = await Promise.all([
    models.PaymentIntent.aggregate<Grouped<DayNumbers["payments"]>>(p.payments),
    models.Refund.aggregate<Grouped<DayNumbers["refunds"]>>(p.refunds),
    models.RiskDecision.aggregate<Grouped<DayNumbers["risk"]>>(p.risk),
  ]);
  const out = new Map<Day, DayNumbers>(daysFrom(from, to).map((d) => [d, emptyDay()]));
  const at = (d: Day) => {
    let row = out.get(d);
    if (!row) {
      row = emptyDay();
      out.set(d, row);
    }
    return row;
  };
  for (const { _id, ...rest } of payments) at(_id).payments = rest;
  for (const { _id, ...rest } of refunds) at(_id).refunds = rest;
  for (const { _id, ...rest } of risk) at(_id).risk = rest;
  return out;
}

export type Rates = {
  /** Succeeded out of finished attempts (succeeded + failed); abandoned ones don't count */
  success_rate: number | null;
  /** Succeeded out of all payments started */
  conversion_rate: number | null;
  /** Share of risk decisions that blocked the payment */
  block_rate: number | null;
  review_rate: number | null;
  /** Share of risk decisions later confirmed as fraud */
  fraud_rate: number | null;
  /** Refunded, as a share of volume */
  refund_rate: number | null;
};

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;

export function ratesOf(n: DayNumbers): Rates {
  return {
    success_rate: ratio(n.payments.succeeded, n.payments.succeeded + n.payments.failed),
    conversion_rate: ratio(n.payments.succeeded, n.payments.created),
    block_rate: ratio(n.risk.block, n.risk.decisions),
    review_rate: ratio(n.risk.review, n.risk.decisions),
    fraud_rate: ratio(n.risk.fraud, n.risk.decisions),
    refund_rate: ratio(n.refunds.amount, n.payments.volume),
  };
}

export function sumDays(days: Iterable<DayNumbers>): DayNumbers {
  const total = emptyDay();
  for (const d of days) {
    for (const group of ["payments", "refunds", "risk"] as const) {
      const into = total[group] as Record<string, number>;
      for (const [k, v] of Object.entries(d[group])) into[k] = (into[k] ?? 0) + v;
    }
  }
  return total;
}

/** What a range looked like by payment method, decline reason and risk rule */
export async function breakdown(
  models: Models,
  scope: Scope,
  from: Day,
  to: Day,
  timezone: string,
) {
  const { start, end } = rangeOf(from, to, timezone);
  const match = {
    merchantId: new Types.ObjectId(scope.merchantId.toString()),
    mode: scope.mode,
    createdAt: { $gte: start, $lt: end },
  };
  const [methods, failures, rules] = await Promise.all([
    models.PaymentIntent.aggregate<{
      _id: string | null;
      succeeded: number;
      failed: number;
      volume: number;
    }>([
      { $match: { ...match, status: { $in: ["succeeded", "failed"] } } },
      {
        $group: {
          _id: "$gateway.method",
          succeeded: { $sum: isStatus("succeeded") },
          failed: { $sum: isStatus("failed") },
          volume: { $sum: amountIf("succeeded", "$amount") },
        },
      },
      { $sort: { volume: -1, succeeded: -1 } },
    ]),
    models.PaymentIntent.aggregate<{ _id: string | null; count: number }>([
      { $match: { ...match, status: "failed" } },
      { $group: { _id: "$failureReason", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 10 },
    ]),
    // Which rules stopped payments: each decision counted once per rule that fired
    models.RiskDecision.aggregate<{
      _id: string;
      name: string;
      review: number;
      block: number;
      fraud: number;
    }>([
      { $match: { ...match, decision: { $in: ["review", "block"] } } },
      { $unwind: "$reasons" },
      { $match: { "reasons.action": { $in: ["review", "block"] } } },
      {
        $group: {
          _id: "$reasons.rule",
          name: { $first: "$reasons.name" },
          review: { $sum: { $cond: [{ $eq: ["$reasons.action", "review"] }, 1, 0] } },
          block: { $sum: { $cond: [{ $eq: ["$reasons.action", "block"] }, 1, 0] } },
          fraud: { $sum: { $cond: [{ $eq: ["$label.value", "fraud"] }, 1, 0] } },
        },
      },
      { $sort: { block: -1, review: -1, _id: 1 } },
      { $limit: 10 },
    ]),
  ]);
  return {
    methods: methods.map((m) => ({
      method: m._id ?? "unknown",
      succeeded: m.succeeded,
      failed: m.failed,
      volume: m.volume,
      success_rate: ratio(m.succeeded, m.succeeded + m.failed),
    })),
    failure_reasons: failures.map((f) => ({ reason: f._id ?? "unknown", count: f.count })),
    risk_rules: rules.map((r) => ({
      rule: r._id,
      name: r.name,
      review: r.review,
      block: r.block,
      // Of the payments this rule stopped, how many were later confirmed as fraud
      confirmed_fraud: r.fraud,
    })),
  };
}
