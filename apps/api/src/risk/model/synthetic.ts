/**
 * Simulated payment traffic with known fraud, for training and testing the risk model.
 *
 * Why simulated: public fraud datasets don't have these features. The best known one (card
 * transactions from European cardholders, 2013) is 28 PCA components of features nobody
 * outside the bank can compute, so a model trained on it can't be served on a checkout. What
 * matters is that training sees exactly the features serving computes, so this generates
 * the raw attempts (who, from where, when, how much) and replay.ts computes the features
 * with the engine's own code. Labelled real decisions (POST /v1/risk/decisions/:id/label)
 * join the training data as they accumulate: `npm run model -- train --with-decisions`.
 *
 * The traffic is built to be hard in the ways real traffic is, so the model has something to
 * learn that the rules can't express:
 *
 * - Legitimate customers who look risky: mobile carriers put thousands of people behind one
 *   IP (CGNAT), so IP velocity is noisy; people retry after a failed OTP; buy a big gift as
 *   their first purchase; change phones; shop at 2 a.m.
 * - Fraud that looks legitimate: account takeovers use a real customer's email; stolen cards
 *   buy one plausible item; a share of fraud (friendly fraud) is indistinguishable by
 *   design, so no model can catch everything.
 */
import { Random } from "./random.js";

export const GENERATOR_VERSION = "synthetic-1";

