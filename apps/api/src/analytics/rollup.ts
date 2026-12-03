/**
 * The daily totals: what the pipelines return for each day, stored, so a 90-day chart is one
 * indexed read of 90 small documents instead of three aggregations over every payment.
 */
import { Types, type Model } from "mongoose";

import type { KeyMode, Models } from "../models/index.js";
import { addDays, daysFrom, dayOf, type Day } from "./days.js";
import type { DailyTotal } from "./models.js";
import { computeDays, emptyDay, type DayNumbers, type Scope } from "./pipelines.js";

type Aggregatable = { aggregate: Model<unknown>["aggregate"] };

export type DayKey = { merchantId: string; mode: KeyMode; day: Day };

export const keyOf = (k: DayKey) => `${k.merchantId}:${k.mode}:${k.day}`;

function parseKey(key: string): DayKey {
  const [merchantId = "", mode = "", day = ""] = key.split(":");
  return { merchantId, mode: mode as KeyMode, day };
}

function totalDoc(scope: Scope, day: Day, n: DayNumbers, now: Date) {
  return {
    _id: keyOf({ merchantId: scope.merchantId.toString(), mode: scope.mode, day }),
    merchantId: new Types.ObjectId(scope.merchantId.toString()),
    mode: scope.mode,
    day,
    ...n,
    computedAt: now,
  };
}

/**
 * Recomputes these days from the source collections and stores them. Idempotent: running it
 * twice, or from two processes at once, stores the same numbers. Days of one merchant and
 * mode are computed together (one set of aggregations over their span).
 */
export async function recompute(
  models: Models,
  keys: Iterable<string>,
  timezone: string,
): Promise<number> {
  const byScope = new Map<string, Day[]>();
  for (const key of keys) {
    const k = parseKey(key);
    const scopeKey = `${k.merchantId}:${k.mode}`;
    byScope.set(scopeKey, [...(byScope.get(scopeKey) ?? []), k.day]);
  }
  const now = new Date();
  let written = 0;
  for (const [scopeKey, days] of byScope) {
    const [merchantId = "", mode = ""] = scopeKey.split(":");
    const scope: Scope = { merchantId, mode: mode as KeyMode };
    days.sort();
    // Touched days far apart (a label on an old decision, plus today's payments) shouldn't
    // turn into a scan of every day between: compute spans of nearby days
    const spans: [Day, Day][] = [];
    for (const d of days) {
      const last = spans[spans.length - 1];
      if (last && d <= addDays(last[1], 7)) last[1] = d;
      else spans.push([d, d]);
    }
    const wanted = new Set(days);
    const ops = [];
    for (const [a, b] of spans) {
      const numbers = await computeDays(models, scope, a, b, timezone);
      for (const [day, n] of numbers) {
        if (!wanted.has(day)) continue;
        const doc = totalDoc(scope, day, n, now);
        ops.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
      }
    }
    if (ops.length) {
      await models.DailyTotal.bulkWrite(ops, { ordered: false });
      written += ops.length;
    }
  }
  return written;
}

/**
 * Recomputes every merchant's last `days` days from scratch: on first start, and when the
 * change stream can't resume (it was down longer than the oplog keeps history).
 */
export async function rebuild(
  models: Models,
  timezone: string,
  days: number,
  now = new Date(),
): Promise<number> {
  const to = dayOf(now, timezone);
  const from = addDays(to, -(days - 1));
  const since = new Date(now.getTime() - (days + 1) * 86_400_000);
  // Who had any activity in the window
  const scopes = new Map<string, Scope>();
  const sources: Aggregatable[] = [models.PaymentIntent, models.Refund, models.RiskDecision];
  for (const model of sources) {
    const rows = await model.aggregate<{ _id: { merchantId: Types.ObjectId; mode: KeyMode } }>([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { merchantId: "$merchantId", mode: "$mode" } } },
    ]);
    for (const { _id } of rows) {
      scopes.set(`${_id.merchantId.toString()}:${_id.mode}`, {
        merchantId: _id.merchantId.toString(),
        mode: _id.mode,
      });
    }
  }
  let written = 0;
  const stamp = new Date();
  for (const scope of scopes.values()) {
    const numbers = await computeDays(models, scope, from, to, timezone);
    const ops = [...numbers].map(([day, n]) => {
      const doc = totalDoc(scope, day, n, stamp);
      return { replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } };
    });
    if (ops.length) await models.DailyTotal.bulkWrite(ops, { ordered: false });
    written += ops.length;
  }
  return written;
}

/** The stored days of a range, with zeros for days nothing has happened on */
export async function readDays(
  models: Models,
  scope: Scope,
  from: Day,
  to: Day,
): Promise<{ days: Map<Day, DayNumbers>; computedAt: Date | null }> {
  const rows = await models.DailyTotal.find({
    merchantId: new Types.ObjectId(scope.merchantId.toString()),
    mode: scope.mode,
    day: { $gte: from, $lte: to },
  }).lean<DailyTotal[]>();
  const days = new Map<Day, DayNumbers>(daysFrom(from, to).map((d) => [d, emptyDay()]));
  let computedAt: Date | null = null;
  for (const r of rows) {
    days.set(r.day, { payments: r.payments, refunds: r.refunds, risk: r.risk } as DayNumbers);
    if (!computedAt || r.computedAt > computedAt) computedAt = r.computedAt;
  }
  return { days, computedAt };
}
