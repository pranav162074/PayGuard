/**
 * The versioned models in MongoDB, and the two the engine serves: active and shadow.
 *
 * Lifecycle: candidate → shadow → active → retired. Moves are transactions, and a unique
 * index allows one active and one shadow, so two people promoting at once can't leave two
 * active models. Rolling back is promoting a retired version again.
 *
 * A model whose feature set differs from the code's (trained before a feature was added) is
 * refused, at promotion and at load: it would read the wrong columns and score nonsense.
 */
import type { Logger } from "../../logger.js";
import type { Models } from "../../models/index.js";
import { ApiError } from "../../errors.js";
import type { Decision, ModelStatus } from "../models.js";
import { predict, type Booster } from "./gbdt.js";
import { topContributions, type ModelArtifact, type Thresholds } from "./trainer.js";
import { FEATURE_SET } from "./vector.js";
import { runTransaction } from "../../db.js";

const CACHE_MS = 30_000;

export type Scorer = {
  version: string;
  thresholds: Thresholds;
  booster: Booster;
};

export type ModelScore = {
  version: string;
  score: number;
  action: Decision;
  top: { feature: string; logOdds: number }[];
};

export function score(scorer: Scorer, vector: Float64Array): ModelScore {
  const p = predict(scorer.booster, vector);
  const { review, block } = scorer.thresholds;
  const action: Decision =
    block !== null && p >= block ? "block" : p >= review ? "review" : "allow";
  return {
    version: scorer.version,
    score: Math.round(p * 10_000) / 10_000,
    action,
    // Explaining costs a second walk of the trees: only worth it when the model objects
    top: action === "allow" ? [] : topContributions(scorer.booster, vector),
  };
}

export type Serving = { active: Scorer | null; shadow: Scorer | null };

let cache: { at: number; value: Serving } | null = null;

export function forgetServingModels(): void {
  cache = null;
}

function toScorer(row: { _id: string; artifact: unknown }, logger?: Logger): Scorer | null {
  const artifact = row.artifact as ModelArtifact;
  if (artifact.featureSet !== FEATURE_SET) {
    logger?.error(
      { version: row._id, featureSet: artifact.featureSet, expected: FEATURE_SET },
      "Risk model was trained on other features; not serving it",
    );
    return null;
  }
  return { version: row._id, thresholds: artifact.thresholds, booster: artifact.booster };
}

export async function servingModels(models: Models, logger?: Logger): Promise<Serving> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const rows = await models.RiskModel.find({ status: { $in: ["active", "shadow"] } })
    .select({ status: 1, artifact: 1 })
    .lean<{ _id: string; status: ModelStatus; artifact: unknown }[]>();
  const active = rows.find((r) => r.status === "active");
  const shadow = rows.find((r) => r.status === "shadow");
  const value: Serving = {
    active: active ? toScorer(active, logger) : null,
    shadow: shadow ? toScorer(shadow, logger) : null,
  };
  cache = { at: Date.now(), value };
  return value;
}

export async function registerModel(
  models: Models,
  artifact: ModelArtifact,
  options: { status?: "candidate" | "shadow"; note?: string } = {},
): Promise<void> {
  await models.RiskModel.create({
    _id: artifact.version,
    status: "candidate",
    featureSet: artifact.featureSet,
    artifact,
    note: options.note ?? null,
  });
  if (options.status === "shadow") await setStatus(models, artifact.version, "shadow");
}

/**
 * Moves a model to a new status. Making one active retires the current active one; making
 * one shadow sends the current shadow back to candidate. All or nothing.
 */
export async function setStatus(
  models: Models,
  version: string,
  status: ModelStatus,
): Promise<void> {
  await runTransaction(models.RiskModel.db, async (session) => {
    const target = await models.RiskModel.findById(version).session(session);
    if (!target) throw new ApiError(404, "not_found", `No model ${version}`);
    if (target.status === status) return;
    if ((status === "active" || status === "shadow") && target.featureSet !== FEATURE_SET) {
      throw new ApiError(
        409,
        "feature_set_mismatch",
        `${version} was trained on feature set ${target.featureSet}; this code computes ${FEATURE_SET}. Retrain it.`,
      );
    }
    const now = new Date();
    if (status === "active") {
      await models.RiskModel.updateOne(
        { status: "active" },
        { $set: { status: "retired", retiredAt: now } },
        { session },
      );
    } else if (status === "shadow") {
      await models.RiskModel.updateOne(
        { status: "shadow" },
        { $set: { status: "candidate" } },
        { session },
      );
    }
    await models.RiskModel.updateOne(
      { _id: version },
      {
        $set: {
          status,
          ...(status === "active" ? { promotedAt: now, retiredAt: null } : {}),
          ...(status === "retired" ? { retiredAt: now } : {}),
        },
      },
      { session },
    );
  });
  forgetServingModels();
}
