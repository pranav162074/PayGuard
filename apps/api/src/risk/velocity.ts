/**
 * Velocity features from Redis: sliding windows, not fixed buckets.
 *
 * Each counter is a sorted set of attempts scored by time. A Lua script trims what's older
 * than the longest window, adds this attempt and counts each window, atomically, so two
 * attempts at once both count. Fixed buckets ("attempts this minute") reset on the minute,
 * letting 2× the limit through across a boundary; a sliding window can't be gamed that way.
 *
 * All of one payment's counters go to Redis in a single pipelined round trip. Keys are
 * per merchant and expire with their longest window, so memory stays bounded.
 */
import { createHash } from "node:crypto";

import type { Redis } from "ioredis";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const SEEN_TTL_SECONDS = 90 * 24 * 60 * 60;

// KEYS[1] = zset; ARGV = now, member, keepMs, window1Ms, window2Ms → { count1, count2 }
const HIT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[3])
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return { redis.call('ZCOUNT', KEYS[1], ARGV[1] - ARGV[4], '+inf'),
         redis.call('ZCOUNT', KEYS[1], ARGV[1] - ARGV[5], '+inf') }`;

// Distinct values in a window: the value is the member, so seeing it again only moves it
// KEYS[1] = zset; ARGV = now, value, keepMs → count
const DISTINCT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[3])
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return redis.call('ZCARD', KEYS[1])`;

// Total amount in a window: members are "<attempt>:<amount>"
// KEYS[1] = zset; ARGV = now, member, amount, keepMs → sum
const SUM = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[4])
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2] .. ':' .. ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
local total = 0
for _, m in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  total = total + tonumber(string.match(m, ':(%d+)$'))
end
return total`;

// Read-only count in a window. KEYS[1] = zset; ARGV = now, windowMs
const COUNT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[2])
return redis.call('ZCOUNT', KEYS[1], ARGV[1] - ARGV[2], '+inf')`;

// 1 if the value is new in the set (then remembered). KEYS[1] = set; ARGV = value, ttlSeconds
const FIRST_SEEN = `
local added = redis.call('SADD', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return added`;

// Welford's running mean and variance of log(amount), per merchant: read, then update
// KEYS[1] = hash; ARGV = x, update (1/0) → { n, mean, m2 } before the update
const STATS = `
local n = tonumber(redis.call('HGET', KEYS[1], 'n') or '0')
local mean = tonumber(redis.call('HGET', KEYS[1], 'mean') or '0')
local m2 = tonumber(redis.call('HGET', KEYS[1], 'm2') or '0')
if ARGV[2] == '1' then
  local x = tonumber(ARGV[1])
  local n1 = n + 1
  local delta = x - mean
  local mean1 = mean + delta / n1
  redis.call('HSET', KEYS[1], 'n', n1, 'mean', mean1, 'm2', m2 + delta * (x - mean1))
end
return { tostring(n), tostring(mean), tostring(m2) }`;

type RiskRedis = Redis & {
  riskHit(
    key: string,
    now: number,
    member: string,
    keep: number,
    w1: number,
    w2: number,
  ): Promise<[number, number]>;
  riskDistinct(key: string, now: number, value: string, keep: number): Promise<number>;
  riskSum(key: string, now: number, member: string, amount: number, keep: number): Promise<number>;
  riskCount(key: string, now: number, window: number): Promise<number>;
  riskFirstSeen(key: string, value: string, ttl: number): Promise<number>;
  riskStats(key: string, x: number, update: string): Promise<[string, string, string]>;
};

export function withRiskCommands(redis: Redis): RiskRedis {
  const r = redis as RiskRedis;
  if (typeof r.riskHit !== "function") {
    r.defineCommand("riskHit", { numberOfKeys: 1, lua: HIT });
    r.defineCommand("riskDistinct", { numberOfKeys: 1, lua: DISTINCT });
    r.defineCommand("riskSum", { numberOfKeys: 1, lua: SUM });
    r.defineCommand("riskCount", { numberOfKeys: 1, lua: COUNT });
    r.defineCommand("riskFirstSeen", { numberOfKeys: 1, lua: FIRST_SEEN });
    r.defineCommand("riskStats", { numberOfKeys: 1, lua: STATS });
  }
  return r;
}

/** Customer identifiers are hashed in keys: Redis needn't hold emails in clear. */
const h = (value: string) => createHash("sha256").update(value).digest("base64url").slice(0, 22);

export type Signals = {
  merchantId: string;
  attemptId: string;
  amount: number;
  currency: string;
  ip: string | null;
  deviceId: string | null;
  email: string | null;
};

export type Velocity = {
  "velocity.ip.10m": number | null;
  "velocity.ip.1h": number | null;
  "velocity.device.10m": number | null;
  "velocity.device.1h": number | null;
  "velocity.email.1h": number | null;
  "velocity.email.24h": number | null;
  "amount_sum.email.24h": number | null;
  "distinct.emails_per_device.24h": number | null;
  "distinct.devices_per_email.24h": number | null;
  "distinct.ips_per_email.24h": number | null;
  "failures.ip.1h": number | null;
  new_device_for_email: boolean | null;
  amount_zscore: number | null;
};

