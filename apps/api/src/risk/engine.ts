/**
 * The risk engine: allow, review or block a payment attempt, in well under 50 ms.
 *
 * It runs when the customer opens checkout, before a Razorpay order exists, so a blocked
 * attempt never reaches the gateway (or costs a gateway fee). Inputs, fetched in parallel:
 *
 * - velocity from Redis, in one pipelined round trip (risk/velocity.ts)
 * - the merchant's block and allow lists, and their rules (cached for a few seconds)
 * - whether this customer has paid the merchant before
 *
 * Then the built-in and merchant rules (risk/rules.ts) decide, and the decision is saved with
 * every reason and every feature: why a customer was blocked can always be answered, and the
 * saved features are what the model in #11 trains on.
 *
 * If Redis is down or slow (RISK_REDIS_TIMEOUT_MS), velocity is unknown: the engine decides
 * without it and the decision is at least RISK_FAIL_MODE ("review" by default). Payments
 * keep flowing, with a person looking at what couldn't be checked.
 */
import { performance } from "node:perf_hooks";
import { BlockList, isIP } from "node:net";

import type { Redis } from "ioredis";

import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { Models } from "../models/index.js";
import type { PaymentIntent } from "../payments/models.js";
import { isPublicAddress } from "../webhooks/ssrf.js";
import type { Decision, RiskListEntry } from "./models.js";
import {
  combine,
  evaluate,
  rulesSchema,
  stricter,
  type Features,
  type Reason,
  type Rule,
} from "./rules.js";
import { NO_VELOCITY, recordOutcome, velocity, type Signals } from "./velocity.js";

export const ENGINE_VERSION = "rules-1";
const CONFIG_CACHE_MS = 5000;

