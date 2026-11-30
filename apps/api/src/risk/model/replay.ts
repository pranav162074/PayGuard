/**
 * Replays attempts in time order through the engine's own feature code, turning them into
 * training rows: the features each attempt would have had, and whether it was fraud.
 *
 * The rules decide each attempt as they would have live, because the features depend on it:
 * a block counts against the IP (failures.ip.1h), and only allowed amounts train the
 * merchant's "normal" (amount_zscore).
 */
import { buildFeatures } from "../features.js";
import type { Decision } from "../models.js";
import { combine, evaluate, type Features } from "../rules.js";
import { MemoryVelocity } from "./memoryVelocity.js";
import type { Scenario, SimAttempt } from "./synthetic.js";

export type Row = {
  at: number;
  features: Features;
  fraud: boolean;
  scenario: Scenario | "labelled";
  /** What the built-in rules decided: the baseline the model has to beat */
  rules: Decision;
};

export function replay(attempts: SimAttempt[]): Row[] {
  const memory = new MemoryVelocity();
  const paid = new Map<string, number>();
  return attempts.map((a, i) => {
    const signals = {
      merchantId: a.merchantId,
      attemptId: `sim_${i}`,
      amount: a.amount,
      currency: a.currency,
      ip: a.ip,
      deviceId: a.deviceId,
      email: a.email,
    };
    const customer = a.email ? `${a.merchantId}:${a.email}` : null;
    const features = buildFeatures(
      a,
      memory.velocity(signals, a.at),
      customer ? (paid.get(customer) ?? 0) : 0,
    );
    const rules = combine(evaluate(features, []));
    memory.recordOutcome(signals, rules, a.at);
    if (rules !== "block" && a.completes && customer) {
      paid.set(customer, (paid.get(customer) ?? 0) + 1);
    }
    return { at: a.at, features, fraud: a.fraud, scenario: a.scenario, rules };
  });
}
