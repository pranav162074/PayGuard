/**
 * Trains a risk model: rows → boosted trees → thresholds → a report against the rules.
 *
 * Rows are split by time, never at random: the first 70% train, the next 15% choose when to
 * stop and where to set the thresholds, the last 15% are only looked at once, for the report.
 * A random split would let the model see the same card-testing burst in training and test,
 * and report numbers it can't reach on next week's traffic.
 *
 * Thresholds are set by what they cost, not at 0.5:
 * - review: as many flags as fit in REVIEW_FPR of good customers (2%: a reviewer's day)
 * - block: only where BLOCK_PRECISION of what's flagged is fraud (a block loses a sale
 *   for certain), and only if that's reachable at all; otherwise the model never blocks
 */
import { createHash } from "node:crypto";

import { contributions, predict, train, type Booster, type TrainOptions } from "./gbdt.js";
import {
  averagePrecision,
  confusion,
  rates,
  rocAuc,
  thresholdForFpr,
  thresholdForPrecision,
  type Rates,
} from "./metrics.js";
import type { Row } from "./replay.js";
import { COLUMN_NAMES, FEATURE_SET, toVector } from "./vector.js";

export const REVIEW_FPR = 0.02;
export const BLOCK_PRECISION = 0.97;
const BLOCK_MAX_FPR = 0.002;

export type Thresholds = { review: number; block: number | null };

export type Evaluation = {
  rows: number;
  fraud: number;
  rocAuc: number;
  averagePrecision: number;
  /** The model alone, at its review threshold (review or block) */
  model: Rates;
  /** The model's blocks alone */
  modelBlock: Rates | null;
  /** The built-in rules alone (review or block) */
  rules: Rates;
  /** Rules and model together, as the engine runs them: either can flag */
  combined: Rates;
  /** The model's catch rate at the rules' false-positive rate: the like-for-like comparison */
  modelAtRulesFpr: Rates;
  scenarios: Record<string, { rows: number; rules: number; model: number; combined: number }>;
};

export type ModelArtifact = {
  version: string;
  algorithm: "gbdt";
  featureSet: string;
  columns: string[];
  booster: Booster;
  thresholds: Thresholds;
  importance: { feature: string; share: number }[];
  evaluation: Evaluation;
  training: {
    rows: number;
    fraudRate: number;
    labelledRows: number;
    trees: number;
    options: Partial<TrainOptions>;
    source: string;
    durationMs: number;
    trainedAt: string;
  };
};

export function evaluate(booster: Booster, thresholds: Thresholds, rows: Row[]): Evaluation {
  const fraud = rows.map((r) => r.fraud);
  const scores = rows.map((r) => predict(booster, toVector(r.features)));
  const modelFlag = scores.map((s) => s >= thresholds.review);
  const rulesFlag = rows.map((r) => r.rules !== "allow");
  const combinedFlag = modelFlag.map((m, i) => m || (rulesFlag[i] ?? false));
  const rulesRates = rates(confusion(rulesFlag, fraud));
  const atRulesFpr = thresholdForFpr(scores, fraud, rulesRates.falsePositiveRate);
  const scenarios: Evaluation["scenarios"] = {};
  rows.forEach((r, i) => {
    const s = (scenarios[r.scenario] ??= { rows: 0, rules: 0, model: 0, combined: 0 });
    s.rows += 1;
    if (rulesFlag[i]) s.rules += 1;
    if (modelFlag[i]) s.model += 1;
    if (combinedFlag[i]) s.combined += 1;
  });
  return {
    rows: rows.length,
    fraud: fraud.filter(Boolean).length,
    rocAuc: rocAuc(scores, fraud),
    averagePrecision: averagePrecision(scores, fraud),
    model: rates(confusion(modelFlag, fraud)),
    modelBlock:
      thresholds.block === null
        ? null
        : rates(
            confusion(
              scores.map((s) => s >= (thresholds.block ?? 1)),
              fraud,
            ),
          ),
    rules: rulesRates,
    combined: rates(confusion(combinedFlag, fraud)),
    modelAtRulesFpr: rates(
      confusion(
        scores.map((s) => atRulesFpr !== null && s >= atRulesFpr),
        fraud,
      ),
    ),
    scenarios,
  };
}

