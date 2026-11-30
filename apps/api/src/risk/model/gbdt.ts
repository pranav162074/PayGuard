/**
 * Gradient-boosted decision trees for binary classification, in plain TypeScript.
 *
 * The same algorithm as XGBoost and LightGBM, at the scale this needs (tens of thousands of
 * rows, about twenty features): each tree fits the gradient of the log loss of the trees
 * before it, using second-order (Newton) steps. Trees, not a linear model, because fraud is
 * about combinations: a new device is nothing, a large amount is nothing, a new device with a
 * large amount at 3 a.m. on a customer's account is something.
 *
 * - Histogram splits: each feature is cut into up to 64 quantile bins once, then each node
 *   only sums gradients per bin, so a split search is O(rows), not O(rows log rows).
 * - Missing values (NaN) get their own bin, and each split learns which side they go to.
 * - L2-regularised leaves, a minimum hessian per child, row subsampling, shrinkage, and early
 *   stopping on a validation set.
 *
 * A trained model is plain JSON (arrays of numbers), so it's stored in MongoDB, versioned,
 * and scored without any native code. Scoring a payment is a few hundred comparisons:
 * microseconds.
 */
import { Random } from "./random.js";

export type TrainOptions = {
  trees: number;
  maxDepth: number;
  learningRate: number;
  /** L2 penalty on leaf values */
  lambda: number;
  /** Minimum sum of hessians in a child: stops splits that isolate a handful of rows */
  minChildWeight: number;
  /** Share of rows each tree sees */
  subsample: number;
  maxBins: number;
  /** Stop when validation loss hasn't improved for this many trees */
  earlyStopping: number;
  seed: number;
};

export const DEFAULT_TRAIN: TrainOptions = {
  trees: 300,
  maxDepth: 4,
  learningRate: 0.08,
  lambda: 1,
  minChildWeight: 2,
  subsample: 0.8,
  maxBins: 64,
  earlyStopping: 30,
  seed: 11,
};

/** A tree, flattened: node i is a leaf when feature[i] is -1 */
export type Tree = {
  feature: number[];
  threshold: number[];
  /** 1: missing values go left */
  missingLeft: number[];
  left: number[];
  right: number[];
  /** The node's output (log-odds); at internal nodes, what it would output as a leaf.
   * Used to explain a score: each split's contribution is child value - parent value */
  value: number[];
};

export type Booster = {
  baseScore: number;
  trees: Tree[];
  /** Total loss reduction from splits on each feature */
  gain: number[];
};

export type Dataset = { x: Float64Array[]; y: Uint8Array };

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

type Bins = { cuts: Float64Array[]; binned: Uint8Array[] };

/** Quantile cut points per feature; row i's bin for feature f is binned[f][i] */
function makeBins(x: Float64Array[], maxBins: number): Bins {
  const features = x[0]?.length ?? 0;
  const cuts: Float64Array[] = [];
  const binned: Uint8Array[] = [];
  for (let f = 0; f < features; f += 1) {
    const values = x
      .map((row) => row[f] ?? Number.NaN)
      .filter((v) => !Number.isNaN(v))
      .sort((a, b) => a - b);
    const unique = [...new Set(values)];
    let featureCuts: number[];
    if (unique.length <= maxBins - 1) {
      featureCuts = unique;
    } else {
      featureCuts = [];
      for (let b = 1; b < maxBins - 1; b += 1) {
        const v = values[Math.floor((b * values.length) / (maxBins - 1))];
        if (v !== undefined && v !== featureCuts[featureCuts.length - 1]) featureCuts.push(v);
      }
      featureCuts.push(unique[unique.length - 1] ?? 0);
    }
    const c = Float64Array.from(featureCuts);
    cuts.push(c);
    // Bin k holds values <= c[k] (and > c[k-1]); bin c.length is "missing"
    const column = new Uint8Array(x.length);
    x.forEach((row, i) => {
      const v = row[f] ?? Number.NaN;
      if (Number.isNaN(v)) {
        column[i] = c.length;
        return;
      }
      let lo = 0;
      let hi = c.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((c[mid] ?? 0) >= v) hi = mid;
        else lo = mid + 1;
      }
      column[i] = lo;
    });
    binned.push(column);
  }
  return { cuts, binned };
}

type Split = { feature: number; bin: number; missingLeft: boolean; gain: number };