export const SCENARIOS = [
  "legit",
  "legit_retry",
  "legit_big_first",
  "legit_new_device",
  "card_testing",
  "account_takeover",
  "device_farm",
  "stolen_card",
  "friendly_fraud",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export type SimAttempt = {
  at: number;
  merchantId: string;
  amount: number;
  currency: "INR";
  email: string | null;
  ip: string | null;
  deviceId: string | null;
  /** Whether a payment goes through if not blocked (a failed OTP doesn't) */
  completes: boolean;
  fraud: boolean;
  scenario: Scenario;
};

export type SimOptions = {
  seed: number;
  days: number;
  merchants: number;
  customersPerMerchant: number;
  /** Simulation start (ms). Fixed by default, so the same seed gives the same data */
  start: number;
};

export const DEFAULT_SIM: SimOptions = {
  seed: 7,
  days: 45,
  merchants: 3,
  customersPerMerchant: 2500,
  start: Date.UTC(2026, 0, 1),
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const IST = 5.5 * HOUR;

const MAIL = [
  "gmail.com",
  "gmail.com",
  "gmail.com",
  "yahoo.co.in",
  "outlook.com",
  "rediffmail.com",
  "hotmail.com",
  "icloud.com",
];
const DISPOSABLE = [
  "mailinator.com",
  "yopmail.com",
  "guerrillamail.com",
  "10minutemail.com",
  "tempmail.com",
];
const NAMES = [
  "aarav",
  "vivaan",
  "aditya",
  "vihaan",
  "arjun",
  "sai",
  "reyansh",
  "ananya",
  "diya",
  "isha",
  "kavya",
  "priya",
  "rahul",
  "neha",
  "rohan",
  "sneha",
  "amit",
  "pooja",
  "karan",
  "meera",
];

// Hour-of-day weights for shoppers in India (index = IST hour): quiet at night, busy evenings
const HOUR_WEIGHTS = [
  2, 1, 1, 0.5, 0.5, 0.7, 1.5, 3, 4, 5, 6, 6, 6, 6, 6, 6, 6, 7, 8, 9, 10, 10, 8, 5,
];
const HOUR_TOTAL = HOUR_WEIGHTS.reduce((a, b) => a + b, 0);

type Customer = {
  email: string;
  devices: string[];
  homeIp: string;
  /** Purchases per day */
  rate: number;
  /** Their usual spend, relative to the merchant's typical amount */
  taste: number;
};

type Merchant = { id: string; medianRupees: number; spread: number };

function publicIp(r: Random, firstOctet: number): string {
  return `${firstOctet}.${r.int(1, 254)}.${r.int(0, 255)}.${r.int(1, 254)}`;
}

/** A time on the given day, at an hour drawn from the shopping curve (IST) */
function shoppingTime(r: Random, dayStart: number, nightOwl = false): number {
  let hour = 0;
  if (nightOwl) {
    hour = r.pick([0, 1, 2, 3, 4, 23]);
  } else {
    let x = r.next() * HOUR_TOTAL;
    while (hour < 23 && x > (HOUR_WEIGHTS[hour] ?? 0)) {
      x -= HOUR_WEIGHTS[hour] ?? 0;
      hour += 1;
    }
  }
  // dayStart is midnight IST expressed in UTC ms
  return dayStart + hour * HOUR + Math.floor(r.next() * HOUR);
}

function paise(rupees: number): number {
  return Math.max(100, Math.round(rupees) * 100);
}

export function generate(options: Partial<SimOptions> = {}): SimAttempt[] {
  const o = { ...DEFAULT_SIM, ...options };
  const r = new Random(o.seed);
  const attempts: SimAttempt[] = [];
  // Mobile carriers' shared addresses (CGNAT): many customers per IP
  const carrierIps = Array.from({ length: 150 }, () => publicIp(r, r.pick([49, 106, 157, 223])));
  const datacenterIps = Array.from({ length: 40 }, () => publicIp(r, r.pick([103, 45, 185])));
  const merchants: Merchant[] = Array.from({ length: o.merchants }, (_, i) => ({
    id: `m_sim_${i + 1}`,
    medianRupees: [800, 2500, 15000, 450, 6000][i % 5] ?? 1000,
    spread: [0.6, 0.7, 0.5, 0.8, 0.6][i % 5] ?? 0.6,
  }));

  for (const merchant of merchants) {
    const customers: Customer[] = Array.from({ length: o.customersPerMerchant }, () => {
      const name = `${r.pick(NAMES)}.${r.pick(NAMES)}${r.int(1, 9999)}`;
      const domain = r.chance(0.04)
        ? `${r.pick(["infosys", "tcs", "wipro", "zoho"])}.com`
        : r.pick(MAIL);
      return {
        email: `${name}@${domain}`,
        devices: [r.id(), ...(r.chance(0.3) ? [r.id()] : [])],
        homeIp: r.chance(0.6) ? r.pick(carrierIps) : publicIp(r, r.pick([59, 117, 122, 182])),
        // Most buy rarely; a few are regulars
        rate: r.chance(0.08) ? r.next() * 0.5 + 0.2 : r.next() * 0.05 + 0.005,
        taste: Math.exp(0.4 * r.normal()),
      };
    });
    const typical = (c: Customer) =>
      paise(r.logNormal(merchant.medianRupees * c.taste, merchant.spread));
    const base = (at: number, c: Customer, amount: number): SimAttempt => ({
      at,
      merchantId: merchant.id,
      amount,
      currency: "INR",
      email: r.chance(0.03) ? null : c.email,
      ip: c.homeIp,
      deviceId: r.chance(0.05) ? null : r.pick(c.devices),
      completes: true,
      fraud: false,
      scenario: "legit",
    });

    for (let day = 0; day < o.days; day += 1) {
      const dayStart = o.start + day * DAY - IST;

      // Legitimate customers
      for (const c of customers) {
        const purchases = r.poisson(c.rate);
        for (let k = 0; k < purchases; k += 1) {
          const at = shoppingTime(r, dayStart, r.chance(0.03));
          const attempt = base(at, c, typical(c));
          if (r.chance(0.08)) {
            // Failed OTP or a declined card, then success a few minutes later
            const tries = r.int(1, 3);
            for (let t = 0; t < tries; t += 1) {
              attempts.push({
                ...attempt,
                at: at + t * r.int(30, 180) * 1000,
                completes: false,
                scenario: "legit_retry",
              });
            }
            attempts.push({
              ...attempt,
              at: at + tries * r.int(60, 240) * 1000,
              scenario: "legit_retry",
            });
          } else if (r.chance(0.02)) {
            // A new phone or a friend's laptop
            const device = r.id();
            c.devices.push(device);
            attempts.push({ ...attempt, deviceId: device, scenario: "legit_new_device" });
          } else {
            attempts.push(attempt);
          }
        }
      }
      // New customers whose first purchase is a big one (a gift, an upgrade)
      for (let k = 0; k < r.poisson(4); k += 1) {
        const c = customers[r.int(0, customers.length - 1)];
        if (!c) continue;
        const fresh = {
          ...c,
          email: `${r.pick(NAMES)}.${r.id(5).toLowerCase()}@${r.pick(MAIL)}`,
          devices: [r.id()],
        };
        attempts.push({
          ...base(
            shoppingTime(r, dayStart),
            fresh,
            paise(r.logNormal(merchant.medianRupees * 6, 0.5)),
          ),
          scenario: "legit_big_first",
        });
      }

      // Card testing: a burst of small attempts from one place, many identities
      if (r.chance(0.25)) {
        const at = shoppingTime(r, dayStart, r.chance(0.5));
        const ip = r.pick(datacenterIps);
        const device = r.chance(0.6) ? r.id() : null;
        const n = r.int(8, 40);
        for (let k = 0; k < n; k += 1) {
          attempts.push({
            at: at + k * r.int(10, 90) * 1000,
            merchantId: merchant.id,
            amount: paise(r.int(1, 60)),
            currency: "INR",
            email: r.chance(0.2)
              ? null
              : `${r.id(8).toLowerCase()}@${r.chance(0.5) ? r.pick(DISPOSABLE) : r.pick(MAIL)}`,
            ip: r.chance(0.8) ? ip : r.pick(datacenterIps),
            deviceId: device ?? (r.chance(0.5) ? r.id() : null),
            completes: r.chance(0.3),
            fraud: true,
            scenario: "card_testing",
          });
        }
      }

      // Account takeover: a real customer's email, someone else's device and network
      for (let k = 0; k < r.poisson(1.2); k += 1) {
        const victim = customers[r.int(0, customers.length - 1)];
        if (!victim) continue;
        const at = shoppingTime(r, dayStart, r.chance(0.4));
        const device = r.id();
        const ip = r.chance(0.5) ? r.pick(datacenterIps) : publicIp(r, r.pick([41, 102, 197, 196]));
        const amount = paise(r.logNormal(merchant.medianRupees * victim.taste * 5, 0.5));
        const n = r.chance(0.3) ? r.int(2, 4) : 1;
        for (let t = 0; t < n; t += 1) {
          attempts.push({
            at: at + t * r.int(2, 15) * MINUTE,
            merchantId: merchant.id,
            amount,
            currency: "INR",
            email: victim.email,
            ip,
            deviceId: device,
            completes: true,
            fraud: true,
            scenario: "account_takeover",
          });
        }
      }

      // A device farm: one device paying as many different people
      if (r.chance(0.12)) {
        const device = r.id();
        const ip = r.chance(0.5) ? r.pick(datacenterIps) : r.pick(carrierIps);
        let at = shoppingTime(r, dayStart);
        for (let k = 0; k < r.int(3, 10); k += 1) {
          at += r.int(5, 90) * MINUTE;
          attempts.push({
            at,
            merchantId: merchant.id,
            amount: paise(r.logNormal(merchant.medianRupees * 2, 0.5)),
            currency: "INR",
            email: `${r.pick(NAMES)}${r.int(10, 999)}@${r.pick(MAIL)}`,
            ip,
            deviceId: device,
            completes: true,
            fraud: true,
            scenario: "device_farm",
          });
        }
      }

      // A stolen card: one new "customer", a pricey item, often at night
      for (let k = 0; k < r.poisson(2); k += 1) {
        const at = shoppingTime(r, dayStart, r.chance(0.35));
        const email = `${r.pick(NAMES)}${r.int(1, 99999)}@${r.chance(0.3) ? r.pick(DISPOSABLE) : r.pick(MAIL)}`;
        const ip = r.chance(0.4) ? r.pick(datacenterIps) : r.pick(carrierIps);
        const device = r.chance(0.85) ? r.id() : null;
        const amount = paise(r.logNormal(merchant.medianRupees * 4, 0.6));
        const n = r.chance(0.25) ? 2 : 1;
        for (let t = 0; t < n; t += 1) {
          attempts.push({
            at: at + t * r.int(1, 10) * MINUTE,
            merchantId: merchant.id,
            amount: t === 0 ? amount : Math.round(amount * 0.6),
            currency: "INR",
            email,
            ip,
            deviceId: device,
            completes: true,
            fraud: true,
            scenario: "stolen_card",
          });
        }
      }

      // Friendly fraud: a real customer, buying normally, who will dispute it. Invisible
      // at payment time, on purpose: the ceiling on what any model can catch
      for (let k = 0; k < r.poisson(0.5); k += 1) {
        const c = customers[r.int(0, customers.length - 1)];
        if (!c) continue;
        attempts.push({
          ...base(shoppingTime(r, dayStart), c, typical(c)),
          fraud: true,
          scenario: "friendly_fraud",
        });
      }
    }
  }
  return attempts.sort((a, b) => a.at - b.at);
}