export function splitByTime(rows: Row[]): { train: Row[]; valid: Row[]; test: Row[] } {
  // Simulated and real (labelled) rows cover different periods: each is split on its own,
  // or every real row would land in the test set
  const out = { train: [] as Row[], valid: [] as Row[], test: [] as Row[] };
  for (const labelled of [false, true]) {
    const sorted = rows
      .filter((r) => (r.scenario === "labelled") === labelled)
      .sort((a, b) => a.at - b.at);
    const a = Math.floor(sorted.length * 0.7);
    const b = Math.floor(sorted.length * 0.85);
    out.train.push(...sorted.slice(0, a));
    out.valid.push(...sorted.slice(a, b));
    out.test.push(...sorted.slice(b));
  }
  return out;
}

const dataset = (rows: Row[]) => ({
  x: rows.map((r) => toVector(r.features)),
  y: Uint8Array.from(rows, (r) => (r.fraud ? 1 : 0)),
});

export function trainModel(
  rows: Row[],
  options: Partial<TrainOptions> & { source?: string } = {},
): ModelArtifact {
  const started = Date.now();
  const { source = "synthetic", ...trainOptions } = options;
  const split = splitByTime(rows);
  const valid = dataset(split.valid);
  const result = train(dataset(split.train), valid, trainOptions);
  const booster = result.booster;

  const validScores = split.valid.map((r) => predict(booster, toVector(r.features)));
  const validFraud = split.valid.map((r) => r.fraud);
  const review = thresholdForFpr(validScores, validFraud, REVIEW_FPR) ?? 1;
  let block = thresholdForPrecision(validScores, validFraud, BLOCK_PRECISION);
  if (block !== null) {
    const blockFpr = rates(
      confusion(
        validScores.map((s) => s >= (block ?? 1)),
        validFraud,
      ),
    );
    if (blockFpr.falsePositiveRate > BLOCK_MAX_FPR) block = null;
  }
  // A block threshold below review would make every review a block
  const thresholds: Thresholds = { review, block: block === null ? null : Math.max(block, review) };

  const totalGain = booster.gain.reduce((a, b) => a + b, 0) || 1;
  const importance = COLUMN_NAMES.map((feature, i) => ({
    feature,
    share: Math.round(((booster.gain[i] ?? 0) / totalGain) * 1000) / 1000,
  }))
    .filter((f) => f.share > 0)
    .sort((a, b) => b.share - a.share);

  const trainedAt = new Date().toISOString();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(booster.trees))
    .digest("hex")
    .slice(0, 6);
  const fraudRows = rows.filter((r) => r.fraud).length;
  return {
    version: `gbdt-${trainedAt.slice(0, 10).replaceAll("-", "")}-${fingerprint}`,
    algorithm: "gbdt",
    featureSet: FEATURE_SET,
    columns: COLUMN_NAMES,
    booster,
    thresholds,
    importance,
    evaluation: evaluate(booster, thresholds, split.test),
    training: {
      rows: rows.length,
      fraudRate: Math.round((fraudRows / Math.max(rows.length, 1)) * 10_000) / 10_000,
      labelledRows: rows.filter((r) => r.scenario === "labelled").length,
      trees: booster.trees.length,
      options: trainOptions,
      source,
      durationMs: Date.now() - started,
      trainedAt,
    },
  };
}

/** The features that pushed a score up most, for a reason a person can read */
export function topContributions(
  booster: Booster,
  vector: Float64Array,
  count = 3,
): { feature: string; logOdds: number }[] {
  const c = contributions(booster, vector);
  return COLUMN_NAMES.map((feature, i) => ({
    feature,
    logOdds: Math.round((c[i] ?? 0) * 100) / 100,
  }))
    .filter((x) => x.logOdds > 0)
    .sort((a, b) => b.logOdds - a.logOdds)
    .slice(0, count);
}