export const NO_VELOCITY: Velocity = {
  "velocity.ip.10m": null,
  "velocity.ip.1h": null,
  "velocity.device.10m": null,
  "velocity.device.1h": null,
  "velocity.email.1h": null,
  "velocity.email.24h": null,
  "amount_sum.email.24h": null,
  "distinct.emails_per_device.24h": null,
  "distinct.devices_per_email.24h": null,
  "distinct.ips_per_email.24h": null,
  "failures.ip.1h": null,
  new_device_for_email: null,
  amount_zscore: null,
};

/** Fewer payments than this and the merchant's amounts say nothing yet */
export const MIN_AMOUNT_SAMPLES = 20;

export async function velocity(redis: Redis, s: Signals, now: number): Promise<Velocity> {
  const r = withRiskCommands(redis);
  const p = `risk:${s.merchantId}`;
  const pipe = r.pipeline() as unknown as RiskRedis & {
    exec(): Promise<[Error | null, unknown][] | null>;
  };
  const slots: (keyof Velocity | "stats")[] = [];
  const add = (slot: keyof Velocity | "stats", run: () => void) => {
    slots.push(slot);
    run();
  };
  if (s.ip) {
    const ip = h(s.ip);
    add(
      "velocity.ip.10m",
      () => void pipe.riskHit(`${p}:ip:${ip}`, now, s.attemptId, HOUR, 10 * MINUTE, HOUR),
    );
    add("failures.ip.1h", () => void pipe.riskCount(`${p}:fail:${ip}`, now, HOUR));
  }
  if (s.deviceId) {
    const device = h(s.deviceId);
    add(
      "velocity.device.10m",
      () => void pipe.riskHit(`${p}:dev:${device}`, now, s.attemptId, HOUR, 10 * MINUTE, HOUR),
    );
    if (s.email) {
      add(
        "distinct.emails_per_device.24h",
        () => void pipe.riskDistinct(`${p}:dev-emails:${device}`, now, h(s.email as string), DAY),
      );
    }
  }
  if (s.email) {
    const email = h(s.email);
    add(
      "velocity.email.1h",
      () => void pipe.riskHit(`${p}:email:${email}`, now, s.attemptId, DAY, HOUR, DAY),
    );
    add(
      "amount_sum.email.24h",
      () => void pipe.riskSum(`${p}:email-amt:${email}`, now, s.attemptId, s.amount, DAY),
    );
    if (s.deviceId) {
      const device = h(s.deviceId);
      add(
        "distinct.devices_per_email.24h",
        () => void pipe.riskDistinct(`${p}:email-devs:${email}`, now, device, DAY),
      );
      add(
        "new_device_for_email",
        () => void pipe.riskFirstSeen(`${p}:email-seen:${email}`, device, SEEN_TTL_SECONDS),
      );
    }
    if (s.ip) {
      add(
        "distinct.ips_per_email.24h",
        () => void pipe.riskDistinct(`${p}:email-ips:${email}`, now, h(s.ip as string), DAY),
      );
    }
  }
  add("stats", () => void pipe.riskStats(`${p}:amounts:${s.currency}`, Math.log(s.amount), "0"));

  const results = await pipe.exec();
  if (!results) throw new Error("Redis returned no results");
  const out: Velocity = { ...NO_VELOCITY };
  results.forEach(([err, value], i) => {
    if (err) throw err;
    const slot = slots[i];
    if (slot === "stats") {
      const [n, mean, m2] = (value as string[]).map(Number) as [number, number, number];
      const variance = n > 1 ? m2 / (n - 1) : 0;
      out.amount_zscore =
        n >= MIN_AMOUNT_SAMPLES && variance > 0
          ? Math.round(((Math.log(s.amount) - mean) / Math.sqrt(variance)) * 100) / 100
          : null;
    } else if (
      slot === "velocity.ip.10m" ||
      slot === "velocity.device.10m" ||
      slot === "velocity.email.1h"
    ) {
      const [short, long] = value as [number, number];
      out[slot] = short;
      const longSlot =
        slot === "velocity.ip.10m"
          ? "velocity.ip.1h"
          : slot === "velocity.device.10m"
            ? "velocity.device.1h"
            : "velocity.email.24h";
      out[longSlot] = long;
    } else if (slot === "new_device_for_email") {
      out.new_device_for_email = value === 1;
    } else if (slot) {
      out[slot] = value as number;
    }
  });
  return out;
}

/** After the decision: a blocked attempt counts against its IP, an allowed amount trains the
 * merchant's amount statistics (blocked ones mustn't: fraud would shift what's "normal"). */
export async function recordOutcome(
  redis: Redis,
  s: Signals,
  decision: "allow" | "review" | "block",
  now: number,
): Promise<void> {
  const r = withRiskCommands(redis);
  const p = `risk:${s.merchantId}`;
  const pipe = r.pipeline() as unknown as RiskRedis & { exec(): Promise<unknown> };
  if (decision === "block" && s.ip) {
    void pipe.riskHit(`${p}:fail:${h(s.ip)}`, now, s.attemptId, HOUR, HOUR, HOUR);
  }
  if (decision === "allow") {
    void pipe.riskStats(`${p}:amounts:${s.currency}`, Math.log(s.amount), "1");
  }
  await pipe.exec();
}
