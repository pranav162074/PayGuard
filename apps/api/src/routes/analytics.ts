/**
 * Volume, success and fraud numbers over time. Charts read the daily totals (one small
 * document per day, kept current by the change stream); ?source=live computes the same
 * numbers from the payments themselves, for checking or before the totals exist.
 */
import { Router } from "express";
import { z } from "zod";

import { addDays, dayOf, isDay, type Day } from "../analytics/days.js";
import {
  breakdown,
  computeDays,
  ratesOf,
  sumDays,
  type DayNumbers,
} from "../analytics/pipelines.js";
import { readDays } from "../analytics/rollup.js";
import { ApiError } from "../errors.js";
import { authenticate, principalOf, requirePermission } from "../middleware/auth.js";
import { parse } from "../validation.js";
import type { RouteDeps } from "./deps.js";
import { modeOf } from "./payments.js";

// Stored totals are cheap to read; live aggregation scans payments, so its range is shorter
const MAX_DAYS = { rollup: 366, live: 92 } as const;

const day = z.string().refine(isDay, "Expected a date, YYYY-MM-DD");

const rangeQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  // Instead of `from`: this many days, ending with `to` (by default today)
  days: z.coerce.number().int().min(1).max(MAX_DAYS.rollup).optional(),
  source: z.enum(["rollup", "live"]).default("rollup"),
});

/** The range asked for; by default the last 30 days, today included */
function rangeOf(
  query: { from?: string; to?: string; days?: number },
  timezone: string,
  max: number,
): { from: Day; to: Day } {
  const to = query.to ?? dayOf(new Date(), timezone);
  const from = query.from ?? addDays(to, -((query.days ?? 30) - 1));
  if (from > to) throw new ApiError(400, "invalid_request", "`from` is after `to`");
  if (addDays(from, max - 1) < to) {
    throw new ApiError(400, "invalid_request", `At most ${max} days at a time`);
  }
  return { from, to };
}

function dayJson(date: Day, n: DayNumbers) {
  return { date, ...n, ...ratesOf(n) };
}

export function analyticsRouter(deps: RouteDeps): Router {
  const { models, config } = deps;
  const { timezone } = config.analytics;
  const router = Router();
  router.use("/v1/analytics", authenticate(deps), requirePermission("analytics:read"));

  router.get("/v1/analytics/daily", async (req, res) => {
    const query = parse(rangeQuery, req.query);
    const { from, to } = rangeOf(query, timezone, MAX_DAYS[query.source]);
    const scope = { merchantId: principalOf(req).merchantId, mode: modeOf(req) };
    const { days, computedAt } =
      query.source === "live"
        ? { days: await computeDays(models, scope, from, to, timezone), computedAt: new Date() }
        : await readDays(models, scope, from, to);
    res.json({
      object: "analytics_daily",
      mode: scope.mode,
      timezone,
      from,
      to,
      source: query.source,
      // How fresh the stored totals are: the newest recompute among these days
      computed_at: computedAt,
      days: [...days].map(([date, n]) => dayJson(date, n)),
      totals: (() => {
        const total = sumDays(days.values());
        return { ...total, ...ratesOf(total) };
      })(),
    });
  });

  router.get("/v1/analytics/breakdown", async (req, res) => {
    const query = parse(rangeQuery.omit({ source: true }), req.query);
    const { from, to } = rangeOf(query, timezone, MAX_DAYS.live);
    const scope = { merchantId: principalOf(req).merchantId, mode: modeOf(req) };
    res.json({
      object: "analytics_breakdown",
      mode: scope.mode,
      timezone,
      from,
      to,
      ...(await breakdown(models, scope, from, to, timezone)),
    });
  });

  return router;
}
