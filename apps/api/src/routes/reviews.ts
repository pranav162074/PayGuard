/**
 * The review queue's API, for the dashboard (apps/dashboard). People only: a case is
 * claimed by and decided by a named analyst, never by an API key.
 */
import { Router, type Request } from "express";
import { Types } from "mongoose";
import { z } from "zod";

import { ApiError } from "../errors.js";
import { authenticate, requirePermission, userOf } from "../middleware/auth.js";
import { KEY_MODES, type KeyMode } from "../models/constants.js";
import type { PaymentIntent } from "../payments/models.js";
import { intentObject } from "../payments/serialize.js";
import { REVIEW_STATUSES, type RiskDecision, type RiskReview } from "../risk/models.js";
import { claim, claimNext, release, resolve, type Reviewer } from "../risk/reviews.js";
import { parse } from "../validation.js";
import type { RouteDeps } from "./deps.js";
import { decisionJson } from "./risk.js";

const listQuery = z.object({
  status: z.enum(REVIEW_STATUSES).default("open"),
  mode: z.enum(KEY_MODES).default("test"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const verdictBody = z.strictObject({
  outcome: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(1000).optional(),
  refund: z.boolean().optional(),
});

export function reviewJson(r: RiskReview, me?: string) {
  const live = r.claim && r.claim.expiresAt > new Date() ? r.claim : null;
  return {
    id: r._id,
    object: "risk_review",
    status: r.status,
    priority: r.priority,
    payment_intent: r.paymentIntentId,
    decision: r.decisionId,
    amount: r.amount,
    currency: r.currency,
    email: r.email,
    flagged_by: r.flaggedBy,
    claim: live
      ? {
          user: live.userId.toString(),
          name: live.name,
          expires_at: live.expiresAt,
          mine: live.userId.toString() === me,
        }
      : null,
    resolution: r.resolution
      ? {
          outcome: r.resolution.outcome,
          note: r.resolution.note,
          by: r.resolution.by.name,
          at: r.resolution.at,
          action: r.resolution.action,
          refund: r.resolution.refundId,
          error: r.resolution.error,
        }
      : null,
    history: r.history.map((h) => ({
      type: h.type,
      by: h.by?.name ?? null,
      note: h.note,
      at: h.at,
    })),
    created_at: (r as unknown as { createdAt: Date }).createdAt,
  };
}

export function reviewsRouter(deps: RouteDeps): Router {
  const { models, config, logger } = deps;
  const reviewDeps = {
    mongo: deps.mongo,
    models,
    feeBasisPoints: config.platformFeeBps,
    gateways: deps.gateways,
    logger,
  };
  const router = Router();
  router.use("/v1/risk/reviews", authenticate(deps), requirePermission("risk:review"));

  const modeOf = (req: Request): KeyMode =>
    parse(z.object({ mode: z.enum(KEY_MODES).default("test") }), req.query).mode;

  async function reviewerOf(req: Request): Promise<Reviewer & { canMoveMoney: boolean }> {
    const user = userOf(req);
    const person = await models.User.findById(user.userId).select({ name: 1, email: 1 }).lean<{
      name?: string;
      email: string;
    }>();
    return {
      userId: user.userId,
      name: person?.name || person?.email || "An analyst",
      canMoveMoney: user.permissions.has("payments:write"),
    };
  }

  const scopeOf = (req: Request) => ({ merchantId: userOf(req).merchantId, mode: modeOf(req) });

  router.get("/v1/risk/reviews", async (req, res) => {
    const user = userOf(req);
    const query = parse(listQuery, req.query);
    const merchantId = new Types.ObjectId(user.merchantId);
    const [rows, open] = await Promise.all([
      models.RiskReview.find({ merchantId, mode: query.mode, status: query.status })
        .sort(query.status === "open" ? { priority: -1, createdAt: 1 } : { "resolution.at": -1 })
        .limit(query.limit)
        .lean<RiskReview[]>(),
      models.RiskReview.countDocuments({ merchantId, mode: query.mode, status: "open" }),
    ]);
    res.json({ object: "list", open, data: rows.map((r) => reviewJson(r, user.userId)) });
  });

  // Everything an analyst needs to decide, in one response
  router.get("/v1/risk/reviews/:id", async (req, res) => {
    const user = userOf(req);
    const scope = scopeOf(req);
    const review = await models.RiskReview.findOne({
      _id: req.params.id,
      merchantId: new Types.ObjectId(scope.merchantId),
      mode: scope.mode,
    }).lean<RiskReview>();
    if (!review) throw new ApiError(404, "not_found", "Review not found");
    const [decision, intent, history, pastReviews] = await Promise.all([
      models.RiskDecision.findById(review.decisionId).lean<RiskDecision>(),
      models.PaymentIntent.findById(review.paymentIntentId).lean<PaymentIntent>(),
      // The customer's other payments here: a regular, or a stranger?
      review.email
        ? models.PaymentIntent.find({
            merchantId: review.merchantId,
            mode: review.mode,
            "customer.email": review.email,
            _id: { $ne: review.paymentIntentId },
          })
            .sort({ createdAt: -1 })
            .limit(10)
            .lean<PaymentIntent[]>()
        : Promise.resolve([]),
      review.email
        ? models.RiskReview.find({
            merchantId: review.merchantId,
            email: review.email,
            status: "resolved",
            _id: { $ne: review._id },
          })
            .sort({ "resolution.at": -1 })
            .limit(10)
            .lean<RiskReview[]>()
        : Promise.resolve([]),
    ]);
    res.json({
      ...reviewJson(review, user.userId),
      risk_decision: decision ? decisionJson(decision) : null,
      payment: intent ? intentObject(intent) : null,
      customer: {
        payments: history.map((p) => ({
          id: p._id,
          amount: p.amount,
          currency: p.currency,
          status: p.status,
          risk: p.risk?.decision ?? null,
          created_at: (p as unknown as { createdAt: Date }).createdAt,
        })),
        past_reviews: pastReviews.map((r) => ({
          id: r._id,
          outcome: r.resolution?.outcome ?? null,
          amount: r.amount,
          at: r.resolution?.at ?? null,
        })),
      },
    });
  });

  router.post("/v1/risk/reviews/next", async (req, res) => {
    const reviewer = await reviewerOf(req);
    const next = await claimNext(models, scopeOf(req), reviewer);
    if (!next) {
      res.status(204).end();
      return;
    }
    res.json(reviewJson(next, reviewer.userId));
  });

  router.post("/v1/risk/reviews/:id/claim", async (req, res) => {
    const reviewer = await reviewerOf(req);
    res.json(
      reviewJson(await claim(models, scopeOf(req), req.params.id, reviewer), reviewer.userId),
    );
  });

  router.post("/v1/risk/reviews/:id/release", async (req, res) => {
    const reviewer = await reviewerOf(req);
    res.json(
      reviewJson(await release(models, scopeOf(req), req.params.id, reviewer), reviewer.userId),
    );
  });

  router.post("/v1/risk/reviews/:id/resolve", async (req, res) => {
    const reviewer = await reviewerOf(req);
    const verdict = parse(verdictBody, req.body);
    const done = await resolve(reviewDeps, scopeOf(req), req.params.id, reviewer, verdict);
    res.json(reviewJson(done, reviewer.userId));
  });

  return router;
}
