/**
 * Features (risk/rules.ts FEATURES) as the numbers the model reads. Training and serving both
 * call toVector, so they can't drift apart; FEATURE_SET names this exact list, and a model
 * trained on another list is refused at load time rather than fed the wrong columns.
 *
 * A feature that couldn't be computed (no email, so no email velocity) is NaN: the trees
 * learn which way missing values should go, rather than mistaking "unknown" for zero.
 */
import { createHash } from "node:crypto";

import type { FeatureName, Features } from "../rules.js";

type Column = { name: string; of: (f: Features) => number };

const num = (name: FeatureName): Column => ({
  name,
  of: (f) => (typeof f[name] === "number" ? f[name] : Number.NaN),
});
const bool = (name: FeatureName): Column => ({
  name,
  of: (f) => (typeof f[name] === "boolean" ? (f[name] ? 1 : 0) : Number.NaN),
});
const hour = (f: Features) => (typeof f.hour_ist === "number" ? f.hour_ist : Number.NaN);

export const COLUMNS: readonly Column[] = [
  // Amounts span 4 orders of magnitude: the log is what's comparable
  {
    name: "log_amount",
    of: (f) => (typeof f.amount === "number" ? Math.log(f.amount) : Number.NaN),
  },
  num("amount_zscore"),
  num("velocity.ip.10m"),
  num("velocity.ip.1h"),
  num("velocity.device.10m"),
  num("velocity.device.1h"),
  num("velocity.email.1h"),
  num("velocity.email.24h"),
  {
    name: "log_amount_sum.email.24h",
    of: (f) => {
      const v = f["amount_sum.email.24h"];
      return typeof v === "number" ? Math.log1p(v) : Number.NaN;
    },
  },
  num("distinct.emails_per_device.24h"),
  num("distinct.devices_per_email.24h"),
  num("distinct.ips_per_email.24h"),
  num("failures.ip.1h"),
  bool("new_device_for_email"),
  bool("has_device"),
  bool("has_email"),
  bool("disposable_email"),
  bool("ip_private"),
  num("customer.successful_payments"),
  // Hour of day as a point on a circle: 23:00 and 00:00 are neighbours
  { name: "hour_sin", of: (f) => Math.sin((2 * Math.PI * hour(f)) / 24) },
  { name: "hour_cos", of: (f) => Math.cos((2 * Math.PI * hour(f)) / 24) },
];

export const COLUMN_NAMES = COLUMNS.map((c) => c.name);

export const FEATURE_SET = createHash("sha256")
  .update(COLUMN_NAMES.join("\n"))
  .digest("hex")
  .slice(0, 12);

export function toVector(features: Features): Float64Array {
  const out = new Float64Array(COLUMNS.length);
  COLUMNS.forEach((column, i) => {
    out[i] = column.of(features);
  });
  return out;
}
