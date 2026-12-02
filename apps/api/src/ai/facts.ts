/**
 * The facts a case summary may use, numbered: F1, F2... Everything the model says about a
 * case has to cite them, and the check in grounding.ts holds it to that. Built from the
 * engine's own records (the decision's rule hits, the model's score and contributions, the
 * features, the customer's history, similar past cases), masked (pii.ts) on the way.
 */
import { createHash } from "node:crypto";

import { refundedOf, type PaymentIntent } from "../payments/models.js";
import type { RiskDecision, RiskReview } from "../risk/models.js";
import { Aliases, maskEmail, maskIp, scrub } from "./pii.js";
import type { SimilarCase } from "./similar.js";

export type Fact = { id: string; text: string };

const rupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// The features a person would ask about, in words
const FEATURE_TEXT: Record<string, (v: unknown) => string | null> = {
  "customer.successful_payments": (v) =>
    v === null
      ? null
      : v === 0
        ? "This customer has no earlier successful payments here"
        : `This customer has ${typeof v === "number" ? v : "some"} earlier successful payments here`,
  new_device_for_email: (v) =>
    v === true
      ? "The device is new for this email"
      : v === false
        ? "The device has been used with this email before"
        : null,
  disposable_email: (v) => (v === true ? "The email is on a throwaway domain" : null),
  amount_zscore: (v) =>
    typeof v === "number"
      ? `The amount is ${v} standard deviations from this merchant's usual (log scale)`
      : null,
  "velocity.ip.1h": (v) =>
    typeof v === "number" && v > 1 ? `${v} attempts from this network in the last hour` : null,
  "velocity.device.1h": (v) =>
    typeof v === "number" && v > 1 ? `${v} attempts from this device in the last hour` : null,
  "velocity.email.24h": (v) =>
    typeof v === "number" && v > 1 ? `${v} attempts with this email in the last 24 hours` : null,
  "distinct.emails_per_device.24h": (v) =>
    typeof v === "number" && v > 1 ? `This device paid as ${v} different emails in 24 hours` : null,
  "distinct.devices_per_email.24h": (v) =>
    typeof v === "number" && v > 1
      ? `This email paid from ${v} different devices in 24 hours`
      : null,
  "failures.ip.1h": (v) =>
    typeof v === "number" && v > 0
      ? `${v} blocked attempts from this network in the last hour`
      : null,
  hour_ist: (v) => (typeof v === "number" ? `It was made at ${v}:00 India time` : null),
  ip_private: (v) => (v === true ? "The IP address is private or reserved" : null),
};

export type CaseFacts = { facts: Fact[]; hash: string };

export function caseFacts(input: {
  review: RiskReview;
  decision: RiskDecision | null;
  intent: PaymentIntent | null;
  history: PaymentIntent[];
  pastReviews: RiskReview[];
  similar: SimilarCase[];
}): CaseFacts {
  const { review, decision, intent, history, pastReviews, similar } = input;
  const aliases = new Aliases();
  const lines: string[] = [];
  lines.push(
    `The payment is ${rupees(review.amount)} (${review.currency}), status ${intent?.status ?? "unknown"}`,
  );
  if (review.email) lines.push(`Customer email: ${maskEmail(review.email)}`);
  if (decision) {
    for (const r of decision.reasons) {
      if (r.source === "model") continue;
      const values = Object.entries((r.values ?? {}) as Record<string, unknown>)
        .map(
          ([k, v]) =>
            `${k}=${typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}`,
        )
        .join(", ");
      lines.push(
        `Rule "${r.name}" (${r.source}) said ${r.action}${values ? ` because ${values}` : ""}`,
      );
    }
    if (decision.model) {
      lines.push(
        `The risk model (${decision.model.version}) scored it ${Math.round(decision.model.score * 100)}% and said ${decision.model.action}`,
      );
      for (const c of decision.model.top as { feature: string; logOdds: number }[]) {
        lines.push(`Model: "${c.feature}" raised the score by ${c.logOdds.toFixed(2)} log-odds`);
      }
    }
    for (const [feature, describe] of Object.entries(FEATURE_TEXT)) {
      const text = describe((decision.features as Record<string, unknown>)[feature] ?? null);
      if (text) lines.push(text);
    }
    if (decision.degraded)
      lines.push("It was decided without velocity data (Redis was unavailable)");
    if (decision.context?.ip) lines.push(`Network: ${maskIp(decision.context.ip)}`);
    if (decision.context?.deviceId)
      lines.push(`Device: ${aliases.of("device", decision.context.deviceId)}`);
  }
  if (history.length > 0) {
    const ok = history.filter((p) => p.status === "succeeded").length;
    lines.push(`This email made ${history.length} other payments here: ${ok} succeeded`);
    const refunded = history.filter((p) => refundedOf(p) > 0).length;
    if (refunded > 0) lines.push(`${refunded} of those were refunded`);
  } else if (review.email) {
    lines.push("This email has made no other payments here");
  }
  for (const r of pastReviews) {
    if (r.resolution)
      lines.push(
        `An earlier review of this email (${rupees(r.amount)}) was ${r.resolution.outcome}`,
      );
  }
  if (similar.length > 0) {
    const fraud = similar.filter((s) => s.label === "fraud").length;
    lines.push(
      `Of the ${similar.length} most similar past payments with a known outcome, ${fraud} were fraud`,
    );
    for (const s of similar.slice(0, 3)) {
      lines.push(
        `A similar past payment (${aliases.of("case", s.decisionId)}, ${rupees(s.amount)}) turned out ${s.label}`,
      );
    }
  }
  const facts = lines.map((text, i) => ({ id: `F${i + 1}`, text: scrub(text) }));
  const hash = createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16);
  return { facts, hash };
}
