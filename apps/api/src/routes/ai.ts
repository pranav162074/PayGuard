/**
 * The AI analyst's endpoints: plain-English payment search, case summaries, similar cases.
 * All off (503 ai_unavailable) unless AI_PROVIDER is set; similar cases need no model.
 */
import { Router } from "express";
import { Types } from "mongoose";
import { z } from "zod";

import { analyse, type Analysis } from "../ai/analysis.js";
import { searchPayments } from "../ai/search.js";
import { similarCases } from "../ai/similar.js";
import { ApiError } from "../errors.js";
import { authenticate, principalOf, requirePermission, userOf } from "../middleware/auth.js";
import { KEY_MODES } from "../models/index.js";
import { intentJson } from "../payments/serialize.js";
import type { RiskDecision, RiskReview } from "../risk/models.js";
import { parse } from "../validation.js";
import type { RouteDeps } from "./deps.js";
import { modeOf } from "./payments.js";

const searchBody = z.strictObject({ query: z.string().trim().min(3).max(500) });
const analysisBody = z.strictObject({ force: z.boolean().optional() });

export function analysisJson(a: Analysis) {
  return {
    object: "risk_analysis",
    headline: a.headline,
    points: a.points,
    // Points the model made but couldn't back with its facts: removed, and counted
    points_removed: a.dropped,
    recommendation: a.recommendation,
    confidence: a.confidence,
    facts: a.facts,
    model: a.model,
    usage: {
      input_tokens: a.usage.inputTokens,
      output_tokens: a.usage.outputTokens,
      cost_usd: Math.round(a.usage.costUsd * 1_000_000) / 1_000_000,
    },
    generated_at: a.generatedAt,
  };
}

export function aiRouter(deps: RouteDeps): Router {
  const { models, ai } = deps;
  const router = Router();

  router.post(
    "/v1/payment_intents/search",
    authenticate(deps),
    requirePermission("payments:read"),
    async (req, res) => {
      const { query } = parse(searchBody, req.body);
      const scope = { merchantId: principalOf(req).merchantId, mode: modeOf(req) };
      const result = await searchPayments({ models, ai }, scope, query);
      res.json({
        object: "list",
        // How the question was understood: shown, so a wrong reading is visible
        filters: result.filters,
        data: result.payments.map((p) => intentJson(p, deps.config.checkoutUrl)),
        model: result.model,
      });
    },
  );

  const reviewScope = (req: Parameters<typeof userOf>[0]) => {
    const user = userOf(req);
    const mode = parse(z.object({ mode: z.enum(KEY_MODES).default("test") }), req.query).mode;
    return { merchantId: new Types.ObjectId(user.merchantId), mode };
  };

  router.post(
    "/v1/risk/reviews/:id/analysis",
    authenticate(deps),
    requirePermission("risk:review"),
    async (req, res) => {
      const { force } = parse(analysisBody, req.body ?? {});
      const review = await models.RiskReview.findOne({
        _id: req.params.id,
        ...reviewScope(req),
      }).lean<RiskReview>();
      if (!review) throw new ApiError(404, "not_found", "Review not found");
      res.json(analysisJson(await analyse({ models, ai }, review, { force })));
    },
  );

  router.get(
    "/v1/risk/reviews/:id/similar",
    authenticate(deps),
    requirePermission("risk:review"),
    async (req, res) => {
      const review = await models.RiskReview.findOne({
        _id: req.params.id,
        ...reviewScope(req),
      }).lean<RiskReview>();
      if (!review) throw new ApiError(404, "not_found", "Review not found");
      const decision = await models.RiskDecision.findById(review.decisionId).lean<RiskDecision>();
      const similar = decision ? await similarCases(models, decision) : [];
      res.json({
        object: "list",
        data: similar.map((s) => ({
          decision: s.decisionId,
          payment_intent: s.paymentIntentId,
          label: s.label,
          label_source: s.labelSource,
          amount: s.amount,
          engine_decision: s.decision,
          distance: s.distance,
          created_at: s.createdAt,
        })),
      });
    },
  );

  return router;
}
