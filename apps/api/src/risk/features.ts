/**
 * Turns one payment attempt into its features. The only place that does: the engine calls it
 * when deciding, and the model's training replay (risk/model/replay.ts) calls it on simulated
 * attempts, so the model is trained on exactly what it is served.
 */
import { isPublicAddress } from "../webhooks/ssrf.js";
import type { Features } from "./rules.js";
import type { Velocity } from "./velocity.js";

export const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.info",
  "sharklasers.com",
  "10minutemail.com",
  "tempmail.com",
  "temp-mail.org",
  "yopmail.com",
  "trashmail.com",
  "getnada.com",
  "dispostable.com",
  "maildrop.cc",
  "throwawaymail.com",
  "fakeinbox.com",
  "mintemail.com",
]);

/** India is UTC+5:30 all year */
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

/** At most this many earlier payments are counted: past it, "a regular" is all it says */
export const HISTORY_CAP = 50;

export function domainOf(email: string | null): string | null {
  const at = email?.lastIndexOf("@") ?? -1;
  return email && at > 0 ? email.slice(at + 1).toLowerCase() : null;
}

export type Attempt = {
  amount: number;
  currency: string;
  /** Normalized: trimmed, lowercase */
  email: string | null;
  /** Normalized (risk/engine.ts normalizeIp) */
  ip: string | null;
  deviceId: string | null;
  at: number;
};

export function buildFeatures(
  attempt: Attempt,
  velocity: Velocity,
  successfulPayments: number,
): Features {
  const domain = domainOf(attempt.email);
  return {
    amount: attempt.amount,
    currency: attempt.currency,
    has_device: attempt.deviceId !== null,
    has_email: attempt.email !== null,
    email_domain: domain,
    disposable_email: attempt.email ? DISPOSABLE_DOMAINS.has(domain ?? "") : null,
    ip_private: attempt.ip ? !isPublicAddress(attempt.ip) : null,
    hour_ist: new Date(attempt.at + IST_OFFSET_MS).getUTCHours(),
    "customer.successful_payments": attempt.email
      ? Math.min(successfulPayments, HISTORY_CAP)
      : null,
    ...velocity,
  };
}
