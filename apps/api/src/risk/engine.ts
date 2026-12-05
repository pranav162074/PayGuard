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
import { observeWithTrace, riskDecisions, riskDuration } from "../observability/metrics.js";
import { withSpan } from "../observability/tracing.js";

import type { Redis } from "ioredis";

import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { Models } from "../models/index.js";
import type { PaymentIntent } from "../payments/models.js";
import { buildFeatures, domainOf, HISTORY_CAP } from "./features.js";
import { openReview } from "./reviews.js";
import type { Decision, RiskListEntry } from "./models.js";
import { combine, evaluate, rulesSchema, stricter, type Reason, type Rule } from "./rules.js";
import { NO_VELOCITY, recordOutcome, velocity, type Signals } from "./velocity.js";
import { score, servingModels, type ModelScore } from "./model/registry.js";
import { toVector } from "./model/vector.js";

export const ENGINE_VERSION = "rules+model-1";
const CONFIG_CACHE_MS = 5000;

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

/**
 * This customer's earlier successful payments to this merchant. $type repeats the index's
 * partial filter: without it MongoDB can't tell the partial index covers the query, and read
 * every payment instead (src/scripts/explain.ts: 200,000 documents for one answer, against 3).
 * A test checks the plan.
 */
export function returningCustomerFilter(
  intent: Pick<PaymentIntent, "_id" | "merchantId">,
  email: string,
) {
  return {
    merchantId: intent.merchantId,
    "customer.email": { $eq: email, $type: "string" as const },
    status: "succeeded" as const,
    _id: { $ne: intent._id },
  };
}

/** Decides on one payment attempt, saves the decision on the intent, and returns it. */
export async function assessPayment(
  deps: RiskDeps,
  intent: PaymentIntent,
  context: RiskContext,
  now = new Date(),
): Promise<Assessment> {
  return withSpan("risk.assess", { "payguard.payment_intent_id": intent._id }, async (span) => {
    const result = await decide(deps, intent, context, now);
    span.setAttributes({
      "payguard.risk.decision": result.decision,
      "payguard.risk.degraded": result.degraded,
      "payguard.risk.rules": result.reasons.map((r) => r.rule).join(","),
    });
    riskDecisions.inc({ decision: result.decision, degraded: String(result.degraded) });
    return result;
  });
}

async function decide(
  deps: RiskDeps,
  intent: PaymentIntent,
  context: RiskContext,
  now: Date,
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
  const [found, lists, rules, history, serving] = await Promise.all([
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
      ? models.PaymentIntent.countDocuments(returningCustomerFilter(intent, email)).limit(
          HISTORY_CAP,
        )
      : Promise.resolve(0),
    servingModels(models, deps.logger),
  ]);

  const features = buildFeatures(
    { amount: intent.amount, currency: intent.currency, email, ip, deviceId, at: now.getTime() },
    found,
    history,
  );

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
  // The models read velocity: without it their input isn't what they were trained on, so
  // they sit out and the fail mode below decides
  const degraded = health.degraded;
  let model: ModelScore | null = null;
  let shadow: ModelScore | null = null;
  if (!degraded && (serving.active || serving.shadow)) {
    const vector = toVector(features);
    model = serving.active ? score(serving.active, vector) : null;
    shadow = serving.shadow ? score(serving.shadow, vector) : null;
  }
  if (model && model.action !== "allow" && blocked.length === 0 && vouched.length === 0) {
    reasons.push({
      rule: "model",
      name: "Risk model",
      action: model.action,
      source: "model",
      values: { score: model.score, version: model.version, top: model.top },
    });
  }
  let decision = blocked.length > 0 ? "block" : combine(reasons);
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
  // The decision itself; saving it below isn't on the clock (it's the same either way)
  observeWithTrace(riskDuration, latencyMs / 1000);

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
    model,
    shadow,
  });
  await models.PaymentIntent.updateOne(
    { _id: intent._id },
    { $set: { risk: { decision, decisionId: saved._id, assessedAt: now } } },
  );
  // A person looks at every review: it joins the queue now, before the payment can complete
  if (decision === "review") {
    await openReview(models, saved.toObject(), intent, now);
  }
  // Not on the customer's critical path
  void recordOutcome(deps.redis, signals, decision, now.getTime()).catch((err: unknown) => {
    deps.logger.warn({ err }, "Couldn't record the risk outcome");
  });
  if (decision !== "allow") {
    deps.logger.info(
      {
        paymentIntentId: intent._id,
        decision,
        rules: reasons.map((r) => r.rule),
        modelScore: model?.score,
        latencyMs,
      },
      "Risk decision",
    );
  }
  return { decision, decisionId: saved._id, reasons, latencyMs, degraded };
}
