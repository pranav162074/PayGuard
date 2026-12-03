import { Schema, type InferSchemaType, type Model, type Types } from "mongoose";

import { KEY_MODES } from "../models/constants.js";

const counts = (fields: string[]) =>
  Object.fromEntries(fields.map((f) => [f, { type: Number, required: true, default: 0 }]));

/**
 * One merchant's numbers for one day (in ANALYTICS_TIMEZONE), in one mode. Kept current by
 * the change stream (stream.ts), which recomputes a day from the source collections whenever
 * something on it changes. So a row is always exactly what the aggregation pipelines
 * (pipelines.ts) return for that day, never a counter that drifted.
 *
 * Payments count on the day they were created (a cohort: "of the payments started on
 * Tuesday, how many went through"), refunds on the day they were made, risk decisions on the
 * day they were taken. Amounts are paise; PayGuard takes INR only.
 */
export const dailyTotalSchema = new Schema(
  {
    _id: { type: String, required: true }, // merchantId:mode:day
    merchantId: { type: Schema.Types.ObjectId, ref: "Merchant", required: true },
    mode: { type: String, enum: KEY_MODES, required: true },
    day: { type: String, required: true },
    payments: counts(["created", "succeeded", "failed", "canceled", "open", "volume", "fees"]),
    refunds: counts(["count", "amount"]),
    risk: counts(["decisions", "allow", "review", "block", "fraud", "legit"]),
    computedAt: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false },
);
dailyTotalSchema.index({ merchantId: 1, mode: 1, day: 1 }, { unique: true });

/** Where the change stream got to, so a restart resumes instead of rebuilding */
export const analyticsStateSchema = new Schema(
  {
    _id: { type: String, required: true },
    resumeToken: { type: Schema.Types.Mixed, default: null },
    rebuiltAt: { type: Date, default: null },
    updatedAt: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false },
);

export type DailyTotal = InferSchemaType<typeof dailyTotalSchema> & { _id: string };
export type AnalyticsState = InferSchemaType<typeof analyticsStateSchema> & { _id: string };

export type AnalyticsModels = {
  DailyTotal: Model<DailyTotal>;
  AnalyticsState: Model<AnalyticsState>;
};

export type { Types };
