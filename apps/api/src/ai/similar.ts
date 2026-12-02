/**
 * Similar past cases: the nearest earlier payments, with a known outcome, to this one.
 *
 * "Near" in the risk model's own feature space (risk/model/vector.ts): the same columns the
 * model scores, each standardised over the comparison pool, so a count of attempts and a
 * log-amount weigh alike. Missing values (no email, so no email velocity) count as average,
 * not as zero.
 *
 * It is exact k-nearest-neighbours over the merchant's most recent labelled decisions (up
 * to POOL), computed in the API. MongoDB's own vector search needs Atlas (or a separate
 * search process) that a local replica set doesn't have, and at a few thousand labelled
 * cases per merchant an exact scan is a few milliseconds: no approximation needed.
 */
import type { Models } from "../models/index.js";
import type { RiskDecision } from "../risk/models.js";
import { toVector } from "../risk/model/vector.js";
import type { Features } from "../risk/rules.js";

export const POOL = 5000;

export type SimilarCase = {
  decisionId: string;
  paymentIntentId: string;
  label: "fraud" | "legit";
  labelSource: string;
  amount: number;
  decision: string;
  distance: number;
  createdAt: Date;
};

type Candidate = Pick<
  RiskDecision,
  "_id" | "paymentIntentId" | "label" | "decision" | "createdAt"
> & {
  features: Features;
};

/** Pure: the k nearest of the pool to the target, by standardised Euclidean distance */
export function nearest(target: Features, pool: Pick<Candidate, "features">[], k: number) {
  const vectors = pool.map((c) => toVector(c.features));
  const t = toVector(target);
  const width = t.length;
  const mean = new Float64Array(width);
  const std = new Float64Array(width);
  for (let j = 0; j < width; j += 1) {
    const values = vectors.map((v) => v[j] ?? Number.NaN).filter((x) => !Number.isNaN(x));
    const m = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    const variance = values.length
      ? values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length
      : 0;
    mean[j] = m;
    std[j] = Math.sqrt(variance) || 1;
  }
  const z = (v: Float64Array) =>
    Float64Array.from(v, (x, j) => (Number.isNaN(x) ? 0 : (x - (mean[j] ?? 0)) / (std[j] ?? 1)));
  const zt = z(t);
  return vectors
    .map((v, i) => {
      const zv = z(v);
      let d = 0;
      for (let j = 0; j < width; j += 1) d += ((zt[j] ?? 0) - (zv[j] ?? 0)) ** 2;
      return { index: i, distance: Math.sqrt(d) };
    })
    .sort((a, b) => a.distance - b.distance)
    .slice(0, k);
}

export async function similarCases(
  models: Models,
  decision: Pick<RiskDecision, "_id" | "merchantId" | "mode" | "features" | "paymentIntentId">,
  k = 5,
): Promise<SimilarCase[]> {
  const pool = await models.RiskDecision.find({
    merchantId: decision.merchantId,
    mode: decision.mode,
    label: { $type: "object" },
    degraded: false,
    _id: { $ne: decision._id },
    paymentIntentId: { $ne: decision.paymentIntentId },
  })
    .sort({ createdAt: -1 })
    .limit(POOL)
    .select({ features: 1, label: 1, paymentIntentId: 1, decision: 1, createdAt: 1 })
    .lean<Candidate[]>();
  if (pool.length === 0) return [];
  return nearest(decision.features as Features, pool, k).map(({ index, distance }) => {
    const c = pool[index] as Candidate;
    return {
      decisionId: c._id,
      paymentIntentId: c.paymentIntentId,
      label: c.label?.value === "fraud" ? "fraud" : "legit",
      labelSource: c.label?.source ?? "merchant",
      amount: Number(c.features.amount ?? 0),
      decision: c.decision,
      distance: Math.round(distance * 1000) / 1000,
      createdAt: c.createdAt,
    };
  });
}
