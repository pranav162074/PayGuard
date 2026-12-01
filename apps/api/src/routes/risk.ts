import { isIP } from "node:net";

import { Router } from "express";
import { Types } from "mongoose";
import { z } from "zod";

import { ApiError } from "../errors.js";
import { authenticate, requirePermission, userOf } from "../middleware/auth.js";
import { KEY_MODES } from "../models/index.js";
import { forgetMerchantRules } from "../risk/engine.js";
import {
  DECISIONS,
  LABELS,
  LIST_TYPES,
  type RiskDecision,
  type RiskListEntry,
} from "../risk/models.js";
import type { ModelArtifact } from "../risk/model/trainer.js";
import { performance } from "../risk/performance.js";
import {
  BUILTIN_RULES,
  combine,
  evaluate,
  FEATURES,
  rulesSchema,
  type FeatureName,
  type Features,
} from "../risk/rules.js";
import { parse } from "../validation.js";
import type { RouteDeps } from "./deps.js";

const saveRules = z.strictObject({
  rules: rulesSchema,
  disabled_builtins: z.array(z.string().startsWith("builtin-")).max(50).default([]),
  // Optimistic concurrency: two people editing rules at once don't overwrite each other
  version: z.number().int().min(0),
});

const tryRules = z.strictObject({
  features: z.record(z.string(), z.union([z.number(), z.boolean(), z.string(), z.null()])),
  rules: rulesSchema.optional(),
  disabled_builtins: z.array(z.string()).max(50).optional(),
});

const listEntry = z.strictObject({
  list: z.enum(["block", "allow"]),
  type: z.enum(LIST_TYPES),
  value: z.string().trim().min(1).max(320),
  reason: z.string().max(500).optional(),
  expires_at: z.iso.datetime().optional(),
});

const decisionsQuery = z.object({
  decision: z.enum(DECISIONS).optional(),
  payment_intent: z.string().optional(),
  mode: z.enum(KEY_MODES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** One canonical form per type, so "Bad@Example.com" and "bad@example.com" are one entry. */
function normalize(type: (typeof LIST_TYPES)[number], raw: string): string {
  const value = raw.trim();
  switch (type) {
    case "email":
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))
        throw new ApiError(422, "invalid_value", "Not an email address");
      return value.toLowerCase();
    case "email_domain":
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value))
        throw new ApiError(422, "invalid_value", "Not a domain");
      return value.toLowerCase();
    case "phone":
      return value.replace(/[^\d+]/g, "");
    case "ip":
      if (!isIP(value)) throw new ApiError(422, "invalid_value", "Not an IP address");
      return value.toLowerCase();
    case "ip_range": {
      const [network, bits] = value.split("/");
      const family = isIP(network ?? "");
      const max = family === 6 ? 128 : 32;
      const prefix = Number(bits);
      if (!family || !Number.isInteger(prefix) || prefix < 8 || prefix > max) {
        throw new ApiError(
          422,
          "invalid_value",
          "Use CIDR notation, e.g. 203.0.113.0/24 (at most /8)",
        );
      }
      return `${network?.toLowerCase()}/${prefix}`;
    }
    case "device":
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(value))
        throw new ApiError(422, "invalid_value", "Not a device id");
      return value;
  }
}

export function decisionJson(d: RiskDecision) {
  return {
    id: d._id,
    object: "risk_decision",
    payment_intent: d.paymentIntentId,
    decision: d.decision,
    reasons: d.reasons,
    features: d.features as unknown,
    context: d.context,
    degraded: d.degraded,
    latency_ms: d.latencyMs,
    engine_version: d.engineVersion,
    rules_version: d.rulesVersion,
    model: d.model ?? null,
    shadow_model: d.shadow ?? null,
    label: d.label
      ? { value: d.label.value, source: d.label.source, note: d.label.note, at: d.label.at }
      : null,
    mode: d.mode,
    created_at: d.createdAt,
  };
}

const labelBody = z.strictObject({
  label: z.enum(LABELS),
  note: z.string().trim().max(500).optional(),
});

const performanceQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  mode: z.enum(KEY_MODES).optional(),
});

function modelJson(row: { _id: string; status: string; promotedAt: Date | null; createdAt: Date }) {
  const a = (row as unknown as { artifact: ModelArtifact }).artifact;
  return {
    version: row._id,
    object: "risk_model",
    status: row.status,
    algorithm: a.algorithm,
    thresholds: a.thresholds,
    // Measured on held-out later traffic when it was trained
    evaluation: {
      roc_auc: a.evaluation.rocAuc,
      average_precision: a.evaluation.averagePrecision,
      catch_rate: a.evaluation.model.catchRate,
      false_positive_rate: a.evaluation.model.falsePositiveRate,
      rules_catch_rate: a.evaluation.rules.catchRate,
      rules_false_positive_rate: a.evaluation.rules.falsePositiveRate,
    },
    importance: a.importance,
    trained_at: a.training.trainedAt,
    training_rows: a.training.rows,
    promoted_at: row.promotedAt,
    created_at: row.createdAt,
  };
}

function entryJson(e: RiskListEntry) {
  return {
    id: e._id,
    object: "risk_list_entry",
    list: e.list,
    type: e.type,
    value: e.value,
    reason: e.reason,
    expires_at: e.expiresAt,
    created_at: e.createdAt,
  };
}

