/**
 * How good a fraud model is, in the terms that matter for payments:
 *
 * - catch rate (recall): of the fraud, how much was flagged
 * - false-positive rate: of the good customers, how many were put through review or blocked
 * - precision: of what was flagged, how much was fraud (how much reviewers' time is wasted)
 *
 * And threshold-free summaries for comparing models: ROC AUC and average precision (the
 * area under the precision-recall curve, the honest one when fraud is a few percent).
 */
export type Confusion = { tp: number; fp: number; tn: number; fn: number };

export type Rates = {
  catchRate: number;
  falsePositiveRate: number;
  precision: number;
  flagged: number;
};

export function rates(c: Confusion): Rates {
  const div = (a: number, b: number) => (b === 0 ? 0 : a / b);
  return {
    catchRate: div(c.tp, c.tp + c.fn),
    falsePositiveRate: div(c.fp, c.fp + c.tn),
    precision: div(c.tp, c.tp + c.fp),
    flagged: c.tp + c.fp,
  };
}

export function confusion(flagged: boolean[], fraud: boolean[]): Confusion {
  const c: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  flagged.forEach((f, i) => {
    if (fraud[i]) {
      if (f) c.tp += 1;
      else c.fn += 1;
    } else if (f) c.fp += 1;
    else c.tn += 1;
  });
  return c;
}

/** Probability a random fraud scores above a random good payment (ties count half) */
export function rocAuc(scores: number[], fraud: boolean[]): number {
  const order = scores.map((s, i) => [s, i] as const).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  let positives = 0;
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]?.[0] === order[i]?.[0]) j += 1;
    const averageRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      if (fraud[order[k]?.[1] ?? 0]) {
        rankSum += averageRank;
        positives += 1;
      }
    }
    i = j + 1;
  }
  const negatives = order.length - positives;
  if (positives === 0 || negatives === 0) return Number.NaN;
  return (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/** Mean precision at each fraud's rank: area under the precision-recall curve */
export function averagePrecision(scores: number[], fraud: boolean[]): number {
  const order = scores.map((s, i) => [s, i] as const).sort((a, b) => b[0] - a[0]);
  const positives = fraud.filter(Boolean).length;
  if (positives === 0) return Number.NaN;
  let hits = 0;
  let sum = 0;
  order.forEach(([, index], rank) => {
    if (fraud[index]) {
      hits += 1;
      sum += hits / (rank + 1);
    }
  });
  return sum / positives;
}

/**
 * The lowest score threshold whose false-positive rate stays within maxFpr (null if even
 * the highest score is over it). Flagging is score >= threshold.
 */
export function thresholdForFpr(scores: number[], fraud: boolean[], maxFpr: number): number | null {
  const negatives = fraud.filter((f) => !f).length;
  const sorted = scores.map((s, i) => [s, fraud[i] ?? false] as const).sort((a, b) => b[0] - a[0]);
  let fp = 0;
  let threshold: number | null = null;
  let i = 0;
  while (i < sorted.length) {
    const score = sorted[i]?.[0] ?? 0;
    let j = i;
    let groupFp = 0;
    while (j < sorted.length && sorted[j]?.[0] === score) {
      if (!sorted[j]?.[1]) groupFp += 1;
      j += 1;
    }
    if ((fp + groupFp) / Math.max(negatives, 1) > maxFpr) break;
    fp += groupFp;
    threshold = score;
    i = j;
  }
  return threshold;
}

/**
 * The lowest threshold at which at least minPrecision of what's flagged is fraud, with at
 * least minFlagged flagged (so one lucky case doesn't set it). Null if none reaches it.
 */
export function thresholdForPrecision(
  scores: number[],
  fraud: boolean[],
  minPrecision: number,
  minFlagged = 10,
): number | null {
  const sorted = scores.map((s, i) => [s, fraud[i] ?? false] as const).sort((a, b) => b[0] - a[0]);
  let tp = 0;
  let flagged = 0;
  let best: number | null = null;
  let i = 0;
  while (i < sorted.length) {
    const score = sorted[i]?.[0] ?? 0;
    while (i < sorted.length && sorted[i]?.[0] === score) {
      if (sorted[i]?.[1]) tp += 1;
      flagged += 1;
      i += 1;
    }
    if (flagged >= minFlagged && tp / flagged >= minPrecision) best = score;
  }
  return best;
}