const DISPOSABLE_DOMAINS = new Set([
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

export type RiskDeps = {
  config: Config;
  logger: Logger;
  models: Models;
  redis: Redis;
};

export type RiskContext = {
  ip: string | null;
  deviceId: string | null;
  userAgent: string | null;
};

export type Assessment = {
  decision: Decision;
  decisionId: string;
  reasons: Reason[];
  latencyMs: number;
  degraded: boolean;
};

type MerchantRules = { version: number; rules: Rule[]; disabledBuiltins: string[] };
const configCache = new Map<string, { at: number; value: MerchantRules }>();

export function forgetMerchantRules(merchantId: string): void {
  configCache.delete(merchantId);
}

async function merchantRules(models: Models, merchantId: string): Promise<MerchantRules> {
  const cached = configCache.get(merchantId);
  if (cached && Date.now() - cached.at < CONFIG_CACHE_MS) return cached.value;
  const row = await models.RiskConfig.findOne({ merchantId }).lean();
  // Saved rules were validated when saved; parsing again guards against hand-edited data
  const parsed = rulesSchema.safeParse(row?.rules ?? []);
  const value = {
    version: row?.version ?? 0,
    rules: parsed.success ? parsed.data : [],
    disabledBuiltins: row?.disabledBuiltins ?? [],
  };
  configCache.set(merchantId, { at: Date.now(), value });
  return value;
}

export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const bare = ip.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  return isIP(bare) ? bare : null;
}

function domainOf(email: string | null): string | null {
  const at = email?.lastIndexOf("@") ?? -1;
  return email && at > 0 ? email.slice(at + 1).toLowerCase() : null;
}

async function listHits(
  models: Models,
  merchantId: PaymentIntent["merchantId"],
  ip: string | null,
  deviceId: string | null,
  email: string | null,
  phone: string | null,
  now: Date,
): Promise<RiskListEntry[]> {
  const candidates: { type: string; value: string }[] = [];
  if (email) candidates.push({ type: "email", value: email });
  const domain = domainOf(email);
  if (domain) candidates.push({ type: "email_domain", value: domain });
  if (phone) candidates.push({ type: "phone", value: phone });
  if (ip) candidates.push({ type: "ip", value: ip });
  if (deviceId) candidates.push({ type: "device", value: deviceId });
  const filter: Record<string, unknown> = {
    merchantId,
    $and: [
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
      { $or: [...candidates, ...(ip ? [{ type: "ip_range" }] : [])] },
    ],
  };
  if (candidates.length === 0 && !ip) return [];
  const rows = await models.RiskListEntry.find(filter).lean<RiskListEntry[]>();
  return rows.filter((row) => {
    if (row.type !== "ip_range") return true;
    if (!ip) return false;
    const [network, bits] = row.value.split("/");
    const family = isIP(network ?? "") === 6 ? "ipv6" : "ipv4";
    if (isIP(ip) !== isIP(network ?? "")) return false;
    const list = new BlockList();
    list.addSubnet(network ?? "", Number(bits), family);
    return list.check(ip, family);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`No answer within ${ms} ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Decides on one payment attempt, saves the decision on the intent, and returns it. */
export async function assessPayment(
  deps: RiskDeps,
  intent: PaymentIntent,
  context: RiskContext,
  now = new Date(),
): Promise<Assessment> {
  const started = performance.now();
  const { models, config } = deps;
  const merchantId = intent.merchantId.toString();
  const email = intent.customer?.email?.trim().toLowerCase() || null;
  const phone = intent.customer?.phone?.replace(/[^\d+]/g, "") || null;
  const ip = normalizeIp(context.ip);
  const deviceId = context.deviceId;
  const attemptId = `${intent._id}:${now.getTime()}`;
  const signals: Signals = {
    merchantId,
    attemptId,
    amount: intent.amount,
    currency: intent.currency,
    ip,
    deviceId,
    email,
  };

  // Set from inside the velocity catch: an object, so the flow analysis sees it change
  const health = { degraded: false };
  const [found, lists, rules, history] = await Promise.all([
    withTimeout(velocity(deps.redis, signals, now.getTime()), config.risk.redisTimeoutMs).catch(
      (err: unknown) => {
        health.degraded = true;
        deps.logger.warn({ err, paymentIntentId: intent._id }, "Risk velocity unavailable");
        return NO_VELOCITY;
      },
    ),
    listHits(models, intent.merchantId, ip, deviceId, email, phone, now),
    merchantRules(models, merchantId),
    email
      ? models.PaymentIntent.countDocuments({
          merchantId: intent.merchantId,
          "customer.email": intent.customer?.email,
          status: "succeeded",
          _id: { $ne: intent._id },
        }).limit(50)
      : Promise.resolve(0),
  ]);

  const hourIst = new Date(now.getTime() + (5 * 60 + 30) * 60_000).getUTCHours();
  const features: Features = {
    amount: intent.amount,
    currency: intent.currency,
    has_device: deviceId !== null,
    has_email: email !== null,
    email_domain: domainOf(email),
    disposable_email: email ? DISPOSABLE_DOMAINS.has(domainOf(email) ?? "") : null,
    ip_private: ip ? !isPublicAddress(ip) : null,
    hour_ist: hourIst,
    "customer.successful_payments": email ? history : null,
    ...found,
  };

  const reasons: Reason[] = [];
  const blocked = lists.filter((l) => l.list === "block");
  const vouched = lists.filter((l) => l.list === "allow");
  for (const entry of [...blocked, ...vouched]) {
    reasons.push({
      rule: `list-${entry.list}-${entry.type}`,
      name: `${entry.list === "block" ? "Blocked" : "Allowed"} ${entry.type.replace("_", " ")}`,
      action: entry.list === "block" ? "block" : "allow",
      source: "list",
      values: { entry: entry._id, reason: entry.reason },
    });
  }
  // An allow-listed customer skips the rules; a block-listed one is blocked whatever else
  if (blocked.length === 0 && vouched.length === 0) {
    reasons.push(...evaluate(features, rules.rules, rules.disabledBuiltins));
  }
  let decision = blocked.length > 0 ? "block" : combine(reasons);
  const degraded = health.degraded;
  if (degraded && blocked.length === 0) {
    reasons.push({
      rule: "engine-degraded",
      name: "Velocity checks unavailable",
      action: config.risk.failMode,
      source: "engine",
      values: {},
    });
    decision = stricter(decision, config.risk.failMode);
  }
  const latencyMs = Math.round((performance.now() - started) * 100) / 100;

  const saved = await models.RiskDecision.create({
    merchantId: intent.merchantId,
    mode: intent.mode,
    paymentIntentId: intent._id,
    decision,
    reasons,
    features,
    context: { ip, deviceId, userAgent: context.userAgent },
    degraded,
    latencyMs,
    engineVersion: ENGINE_VERSION,
    rulesVersion: rules.version,
  });
  await models.PaymentIntent.updateOne(
    { _id: intent._id },
    { $set: { risk: { decision, decisionId: saved._id, assessedAt: now } } },
  );
  // Not on the customer's critical path
  void recordOutcome(deps.redis, signals, decision, now.getTime()).catch((err: unknown) => {
    deps.logger.warn({ err }, "Couldn't record the risk outcome");
  });
  if (decision !== "allow") {
    deps.logger.info(
      { paymentIntentId: intent._id, decision, rules: reasons.map((r) => r.rule), latencyMs },
      "Risk decision",
    );
  }
  return { decision, decisionId: saved._id, reasons, latencyMs, degraded };
}
