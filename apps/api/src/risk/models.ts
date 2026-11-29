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
    source: { type: String, enum: ["builtin", "merchant", "list", "engine"], required: true },
    // The feature values that made it match
    values: { type: Schema.Types.Mixed, default: {} },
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
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
riskDecisionSchema.index({ merchantId: 1, mode: 1, createdAt: -1, _id: -1 });
riskDecisionSchema.index({ merchantId: 1, decision: 1, createdAt: -1 });
riskDecisionSchema.index({ paymentIntentId: 1, createdAt: -1 });

export type RiskConfig = InferSchemaType<typeof riskConfigSchema>;
export type RiskListEntry = InferSchemaType<typeof riskListEntrySchema> & { _id: string };
export type RiskDecision = InferSchemaType<typeof riskDecisionSchema> & { _id: string };

export type RiskModels = {
  RiskConfig: Model<RiskConfig>;
  RiskListEntry: Model<RiskListEntry>;
  RiskDecision: Model<RiskDecision>;
};
