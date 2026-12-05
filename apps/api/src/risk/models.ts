import { Schema, type InferSchemaType, type Model } from "mongoose";

import { KEY_MODES } from "../models/constants.js";
import { newId } from "../payments/models.js";

export const DECISIONS = ["allow", "review", "block"] as const;
export type Decision = (typeof DECISIONS)[number];

export const LIST_TYPES = ["email", "email_domain", "phone", "ip", "ip_range", "device"] as const;
export type ListType = (typeof LIST_TYPES)[number];

/** A merchant's own rules, on top of the built-in ones; versioned on every change. */
export const riskConfigSchema = new Schema(
  {
    merchantId: { type: Schema.Types.ObjectId, ref: "Merchant", required: true, unique: true },
    version: { type: Number, required: true, default: 0 },
    rules: { type: [Schema.Types.Mixed], default: [] },
    disabledBuiltins: { type: [String], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

/** Block (or always allow) a customer, card-testing IP, device or email domain. */
export const riskListEntrySchema = new Schema(
  {
    _id: { type: String, default: () => newId("rl") },
    merchantId: { type: Schema.Types.ObjectId, ref: "Merchant", required: true },
    list: { type: String, enum: ["block", "allow"], required: true },
    type: { type: String, enum: LIST_TYPES, required: true },
    // Normalized: lowercase email and domain, canonical IP and CIDR
    value: { type: String, required: true },
    reason: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);
riskListEntrySchema.index({ merchantId: 1, type: 1, value: 1 }, { unique: true });
// Expired entries are cleaned up by MongoDB; lookups also ignore them until then
riskListEntrySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const reasonSchema = new Schema(
  {
    rule: { type: String, required: true },
    name: { type: String, required: true },
    action: { type: String, enum: DECISIONS, required: true },
    source: {
      type: String,
      enum: ["builtin", "merchant", "list", "engine", "model"],
      required: true,
    },
    // The feature values that made it match
    values: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false },
);

export const LABELS = ["fraud", "legit"] as const;
export const LABEL_SOURCES = ["merchant", "review", "chargeback"] as const;

const modelScoreSchema = new Schema(
  {
    version: { type: String, required: true },
    score: { type: Number, required: true },
    action: { type: String, enum: DECISIONS, required: true },
    // The features that pushed the score up most: { feature, logOdds }
    top: { type: [Schema.Types.Mixed], default: [] },
  },
  { _id: false },
);

/**
 * Every decision, with why and with every feature it was made from: the audit trail for a
 * blocked customer's complaint, and the training data for the model (#11).
 */
export const riskDecisionSchema = new Schema(
  {
    _id: { type: String, default: () => newId("rd") },
    merchantId: { type: Schema.Types.ObjectId, ref: "Merchant", required: true },
    mode: { type: String, enum: KEY_MODES, required: true },
    paymentIntentId: { type: String, required: true },
    decision: { type: String, enum: DECISIONS, required: true },
    reasons: { type: [reasonSchema], default: [] },
    features: { type: Schema.Types.Mixed, required: true },
    context: {
      ip: { type: String, default: null },
      deviceId: { type: String, default: null },
      userAgent: { type: String, default: null },
    },
    // Velocity data was unavailable (Redis down or slow): decided with what was known
    degraded: { type: Boolean, required: true, default: false },
    latencyMs: { type: Number, required: true },
    engineVersion: { type: String, required: true },
    rulesVersion: { type: Number, required: true },
    // The active model's score, and what it said on its own (part of the decision)
    model: { type: modelScoreSchema, default: null },
    // The shadow model's: recorded, never acted on, so it can be compared before promotion
    shadow: { type: modelScoreSchema, default: null },
    // What really happened, once known: from a merchant, a reviewer or a chargeback.
    // Catch rates are computed from these, and labelled decisions are training data
    label: {
      type: new Schema(
        {
          value: { type: String, enum: LABELS, required: true },
          source: { type: String, enum: LABEL_SOURCES, required: true },
          note: { type: String, default: null },
          by: { type: Schema.Types.ObjectId, ref: "User", default: null },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
riskDecisionSchema.index({ merchantId: 1, mode: 1, createdAt: -1, _id: -1 });
riskDecisionSchema.index({ merchantId: 1, decision: 1, createdAt: -1 });
riskDecisionSchema.index({ paymentIntentId: 1, createdAt: -1 });
// Catch-rate reports and training read labelled decisions only
riskDecisionSchema.index(
  { merchantId: 1, "label.value": 1, createdAt: -1 },
  { partialFilterExpression: { label: { $type: "object" } } },
);

export const MODEL_STATUSES = ["candidate", "shadow", "active", "retired"] as const;
export type ModelStatus = (typeof MODEL_STATUSES)[number];

/**
 * Trained risk models, versioned. One can be active (its score is part of every decision)
 * and one shadow (scored on every payment, recorded, never acted on). A new model goes
 * candidate → shadow → active, the old active becomes retired, and any retired version can
 * be made active again: a rollback is a promotion.
 */
export const riskModelSchema = new Schema(
  {
    _id: { type: String, required: true },
    status: { type: String, enum: MODEL_STATUSES, required: true },
    featureSet: { type: String, required: true },
    // The whole artifact (trees, thresholds, evaluation): risk/model/trainer.ts ModelArtifact
    artifact: { type: Schema.Types.Mixed, required: true },
    note: { type: String, default: null },
    promotedAt: { type: Date, default: null },
    retiredAt: { type: Date, default: null },
  },
  { timestamps: true },
);
// At most one active and one shadow, enforced by the database, not by hoping
riskModelSchema.index(
  { status: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ["active", "shadow"] } } },
);

export type RiskConfig = InferSchemaType<typeof riskConfigSchema>;
export type RiskListEntry = InferSchemaType<typeof riskListEntrySchema> & { _id: string };
export type RiskDecision = InferSchemaType<typeof riskDecisionSchema> & { _id: string };

export const REVIEW_STATUSES = ["open", "resolved"] as const;
export const REVIEW_OUTCOMES = ["approved", "rejected"] as const;
export const REVIEW_ACTIONS = ["none", "canceled", "refunded", "failed"] as const;

const reviewerSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true },
  },
  { _id: false },
);

/**
 * A payment the engine sent to review: one case per review decision, worked by one analyst
 * at a time. Claiming takes a lease (claim.expiresAt); an analyst who walks away loses the
 * case when it runs out, and the next claim takes it over. Every change is in history.
 */
export const riskReviewSchema = new Schema(
  {
    _id: { type: String, required: true },
    merchantId: { type: Schema.Types.ObjectId, ref: "Merchant", required: true },
    mode: { type: String, enum: KEY_MODES, required: true },
    decisionId: { type: String, required: true },
    paymentIntentId: { type: String, required: true },
    status: { type: String, enum: REVIEW_STATUSES, required: true, default: "open" },
    // Worked highest first: the model's score, or 0.5 when only rules flagged it
    priority: { type: Number, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    email: { type: String, default: null },
    // Why it's here, for the list: the names of the rules (and the model) that flagged it
    flaggedBy: { type: [String], default: [] },
    claim: {
      type: new Schema(
        {
          userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
          name: { type: String, required: true },
          at: { type: Date, required: true },
          expiresAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    resolution: {
      type: new Schema(
        {
          outcome: { type: String, enum: REVIEW_OUTCOMES, required: true },
          note: { type: String, default: null },
          by: { type: reviewerSchema, required: true },
          at: { type: Date, required: true },
          // What happened to the money: a rejected unpaid payment is canceled, a paid one
          // refunded (if asked, by someone allowed to). "failed" keeps the error
          action: { type: String, enum: REVIEW_ACTIONS, required: true, default: "none" },
          refundId: { type: String, default: null },
          error: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    // The AI analyst's summary, cached: regenerated only when the facts behind it change
    analysis: { type: Schema.Types.Mixed, default: null },
    history: {
      type: [
        new Schema(
          {
            type: { type: String, required: true },
            by: { type: reviewerSchema, default: null },
            note: { type: String, default: null },
            at: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
  },
  { timestamps: true },
);
riskReviewSchema.index({ decisionId: 1 }, { unique: true });
// The queue: open cases, highest priority first, then oldest
riskReviewSchema.index({ merchantId: 1, mode: 1, status: 1, priority: -1, createdAt: 1 });
riskReviewSchema.index({ merchantId: 1, email: 1, createdAt: -1 });
// The open cases across all merchants (the metrics gauge): a small index of just those
riskReviewSchema.index({ status: 1 }, { partialFilterExpression: { status: "open" } });

export type RiskModel = InferSchemaType<typeof riskModelSchema>;
export type RiskReview = InferSchemaType<typeof riskReviewSchema> & { _id: string };

export type RiskModels = {
  RiskModel: Model<RiskModel>;
  RiskReview: Model<RiskReview>;
  RiskConfig: Model<RiskConfig>;
  RiskListEntry: Model<RiskListEntry>;
  RiskDecision: Model<RiskDecision>;
};