export function riskRouter(deps: RouteDeps): Router {
  const { models } = deps;
  const router = Router();
  router.use("/v1/risk", authenticate(deps));

  router.get("/v1/risk/rules", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const config = await models.RiskConfig.findOne({ merchantId }).lean();
    const disabled = new Set(config?.disabledBuiltins ?? []);
    res.json({
      version: config?.version ?? 0,
      builtin: BUILTIN_RULES.map((r) => ({ ...r, enabled: !disabled.has(r.id) })),
      rules: config?.rules ?? [],
      // What rules can use, for the editor
      features: Object.entries(FEATURES).map(([name, f]) => ({ name, ...f })),
    });
  });

  router.put("/v1/risk/rules", requirePermission("risk:manage"), async (req, res) => {
    const { merchantId, userId } = userOf(req);
    const body = parse(saveRules, req.body);
    const unknown = body.disabled_builtins.filter((id) => !BUILTIN_RULES.some((r) => r.id === id));
    if (unknown.length)
      throw new ApiError(422, "unknown_rule", `No built-in rule ${unknown.join(", ")}`);
    const owner = new Types.ObjectId(merchantId);
    try {
      const saved = await models.RiskConfig.findOneAndUpdate(
        { merchantId: owner, version: body.version },
        {
          $set: {
            rules: body.rules,
            disabledBuiltins: body.disabled_builtins,
            updatedBy: new Types.ObjectId(userId),
          },
          $inc: { version: 1 },
        },
        // The first save creates it (version 0 → 1)
        { upsert: body.version === 0, returnDocument: "after" },
      ).lean();
      if (!saved)
        throw new ApiError(409, "version_conflict", "The rules changed meanwhile; reload them");
      forgetMerchantRules(merchantId);
      res.json({
        version: saved.version,
        rules: saved.rules,
        disabled_builtins: saved.disabledBuiltins,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new ApiError(409, "version_conflict", "The rules changed meanwhile; reload them");
      }
      throw err;
    }
  });

  /** A dry run: what would these rules decide for these features? Saves nothing. */
  router.post("/v1/risk/rules/test", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const body = parse(tryRules, req.body);
    const unknown = Object.keys(body.features).filter((k) => !(k in FEATURES));
    if (unknown.length)
      throw new ApiError(422, "unknown_feature", `No feature ${unknown.join(", ")}`);
    const features = Object.fromEntries(
      (Object.keys(FEATURES) as FeatureName[]).map((name) => [name, body.features[name] ?? null]),
    ) as Features;
    const saved = await models.RiskConfig.findOne({ merchantId }).lean();
    const rules = body.rules ?? rulesSchema.parse(saved?.rules ?? []);
    const reasons = evaluate(
      features,
      rules,
      body.disabled_builtins ?? saved?.disabledBuiltins ?? [],
    );
    res.json({ decision: combine(reasons), reasons });
  });

  router.get("/v1/risk/lists", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const rows = await models.RiskListEntry.find({ merchantId })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean<RiskListEntry[]>();
    res.json({ object: "list", data: rows.map(entryJson) });
  });

  router.post("/v1/risk/lists", requirePermission("risk:manage"), async (req, res) => {
    const { merchantId, userId } = userOf(req);
    const body = parse(listEntry, req.body);
    const value = normalize(body.type, body.value);
    try {
      const entry = await models.RiskListEntry.create({
        merchantId,
        list: body.list,
        type: body.type,
        value,
        reason: body.reason ?? null,
        expiresAt: body.expires_at ? new Date(body.expires_at) : null,
        createdBy: userId,
      });
      res.status(201).json(entryJson(entry.toObject()));
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new ApiError(409, "duplicate_entry", `${value} is already on a list`);
      }
      throw err;
    }
  });

  router.delete("/v1/risk/lists/:id", requirePermission("risk:manage"), async (req, res) => {
    const { merchantId } = userOf(req);
    const result = await models.RiskListEntry.deleteOne({ _id: req.params.id, merchantId });
    if (result.deletedCount === 0) throw new ApiError(404, "not_found", "List entry not found");
    res.status(204).end();
  });

  router.get("/v1/risk/decisions", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const query = parse(decisionsQuery, req.query);
    const filter: Record<string, unknown> = { merchantId: new Types.ObjectId(merchantId) };
    if (query.decision) filter.decision = query.decision;
    if (query.payment_intent) filter.paymentIntentId = query.payment_intent;
    if (query.mode) filter.mode = query.mode;
    const rows = await models.RiskDecision.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit)
      .lean<RiskDecision[]>();
    res.json({ object: "list", data: rows.map(decisionJson) });
  });

  router.get("/v1/risk/decisions/:id", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const row = await models.RiskDecision.findOne({
      _id: req.params.id,
      merchantId: new Types.ObjectId(merchantId),
    }).lean<RiskDecision>();
    if (!row) throw new ApiError(404, "not_found", "Risk decision not found");
    res.json(decisionJson(row));
  });

  // What really happened: training data, and what catch rates are measured against
  router.post(
    "/v1/risk/decisions/:id/label",
    requirePermission("risk:review"),
    async (req, res) => {
      const user = userOf(req);
      const body = parse(labelBody, req.body);
      const row = await models.RiskDecision.findOneAndUpdate(
        { _id: req.params.id, merchantId: new Types.ObjectId(user.merchantId) },
        {
          $set: {
            label: {
              value: body.label,
              source: "merchant",
              note: body.note ?? null,
              by: new Types.ObjectId(user.userId),
              at: new Date(),
            },
          },
        },
        { returnDocument: "after" },
      ).lean<RiskDecision>();
      if (!row) throw new ApiError(404, "not_found", "Risk decision not found");
      res.json(decisionJson(row));
    },
  );

  router.get("/v1/risk/performance", requirePermission("risk:review"), async (req, res) => {
    const { merchantId } = userOf(req);
    const query = parse(performanceQuery, req.query);
    const to = new Date();
    const from = new Date(to.getTime() - query.days * 24 * 60 * 60 * 1000);
    res.json({
      object: "risk_performance",
      ...(await performance(models, {
        merchantId: new Types.ObjectId(merchantId),
        mode: query.mode,
        from,
        to,
      })),
    });
  });

  // Which models score this merchant's payments. Read-only: models are trained and promoted
  // by the operator (npm run model), not per merchant
  router.get("/v1/risk/models", requirePermission("risk:review"), async (_req, res) => {
    const rows = await models.RiskModel.find({ status: { $in: ["active", "shadow"] } })
      .sort({ status: 1 })
      .lean<{ _id: string; status: string; promotedAt: Date | null; createdAt: Date }[]>();
    res.json({ object: "list", data: rows.map(modelJson) });
  });

  return router;
}
