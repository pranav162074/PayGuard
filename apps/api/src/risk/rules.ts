/**
 * Risk rules: small JSON conditions over a fixed set of features, so a merchant can write
 * their own without being able to run code.
 *
 *     { "id": "big-new-customer", "name": "Big first payment", "action": "review",
 *       "when": { "all": [
 *         { "field": "customer.successful_payments", "op": "==", "value": 0 },
 *         { "field": "amount", "op": ">=", "value": 5000000 } ] } }
 *
 * Fields come from FEATURES, each with a type; a rule is checked against it when saved (an
 * unknown field, or comparing an email to a number, is refused then, not ignored at payment
 * time). A feature that couldn't be computed (velocity while Redis is down) is null, and a
 * condition on a null feature never matches.
 *
 * Combining: any "block" rule → block; otherwise any "review" rule → review, unless an
 * "allow" rule also matched (a merchant vouching for a customer can skip review, never a
 * block); otherwise allow.
 */
import { z } from "zod";

import type { Decision } from "./models.js";

type FeatureType = "number" | "boolean" | "string";

export const FEATURES = {
  amount: { type: "number", doc: "In paise" },
  amount_zscore: {
    type: "number",
    doc: "How unusual the amount is for this merchant (standard deviations, log scale)",
  },
  "velocity.ip.10m": { type: "number", doc: "Payment attempts from this IP, last 10 minutes" },
  "velocity.ip.1h": { type: "number", doc: "...last hour" },
  "velocity.device.10m": { type: "number", doc: "Attempts from this device, last 10 minutes" },
  "velocity.device.1h": { type: "number", doc: "...last hour" },
  "velocity.email.1h": { type: "number", doc: "Attempts by this email, last hour" },
  "velocity.email.24h": { type: "number", doc: "...last 24 hours" },
  "amount_sum.email.24h": { type: "number", doc: "Paise attempted by this email, 24 hours" },
  "distinct.emails_per_device.24h": { type: "number", doc: "Emails seen on this device" },
  "distinct.devices_per_email.24h": { type: "number", doc: "Devices seen for this email" },
  "distinct.ips_per_email.24h": { type: "number", doc: "IPs seen for this email" },
  "failures.ip.1h": { type: "number", doc: "Blocked attempts from this IP, last hour" },
  new_device_for_email: { type: "boolean", doc: "First time this email pays from this device" },
  has_device: { type: "boolean", doc: "The checkout sent a device id" },
  has_email: { type: "boolean", doc: "The payment has a customer email" },
  disposable_email: { type: "boolean", doc: "A throwaway-mailbox domain" },
  ip_private: { type: "boolean", doc: "A private or reserved IP (proxy misconfiguration?)" },
  email_domain: { type: "string", doc: "The part after @" },
  currency: { type: "string", doc: "INR, ..." },
  "customer.successful_payments": {
    type: "number",
    doc: "This email's earlier successful payments to this merchant",
  },
  hour_ist: { type: "number", doc: "Hour of day in India, 0-23" },
} as const satisfies Record<string, { type: FeatureType; doc: string }>;

export type FeatureName = keyof typeof FEATURES;
export type Features = { [K in FeatureName]: number | boolean | string | null };

const FEATURE_NAMES = Object.keys(FEATURES) as [FeatureName, ...FeatureName[]];
const NUMERIC_OPS = [">", ">=", "<", "<=", "==", "!="] as const;
const SET_OPS = ["in", "not_in"] as const;

const condition = z
  .strictObject({
    field: z.enum(FEATURE_NAMES),
    op: z.enum([...NUMERIC_OPS, ...SET_OPS]),
    value: z.union([
      z.number(),
      z.boolean(),
      z.string().max(200),
      z.array(z.union([z.string().max(200), z.number()])).max(500),
    ]),
  })
  .superRefine((c, ctx) => {
    const type = FEATURES[c.field].type;
    const set = (SET_OPS as readonly string[]).includes(c.op);
    if (set) {
      if (!Array.isArray(c.value))
        ctx.addIssue({ code: "custom", message: `${c.op} needs a list` });
      else if (c.value.some((v) => typeof v !== type))
        ctx.addIssue({ code: "custom", message: `${c.field} is a ${type}: the list must be too` });
      return;
    }
    if (typeof c.value !== type) {
      ctx.addIssue({ code: "custom", message: `${c.field} is a ${type}, not a ${typeof c.value}` });
    } else if (type !== "number" && c.op !== "==" && c.op !== "!=") {
      ctx.addIssue({ code: "custom", message: `${c.op} only compares numbers` });
    }
  });

export type Condition = z.infer<typeof condition>;

export const ruleSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes")
    .refine((id) => !id.startsWith("builtin-"), "builtin- is reserved"),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  action: z.enum(["allow", "review", "block"]),
  enabled: z.boolean().default(true),
  when: z
    .strictObject({
      all: z.array(condition).max(20).optional(),
      any: z.array(condition).max(20).optional(),
    })
    .refine((w) => (w.all?.length ?? 0) + (w.any?.length ?? 0) > 0, "A rule needs conditions"),
});

export type Rule = z.infer<typeof ruleSchema>;

