/**
 * The review queue: payments the engine sent to review, worked by analysts.
 *
 * No two analysts on one case. Claiming is one conditional update ("open, and unclaimed or
 * its lease ran out"), so of two analysts clicking at the same moment exactly one gets it,
 * without locks or transactions. A claim is a lease (CLAIM_MS): an analyst who closes the
 * tab loses the case when it runs out, instead of holding it forever. Working on it renews
 * the lease.
 *
 * Resolving records the verdict and labels the decision (source "review") in one
 * transaction, so every reviewed case becomes training data and counts in the catch rates.
 * The money follows: rejecting cancels a payment that hasn't completed, and refunds one that
 * has (if asked, by someone allowed to move money). That runs after the verdict is saved,
 * and its outcome is recorded on the case either way.
 */
import { Types } from "mongoose";

import { ApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { Models } from "../models/index.js";
import type { KeyMode } from "../models/constants.js";
import type { PaymentIntent } from "../payments/models.js";
import { createRefund, type RefundDeps } from "../payments/refunds.js";
import { cancelIntent } from "../payments/service.js";
import { newId } from "../payments/models.js";
import type { RiskDecision, RiskReview } from "./models.js";
import { runTransaction } from "../db.js";

export const CLAIM_MS = 10 * 60_000;

export type Reviewer = { userId: string; name: string };

export type ReviewDeps = RefundDeps & { logger: Logger };

const reviewerOf = (r: Reviewer) => ({ userId: new Types.ObjectId(r.userId), name: r.name });

/** Opens a case for a review decision. Safe to call twice: one case per decision */
export async function openReview(
  models: Models,
  decision: Pick<
    RiskDecision,
    "_id" | "merchantId" | "mode" | "paymentIntentId" | "reasons" | "model"
  >,
  intent: Pick<PaymentIntent, "amount" | "currency" | "customer">,
  now = new Date(),
): Promise<void> {
  const flaggedBy = [
    ...new Set(decision.reasons.filter((r) => r.action !== "allow").map((r) => r.name)),
  ];
  try {
    await models.RiskReview.create({
      _id: newId("rv"),
      merchantId: decision.merchantId,
      mode: decision.mode,
      decisionId: decision._id,
      paymentIntentId: decision.paymentIntentId,
      priority: decision.model?.score ?? 0.5,
      amount: intent.amount,
      currency: intent.currency,
      email: intent.customer?.email ?? null,
      flaggedBy,
      history: [{ type: "opened", at: now }],
    });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

type Scope = { merchantId: string; mode: KeyMode };

const scopeFilter = (scope: Scope) => ({
  merchantId: new Types.ObjectId(scope.merchantId),
  mode: scope.mode,
});

/** Open, and nobody holds it (or their lease ran out, or it's already ours) */
const claimable = (reviewer: Reviewer, now: Date) => ({
  status: "open",
  $or: [
    { claim: null },
    { "claim.expiresAt": { $lte: now } },
    { "claim.userId": new Types.ObjectId(reviewer.userId) },
  ],
});

function claimUpdate(reviewer: Reviewer, now: Date, takenOver: boolean) {
  return {
    $set: {
      claim: { ...reviewerOf(reviewer), at: now, expiresAt: new Date(now.getTime() + CLAIM_MS) },
    },
    $push: {
      history: { type: takenOver ? "taken_over" : "claimed", by: reviewerOf(reviewer), at: now },
    },
  };
}

/**
 * The next case for this analyst: the one they already hold, or the highest-priority case
 * nobody holds. Null when the queue is empty.
 */
export async function claimNext(
  models: Models,
  scope: Scope,
  reviewer: Reviewer,
  now = new Date(),
): Promise<RiskReview | null> {
  const mine = await models.RiskReview.findOneAndUpdate(
    {
      ...scopeFilter(scope),
      status: "open",
      "claim.userId": new Types.ObjectId(reviewer.userId),
      "claim.expiresAt": { $gt: now },
    },
    { $set: { "claim.expiresAt": new Date(now.getTime() + CLAIM_MS) } },
    { returnDocument: "after", sort: { priority: -1, createdAt: 1 } },
  ).lean<RiskReview>();
  if (mine) return mine;
  // Two tries: an unclaimed case first, else one whose lease ran out (taken over, and said so)
  for (const free of [{ claim: null }, { "claim.expiresAt": { $lte: now } }]) {
    const claimed = await models.RiskReview.findOneAndUpdate(
      { ...scopeFilter(scope), status: "open", ...free },
      claimUpdate(reviewer, now, "claim.expiresAt" in free),
      { returnDocument: "after", sort: { priority: -1, createdAt: 1 } },
    ).lean<RiskReview>();
    if (claimed) return keepOne(models, scope, reviewer, claimed, now);
  }
  return null;
}

/**
 * Several "next case" clicks at once can each claim a case for the same analyst. Keep the
 * highest-priority one, and put the rest back in the queue untouched (their claim undone,
 * not recorded as a release).
 */
async function keepOne(
  models: Models,
  scope: Scope,
  reviewer: Reviewer,
  claimed: RiskReview,
  now: Date,
): Promise<RiskReview> {
  const held = await models.RiskReview.find({
    ...scopeFilter(scope),
    status: "open",
    "claim.userId": new Types.ObjectId(reviewer.userId),
    "claim.expiresAt": { $gt: now },
  })
    .sort({ priority: -1, createdAt: 1 })
    .select({ _id: 1 })
    .lean<{ _id: string }[]>();
  const [keep, ...extra] = held;
  if (extra.length > 0) {
    await models.RiskReview.updateMany(
      {
        _id: { $in: extra.map((r) => r._id) },
        "claim.userId": new Types.ObjectId(reviewer.userId),
      },
      { $set: { claim: null }, $pop: { history: 1 } },
    );
  }
  if (!keep || keep._id === claimed._id) return claimed;
  return (await models.RiskReview.findById(keep._id).lean<RiskReview>()) ?? claimed;
}

async function holderConflict(models: Models, scope: Scope, id: string): Promise<ApiError> {
  const current = await models.RiskReview.findOne({
    _id: id,
    ...scopeFilter(scope),
  }).lean<RiskReview>();
  if (!current) return new ApiError(404, "not_found", "Review not found");
  if (current.status !== "open")
    return new ApiError(409, "already_resolved", "This case is already resolved");
  return new ApiError(
    409,
    "claimed_by_someone_else",
    `${current.claim?.name ?? "Someone"} is working on this case until ${current.claim?.expiresAt.toISOString()}`,
  );
}

/** Claims one case, or renews our claim on it */
export async function claim(
  models: Models,
  scope: Scope,
  id: string,
  reviewer: Reviewer,
  now = new Date(),
): Promise<RiskReview> {
  const before = await models.RiskReview.findOne({ _id: id, ...scopeFilter(scope) })
    .select({ claim: 1 })
    .lean<Pick<RiskReview, "claim">>();
  const ours = before?.claim?.userId.toString() === reviewer.userId;
  const update = ours
    ? { $set: { "claim.expiresAt": new Date(now.getTime() + CLAIM_MS) } }
    : claimUpdate(reviewer, now, Boolean(before?.claim));
  const filter: Record<string, unknown> = {
    _id: id,
    ...scopeFilter(scope),
    ...claimable(reviewer, now),
  };
  const claimed = await models.RiskReview.findOneAndUpdate(filter, update, {
    returnDocument: "after",
  }).lean<RiskReview>();
  if (!claimed) throw await holderConflict(models, scope, id);
  return claimed;
}

export async function release(
  models: Models,
  scope: Scope,
  id: string,
  reviewer: Reviewer,
  now = new Date(),
): Promise<RiskReview> {
  const released = await models.RiskReview.findOneAndUpdate(
    {
      _id: id,
      ...scopeFilter(scope),
      status: "open",
      "claim.userId": new Types.ObjectId(reviewer.userId),
    },
    {
      $set: { claim: null },
      $push: { history: { type: "released", by: reviewerOf(reviewer), at: now } },
    },
    { returnDocument: "after" },
  ).lean<RiskReview>();
  if (!released) throw await holderConflict(models, scope, id);
  return released;
}

export type Verdict = {
  outcome: "approved" | "rejected";
  note?: string;
  /** Rejecting a payment that has completed: refund it too */
  refund?: boolean;
};

export async function resolve(
  deps: ReviewDeps,
  scope: Scope,
  id: string,
  reviewer: Reviewer & { canMoveMoney: boolean },
  verdict: Verdict,
  now = new Date(),
): Promise<RiskReview> {
  if (verdict.refund && verdict.outcome !== "rejected") {
    throw new ApiError(422, "validation_error", "Only a rejected payment is refunded");
  }
  if (verdict.refund && !reviewer.canMoveMoney) {
    throw new ApiError(403, "forbidden", "Refunding needs the payments:write permission");
  }
  const { models } = deps;
  // Set inside the transaction's callback (a box, so TypeScript sees it can change)
  const box: { resolved: RiskReview | null } = { resolved: null };
  await runTransaction(deps.mongo, async (session) => {
    // Only the analyst holding a live claim can decide: a lease that ran out (and maybe
    // went to someone else) can't be resolved from a stale screen
    box.resolved = await models.RiskReview.findOneAndUpdate(
      {
        _id: id,
        ...scopeFilter(scope),
        status: "open",
        "claim.userId": new Types.ObjectId(reviewer.userId),
        "claim.expiresAt": { $gt: now },
      },
      {
        $set: {
          status: "resolved",
          claim: null,
          resolution: {
            outcome: verdict.outcome,
            note: verdict.note ?? null,
            by: reviewerOf(reviewer),
            at: now,
            action: "none",
          },
        },
        $push: {
          history: {
            type: verdict.outcome,
            by: reviewerOf(reviewer),
            note: verdict.note ?? null,
            at: now,
          },
        },
      },
      { returnDocument: "after", session },
    ).lean<RiskReview>();
    const resolved = box.resolved;
    if (!resolved) return;
    // The verdict is the label: rejected = fraud, approved = legit
    await models.RiskDecision.updateOne(
      { _id: resolved.decisionId },
      {
        $set: {
          label: {
            value: verdict.outcome === "rejected" ? "fraud" : "legit",
            source: "review",
            note: verdict.note ?? null,
            by: new Types.ObjectId(reviewer.userId),
            at: now,
          },
        },
      },
      { session },
    );
  });
  if (!box.resolved) {
    const conflict = await holderConflict(models, scope, id);
    // Holding no claim at all (it lapsed, nobody took it): say so plainly
    throw conflict.code === "claimed_by_someone_else"
      ? conflict
      : new ApiError(409, "claim_required", "Claim this case before deciding it");
  }
  const done = box.resolved;
  if (verdict.outcome !== "rejected") return done;
  return settleRejection(deps, done, Boolean(verdict.refund));
}

/** Stops the money for a rejected payment, and records how that went on the case */
async function settleRejection(
  deps: ReviewDeps,
  review: RiskReview,
  refund: boolean,
): Promise<RiskReview> {
  const { models } = deps;
  const intent = await models.PaymentIntent.findById(review.paymentIntentId).lean<PaymentIntent>();
  let set: Record<string, unknown> = {};
  try {
    if (intent && (intent.status === "requires_payment" || intent.status === "failed")) {
      // Not paid yet: make sure it can't be
      await cancelIntent(deps, intent._id);
      set = { "resolution.action": "canceled" };
    } else if (intent?.status === "succeeded" && refund) {
      const created = await createRefund(deps, intent._id, {
        reason: "fraudulent",
        note: `Rejected in review ${review._id}`,
      });
      set = { "resolution.action": "refunded", "resolution.refundId": created._id };
    }
  } catch (err) {
    deps.logger.error({ err, review: review._id }, "Rejected payment's cancel or refund failed");
    set = {
      "resolution.action": "failed",
      "resolution.error": err instanceof Error ? err.message : String(err),
    };
  }
  if (Object.keys(set).length === 0) return review;
  return (
    (await models.RiskReview.findByIdAndUpdate(
      review._id,
      { $set: set },
      { returnDocument: "after" },
    ).lean<RiskReview>()) ?? review
  );
}
