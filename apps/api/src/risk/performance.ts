/**
 * Catch-rate tracking: of the payments whose truth is known (labelled fraud or legit), how
 * much fraud did each part of the engine flag, and how many good customers did it bother?
 *
 * Reported side by side for the final decision, the rules alone, the active model, and the
 * shadow model, on the same labelled payments. That is how a shadow model earns promotion:
 * by catching more on real traffic at no more false positives, not by its training report.
 *
 * Computed by one aggregation over labelled decisions (indexed on label), per merchant for
 * the API, across all merchants for `npm run model -- report`.
 */
import type { Types } from "mongoose";

import type { Models } from "../models/index.js";

export type SystemRates = {
  fraud: number;
  legit: number;
  caught: number;
  falseAlarms: number;
  catchRate: number | null;
  falsePositiveRate: number | null;
  precision: number | null;
};

export type Performance = {
  from: string;
  to: string;
  labelled: { fraud: number; legit: number };
  decision: SystemRates;
  rules: SystemRates;
  models: (SystemRates & { version: string; role: "active" | "shadow" })[];
};

type Count = { fraud: number; legit: number; caught: number; falseAlarms: number };

function toRates(c: Count): SystemRates {
  const div = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 10_000) / 10_000);
  return {
    ...c,
    catchRate: div(c.caught, c.fraud),
    falsePositiveRate: div(c.falseAlarms, c.legit),
    precision: div(c.caught, c.caught + c.falseAlarms),
  };
}

const flagged = (expr: unknown) => ({ $cond: [{ $in: [expr, ["review", "block"]] }, 1, 0] });

/** Sums of "flagged and fraud" and "flagged and legit" for a 0/1 flag expression */
const tally = (flag: unknown) => ({
  fraud: { $sum: { $cond: [{ $eq: ["$label.value", "fraud"] }, 1, 0] } },
  legit: { $sum: { $cond: [{ $eq: ["$label.value", "legit"] }, 1, 0] } },
  caught: { $sum: { $cond: [{ $eq: ["$label.value", "fraud"] }, flag, 0] } },
  falseAlarms: { $sum: { $cond: [{ $eq: ["$label.value", "legit"] }, flag, 0] } },
});

export async function performance(
  models: Models,
  filter: { merchantId?: Types.ObjectId; mode?: string; from: Date; to: Date },
): Promise<Performance> {
  const match: Record<string, unknown> = {
    label: { $type: "object" },
    createdAt: { $gte: filter.from, $lt: filter.to },
  };
  if (filter.merchantId) match.merchantId = filter.merchantId;
  if (filter.mode) match.mode = filter.mode;

  // What the rules alone said: the strictest action among rule and list reasons. An allow
  // list or a merchant's allow rule vouching past a review counts as not flagged
  const rulesAction = {
    $let: {
      vars: {
        own: {
          $filter: {
            input: "$reasons",
            cond: { $in: ["$$this.source", ["builtin", "merchant", "list"]] },
          },
        },
      },
      in: {
        $switch: {
          branches: [
            { case: { $in: ["block", "$$own.action"] }, then: "block" },
            {
              case: {
                $and: [
                  { $in: ["review", "$$own.action"] },
                  { $not: [{ $in: ["allow", "$$own.action"] }] },
                ],
              },
              then: "review",
            },
          ],
          default: "allow",
        },
      },
    },
  };

  const [result] = await models.RiskDecision.aggregate<{
    overall: (Count & { rules: Count })[];
    active: (Count & { _id: string })[];
    shadow: (Count & { _id: string })[];
  }>([
    { $match: match },
    {
      $facet: {
        overall: [
          {
            $group: {
              _id: null,
              ...tally(flagged("$decision")),
              rulesCaught: {
                $sum: { $cond: [{ $eq: ["$label.value", "fraud"] }, flagged(rulesAction), 0] },
              },
              rulesFalseAlarms: {
                $sum: { $cond: [{ $eq: ["$label.value", "legit"] }, flagged(rulesAction), 0] },
              },
            },
          },
          {
            $project: {
              fraud: 1,
              legit: 1,
              caught: 1,
              falseAlarms: 1,
              rules: {
                fraud: "$fraud",
                legit: "$legit",
                caught: "$rulesCaught",
                falseAlarms: "$rulesFalseAlarms",
              },
            },
          },
        ],
        active: [
          { $match: { model: { $type: "object" } } },
          { $group: { _id: "$model.version", ...tally(flagged("$model.action")) } },
        ],
        shadow: [
          { $match: { shadow: { $type: "object" } } },
          { $group: { _id: "$shadow.version", ...tally(flagged("$shadow.action")) } },
        ],
      },
    },
  ]);

  const empty: Count = { fraud: 0, legit: 0, caught: 0, falseAlarms: 0 };
  const overall = result?.overall[0] ?? { ...empty, rules: empty };
  const versions = (rows: (Count & { _id: string })[] | undefined, role: "active" | "shadow") =>
    (rows ?? [])
      .sort((a, b) => b.fraud + b.legit - (a.fraud + a.legit))
      .map(({ _id, ...count }) => ({ version: _id, role, ...toRates(count) }));
  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    labelled: { fraud: overall.fraud, legit: overall.legit },
    decision: toRates(overall),
    rules: toRates(overall.rules),
    models: [...versions(result?.active, "active"), ...versions(result?.shadow, "shadow")],
  };
}