export const rulesSchema = z
  .array(ruleSchema)
  .max(100)
  .superRefine((rules, ctx) => {
    const ids = new Set<string>();
    for (const rule of rules) {
      if (ids.has(rule.id))
        ctx.addIssue({ code: "custom", message: `Duplicate rule id ${rule.id}` });
      ids.add(rule.id);
    }
  });

/** The defaults every merchant starts with (each can be disabled, none edited). */
export const BUILTIN_RULES: Rule[] = [
  {
    id: "builtin-card-testing-ip",
    name: "Card testing from one IP",
    description: "Many attempts in minutes from one address: someone trying stolen cards",
    action: "block",
    enabled: true,
    when: { all: [{ field: "velocity.ip.10m", op: ">=", value: 10 }] },
  },
  {
    id: "builtin-repeated-blocks-ip",
    name: "Keeps trying after being blocked",
    action: "block",
    enabled: true,
    when: { all: [{ field: "failures.ip.1h", op: ">=", value: 3 }] },
  },
  {
    id: "builtin-device-many-emails",
    name: "One device, many customers",
    description: "Several different emails paying from one device in a day",
    action: "block",
    enabled: true,
    when: { all: [{ field: "distinct.emails_per_device.24h", op: ">=", value: 4 }] },
  },
  {
    id: "builtin-ip-busy",
    name: "Busy IP",
    action: "review",
    enabled: true,
    when: { all: [{ field: "velocity.ip.1h", op: ">=", value: 20 }] },
  },
  {
    id: "builtin-email-many-devices",
    name: "One customer, many devices",
    action: "review",
    enabled: true,
    when: { all: [{ field: "distinct.devices_per_email.24h", op: ">=", value: 4 }] },
  },
  {
    id: "builtin-amount-anomaly",
    name: "Unusual amount for this merchant",
    action: "review",
    enabled: true,
    when: { all: [{ field: "amount_zscore", op: ">=", value: 3 }] },
  },
  {
    id: "builtin-big-first-payment",
    name: "Large first payment",
    description: "A new customer paying ₹50,000 or more",
    action: "review",
    enabled: true,
    when: {
      all: [
        { field: "customer.successful_payments", op: "==", value: 0 },
        { field: "amount", op: ">=", value: 5_000_000 },
      ],
    },
  },
  {
    id: "builtin-disposable-email",
    name: "Throwaway email address",
    action: "review",
    enabled: true,
    when: { all: [{ field: "disposable_email", op: "==", value: true }] },
  },
  {
    id: "builtin-email-spend-spike",
    name: "Large spend by one email in a day",
    action: "review",
    enabled: true,
    when: { all: [{ field: "amount_sum.email.24h", op: ">=", value: 20_000_000 }] },
  },
];

function holds(c: Condition, features: Features): boolean {
  const actual = features[c.field];
  if (actual === null) return false;
  if (c.op === "in" || c.op === "not_in") {
    const list = c.value as (string | number)[];
    const found = list.includes(actual as string | number);
    return c.op === "in" ? found : !found;
  }
  switch (c.op) {
    case "==":
      return actual === c.value;
    case "!=":
      return actual !== c.value;
    case ">":
      return (actual as number) > (c.value as number);
    case ">=":
      return (actual as number) >= (c.value as number);
    case "<":
      return (actual as number) < (c.value as number);
    case "<=":
      return (actual as number) <= (c.value as number);
  }
}

export function matches(rule: Rule, features: Features): boolean {
  const all = rule.when.all ?? [];
  const any = rule.when.any ?? [];
  return (
    all.every((c) => holds(c, features)) &&
    (any.length === 0 || any.some((c) => holds(c, features)))
  );
}

export type Reason = {
  rule: string;
  name: string;
  action: Decision;
  source: "builtin" | "merchant" | "list" | "engine" | "model";
  values: Record<string, unknown>;
};

const SEVERITY: Record<Decision, number> = { allow: 0, review: 1, block: 2 };

export function combine(reasons: Reason[]): Decision {
  if (reasons.some((r) => r.action === "block")) return "block";
  const review = reasons.some((r) => r.action === "review");
  const vouched = reasons.some((r) => r.action === "allow" && r.source !== "engine");
  return review && !vouched ? "review" : "allow";
}

export function stricter(a: Decision, b: Decision): Decision {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

/** Evaluates rules (built-in ones minus the disabled, then the merchant's) on features. */
export function evaluate(
  features: Features,
  merchantRules: Rule[],
  disabledBuiltins: string[] = [],
): Reason[] {
  const reasons: Reason[] = [];
  const disabled = new Set(disabledBuiltins);
  const run = (rule: Rule, source: "builtin" | "merchant") => {
    if (!rule.enabled || disabled.has(rule.id) || !matches(rule, features)) return;
    const fields = [...(rule.when.all ?? []), ...(rule.when.any ?? [])].map((c) => c.field);
    reasons.push({
      rule: rule.id,
      name: rule.name,
      action: rule.action,
      source,
      values: Object.fromEntries(fields.map((f) => [f, features[f]])),
    });
  };
  for (const rule of BUILTIN_RULES) run(rule, "builtin");
  for (const rule of merchantRules) run(rule, "merchant");
  return reasons;
}
