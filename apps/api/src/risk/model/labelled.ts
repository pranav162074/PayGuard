/**
 * Real decisions whose outcome is known, as training rows. Their saved features are exactly
 * what the engine computed at the time (the same buildFeatures), so they need no
 * reconstruction: this is what "features shared by training and serving" buys.
 */
import type { Models } from "../../models/index.js";
import { combine, evaluate, type Features } from "../rules.js";
import type { Row } from "./replay.js";

export async function labelledRows(models: Models, since?: Date): Promise<Row[]> {
  const rows = await models.RiskDecision.find({
    label: { $type: "object" },
    // Decided without velocity: features that are mostly missing teach the wrong thing
    degraded: false,
    ...(since ? { createdAt: { $gte: since } } : {}),
  })
    .select({ features: 1, label: 1, createdAt: 1 })
    .lean<{ features: Features; label: { value: string }; createdAt: Date }[]>();
  return rows.map((d) => ({
    at: d.createdAt.getTime(),
    features: d.features,
    fraud: d.label.value === "fraud",
    scenario: "labelled",
    // The built-in rules as they'd decide today, for the like-for-like comparison
    rules: combine(evaluate(d.features, [])),
  }));
}