function bestSplit(
  rows: Uint32Array,
  g: Float64Array,
  h: Float64Array,
  bins: Bins,
  o: TrainOptions,
): Split | null {
  let G = 0;
  let H = 0;
  for (const i of rows) {
    G += g[i] ?? 0;
    H += h[i] ?? 0;
  }
  const parent = (G * G) / (H + o.lambda);
  let best: Split | null = null;
  for (let f = 0; f < bins.cuts.length; f += 1) {
    const nBins = (bins.cuts[f]?.length ?? 0) + 1;
    const gHist = new Float64Array(nBins);
    const hHist = new Float64Array(nBins);
    const column = bins.binned[f] as Uint8Array;
    for (const i of rows) {
      const b = column[i] ?? 0;
      gHist[b] = (gHist[b] ?? 0) + (g[i] ?? 0);
      hHist[b] = (hHist[b] ?? 0) + (h[i] ?? 0);
    }
    const gMissing = gHist[nBins - 1] ?? 0;
    const hMissing = hHist[nBins - 1] ?? 0;
    let gLeft = 0;
    let hLeft = 0;
    for (let b = 0; b < nBins - 2; b += 1) {
      gLeft += gHist[b] ?? 0;
      hLeft += hHist[b] ?? 0;
      for (const missingLeft of [false, true]) {
        const gl = gLeft + (missingLeft ? gMissing : 0);
        const hl = hLeft + (missingLeft ? hMissing : 0);
        const gr = G - gl;
        const hr = H - hl;
        if (hl < o.minChildWeight || hr < o.minChildWeight) continue;
        const gain = (gl * gl) / (hl + o.lambda) + (gr * gr) / (hr + o.lambda) - parent;
        if (gain > 1e-9 && (!best || gain > best.gain)) {
          best = { feature: f, bin: b, missingLeft, gain };
        }
      }
    }
  }
  return best;
}

function buildTree(
  rows: Uint32Array,
  g: Float64Array,
  h: Float64Array,
  bins: Bins,
  o: TrainOptions,
  gain: number[],
): Tree {
  const tree: Tree = {
    feature: [],
    threshold: [],
    missingLeft: [],
    left: [],
    right: [],
    value: [],
  };
  const grow = (nodeRows: Uint32Array, depth: number): number => {
    const id = tree.feature.length;
    let G = 0;
    let H = 0;
    for (const i of nodeRows) {
      G += g[i] ?? 0;
      H += h[i] ?? 0;
    }
    tree.feature.push(-1);
    tree.threshold.push(0);
    tree.missingLeft.push(0);
    tree.left.push(-1);
    tree.right.push(-1);
    tree.value.push((-G / (H + o.lambda)) * o.learningRate);
    if (depth >= o.maxDepth) return id;
    const split = bestSplit(nodeRows, g, h, bins, o);
    if (!split) return id;
    const column = bins.binned[split.feature] as Uint8Array;
    const missingBin = bins.cuts[split.feature]?.length ?? 0;
    const goesLeft = (i: number) => {
      const b = column[i] ?? 0;
      return b === missingBin ? split.missingLeft : b <= split.bin;
    };
    const leftRows = nodeRows.filter(goesLeft);
    const rightRows = nodeRows.filter((i) => !goesLeft(i));
    gain[split.feature] = (gain[split.feature] ?? 0) + split.gain;
    tree.feature[id] = split.feature;
    tree.threshold[id] = bins.cuts[split.feature]?.[split.bin] ?? 0;
    tree.missingLeft[id] = split.missingLeft ? 1 : 0;
    tree.left[id] = grow(leftRows, depth + 1);
    tree.right[id] = grow(rightRows, depth + 1);
    return id;
  };
  grow(rows, 0);
  return tree;
}

/** The leaf a row lands in, and the path to it */
function walk(tree: Tree, x: ArrayLike<number>, path?: number[]): number {
  let node = 0;
  for (;;) {
    path?.push(node);
    const f = tree.feature[node] ?? -1;
    if (f < 0) return node;
    const v = x[f] ?? Number.NaN;
    const left = Number.isNaN(v) ? tree.missingLeft[node] === 1 : v <= (tree.threshold[node] ?? 0);
    node = (left ? tree.left[node] : tree.right[node]) ?? 0;
  }
}

