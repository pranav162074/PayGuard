/**
 * The Redis velocity counters (risk/velocity.ts), in memory: how training replays months of
 * simulated payments in seconds, without Redis.
 *
 * It must compute exactly what Redis computes, or the model learns from features it will
 * never be served. tests/riskModel.test.ts replays the same attempts through both and
 * requires identical features. Two details matter for that:
 *
 * - Windows are trimmed and counted with Redis's bounds: ZREMRANGEBYSCORE -inf..(now-keep)
 *   drops scores <= now-keep; ZCOUNT (now-window)..+inf counts scores >= now-window.
 * - Redis's Lua stores numbers as strings with 14 significant digits ("%.14g"), so the
 *   running mean and variance are rounded the same way after every update.
 */
import {
  DAY,
  HOUR,
  MIN_AMOUNT_SAMPLES,
  MINUTE,
  NO_VELOCITY,
  SEEN_TTL_SECONDS,
  type Signals,
  type Velocity,
} from "../velocity.js";

type Decision = "allow" | "review" | "block";

/** What Lua's tostring() does to a number */
const lua = (x: number): number => Number(x.toPrecision(14));

class Window {
  /** member -> score (time) */
  private readonly members = new Map<string, number>();

  trim(now: number, keep: number): void {
    for (const [member, score] of this.members) {
      if (score <= now - keep) this.members.delete(member);
    }
  }

  add(member: string, now: number): void {
    this.members.set(member, now);
  }

  count(now: number, window: number): number {
    let n = 0;
    for (const score of this.members.values()) if (score >= now - window) n += 1;
    return n;
  }

  get size(): number {
    return this.members.size;
  }

  keys(): IterableIterator<string> {
    return this.members.keys();
  }
}

export class MemoryVelocity {
  private readonly windows = new Map<string, Window>();
  private readonly seen = new Map<string, { values: Set<string>; touched: number }>();
  private readonly stats = new Map<string, { n: number; mean: number; m2: number }>();

  private window(key: string): Window {
    let w = this.windows.get(key);
    if (!w) {
      w = new Window();
      this.windows.set(key, w);
    }
    return w;
  }

  private hit(key: string, now: number, member: string, keep: number, w1: number, w2: number) {
    const w = this.window(key);
    w.trim(now, keep);
    w.add(member, now);
    return [w.count(now, w1), w.count(now, w2)] as const;
  }

  private distinct(key: string, now: number, value: string, keep: number): number {
    const w = this.window(key);
    w.trim(now, keep);
    w.add(value, now);
    return w.size;
  }

  private sum(key: string, now: number, member: string, amount: number, keep: number): number {
    const w = this.window(key);
    w.trim(now, keep);
    w.add(`${member}:${amount}`, now);
    let total = 0;
    for (const m of w.keys()) total += Number(m.slice(m.lastIndexOf(":") + 1));
    return total;
  }

  private countOnly(key: string, now: number, window: number): number {
    const w = this.window(key);
    w.trim(now, window);
    return w.count(now, window);
  }

  private firstSeen(key: string, value: string, now: number): boolean {
    let entry = this.seen.get(key);
    if (!entry || now - entry.touched > SEEN_TTL_SECONDS * 1000) {
      entry = { values: new Set(), touched: now };
      this.seen.set(key, entry);
    }
    entry.touched = now;
    if (entry.values.has(value)) return false;
    entry.values.add(value);
    return true;
  }

  private stat(key: string, x: number, update: boolean): { n: number; mean: number; m2: number } {
    const current = this.stats.get(key) ?? { n: 0, mean: 0, m2: 0 };
    if (update) {
      const n1 = current.n + 1;
      const delta = x - current.mean;
      const mean1 = current.mean + delta / n1;
      this.stats.set(key, { n: n1, mean: lua(mean1), m2: lua(current.m2 + delta * (x - mean1)) });
    }
    return current;
  }

  /** The same answer risk/velocity.ts velocity() gives for the same history */
  velocity(s: Signals, now: number): Velocity {
    const p = s.merchantId;
    const out: Velocity = { ...NO_VELOCITY };
    if (s.ip) {
      [out["velocity.ip.10m"], out["velocity.ip.1h"]] = this.hit(
        `${p}:ip:${s.ip}`,
        now,
        s.attemptId,
        HOUR,
        10 * MINUTE,
        HOUR,
      );
      out["failures.ip.1h"] = this.countOnly(`${p}:fail:${s.ip}`, now, HOUR);
    }
    if (s.deviceId) {
      [out["velocity.device.10m"], out["velocity.device.1h"]] = this.hit(
        `${p}:dev:${s.deviceId}`,
        now,
        s.attemptId,
        HOUR,
        10 * MINUTE,
        HOUR,
      );
      if (s.email) {
        out["distinct.emails_per_device.24h"] = this.distinct(
          `${p}:dev-emails:${s.deviceId}`,
          now,
          s.email,
          DAY,
        );
      }
    }
    if (s.email) {
      [out["velocity.email.1h"], out["velocity.email.24h"]] = this.hit(
        `${p}:email:${s.email}`,
        now,
        s.attemptId,
        DAY,
        HOUR,
        DAY,
      );
      out["amount_sum.email.24h"] = this.sum(
        `${p}:email-amt:${s.email}`,
        now,
        s.attemptId,
        s.amount,
        DAY,
      );
      if (s.deviceId) {
        out["distinct.devices_per_email.24h"] = this.distinct(
          `${p}:email-devs:${s.email}`,
          now,
          s.deviceId,
          DAY,
        );
        out.new_device_for_email = this.firstSeen(`${p}:email-seen:${s.email}`, s.deviceId, now);
      }
      if (s.ip) {
        out["distinct.ips_per_email.24h"] = this.distinct(
          `${p}:email-ips:${s.email}`,
          now,
          s.ip,
          DAY,
        );
      }
    }
    const { n, mean, m2 } = this.stat(`${p}:amounts:${s.currency}`, Math.log(s.amount), false);
    const variance = n > 1 ? m2 / (n - 1) : 0;
    out.amount_zscore =
      n >= MIN_AMOUNT_SAMPLES && variance > 0
        ? Math.round(((Math.log(s.amount) - mean) / Math.sqrt(variance)) * 100) / 100
        : null;
    return out;
  }

  /** The same bookkeeping as risk/velocity.ts recordOutcome() */
  recordOutcome(s: Signals, decision: Decision, now: number): void {
    if (decision === "block" && s.ip) {
      this.hit(`${s.merchantId}:fail:${s.ip}`, now, s.attemptId, HOUR, HOUR, HOUR);
    }
    if (decision === "allow") {
      this.stat(`${s.merchantId}:amounts:${s.currency}`, Math.log(s.amount), true);
    }
  }
}
