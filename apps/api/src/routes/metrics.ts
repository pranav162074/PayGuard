import { timingSafeEqual } from "node:crypto";

import { Router } from "express";
import type { Registry } from "prom-client";

import type { Config } from "../config.js";
import { scrape } from "../observability/appMetrics.js";
import type { OpenMetrics } from "../observability/metrics.js";

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Prometheus's endpoint. With METRICS_TOKEN set it needs `Authorization: Bearer <token>`;
 * without one it's open in development and test, and absent (404) in production: metrics
 * name routes, queue sizes and spend, which aren't for the public.
 */
export function metricsRouter(config: Config, appRegistry: Registry<OpenMetrics>): Router {
  const router = Router();
  const { metricsEnabled, metricsToken } = config.observability;
  router.get("/metrics", async (req, res, next) => {
    if (!metricsEnabled) {
      next();
      return;
    }
    if (metricsToken) {
      const header = req.get("authorization") ?? "";
      const given = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!sameToken(given, metricsToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="metrics"');
        res
          .status(401)
          .json({ error: { code: "unauthorized", message: "Metrics need their token" } });
        return;
      }
    }
    const { body, type } = await scrape(appRegistry);
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "no-store");
    res.send(body);
  });
  return router;
}