/** Log-odds of fraud */
export function margin(booster: Booster, x: ArrayLike<number>): number {
  let z = booster.baseScore;
  for (const tree of booster.trees) z += tree.value[walk(tree, x)] ?? 0;
  return z;
}

export function predict(booster: Booster, x: ArrayLike<number>): number {
  return sigmoid(margin(booster, x));
}

/**
 * Why a score is what it is: each feature's contribution in log-odds, summed over the
 * splits on that feature along each tree's path (the "Saabas" attribution). The
 * contributions plus the base score add up exactly to the margin.
 */
export function contributions(booster: Booster, x: ArrayLike<number>): Float64Array {
  const out = new Float64Array(booster.gain.length);
  for (const tree of booster.trees) {
    const path: number[] = [];
    walk(tree, x, path);
    // The root's value is the tree's own baseline; each step down shifts it
    for (let k = 1; k < path.length; k += 1) {
      const parent = path[k - 1] ?? 0;
      const child = path[k] ?? 0;
      const f = tree.feature[parent] ?? 0;
      out[f] = (out[f] ?? 0) + (tree.value[child] ?? 0) - (tree.value[parent] ?? 0);
    }
  }
  return out;
}

/** The part of the margin no feature explains: base score plus each tree's root value */
export function bias(booster: Booster): number {
  return booster.trees.reduce((sum, t) => sum + (t.value[0] ?? 0), booster.baseScore);
}

function logLoss(margins: Float64Array, y: Uint8Array): number {
  let loss = 0;
  for (let i = 0; i < y.length; i += 1) {
    const p = Math.min(Math.max(sigmoid(margins[i] ?? 0), 1e-12), 1 - 1e-12);
    loss -= y[i] ? Math.log(p) : Math.log(1 - p);
  }
  return loss / Math.max(y.length, 1);
}

export type TrainResult = {
  booster: Booster;
  /** Validation log loss after each tree */
  curve: number[];
  bestIteration: number;
};

export function train(
  data: Dataset,
  validation: Dataset,
  options: Partial<TrainOptions> = {},
): TrainResult {
  const o = { ...DEFAULT_TRAIN, ...options };
  const n = data.y.length;
  if (n === 0) throw new Error("No training rows");
  const positives = data.y.reduce((s, v) => s + v, 0);
  if (positives === 0 || positives === n) throw new Error("Training needs both classes");
  const rate = positives / n;
  const baseScore = Math.log(rate / (1 - rate));
  const bins = makeBins(data.x, o.maxBins);
  const random = new Random(o.seed);
  const features = data.x[0]?.length ?? 0;
  const gain = new Array<number>(features).fill(0);

  const trainMargin = new Float64Array(n).fill(baseScore);
  const validMargin = new Float64Array(validation.y.length).fill(baseScore);
  const g = new Float64Array(n);
  const h = new Float64Array(n);
  const trees: Tree[] = [];
  const curve: number[] = [];
  let best = { loss: logLoss(validMargin, validation.y), iteration: 0 };

  for (let t = 0; t < o.trees; t += 1) {
    for (let i = 0; i < n; i += 1) {
      const p = sigmoid(trainMargin[i] ?? 0);
      g[i] = p - (data.y[i] ?? 0);
      h[i] = Math.max(p * (1 - p), 1e-6);
    }
    const sample: number[] = [];
    for (let i = 0; i < n; i += 1) if (random.next() < o.subsample) sample.push(i);
    const tree = buildTree(Uint32Array.from(sample), g, h, bins, o, gain);
    trees.push(tree);
    for (let i = 0; i < n; i += 1) {
      trainMargin[i] =
        (trainMargin[i] ?? 0) + (tree.value[walk(tree, data.x[i] as Float64Array)] ?? 0);
    }
    validation.x.forEach((x, i) => {
      validMargin[i] = (validMargin[i] ?? 0) + (tree.value[walk(tree, x)] ?? 0);
    });
    const loss = logLoss(validMargin, validation.y);
    curve.push(loss);
    if (loss < best.loss - 1e-7) best = { loss, iteration: t + 1 };
    else if (t + 1 - best.iteration >= o.earlyStopping) break;
  }
  // Keep the trees up to the best validation loss: the rest were starting to overfit
  return {
    booster: { baseScore, trees: trees.slice(0, Math.max(best.iteration, 1)), gain },
    curve,
    bestIteration: Math.max(best.iteration, 1),
  };
}
