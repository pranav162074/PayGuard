/**
 * Gauges read from the database and the queue when Prometheus scrapes, per app: how much
 * work is waiting. A backlog is the first sign of trouble that rates and latencies miss.
 */
import { Gauge, Registry } from "prom-client";

import type { Models } from "../models/index.js";
import type { DeliveryQueue } from "../webhooks/queue.js";
import { registry as processRegistry, type OpenMetrics } from "./metrics.js";

export function appMetrics(models: Models, queue: DeliveryQueue): Registry<OpenMetrics> {
  const registry = new Registry<OpenMetrics>();
  registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);

  new Gauge({
    name: "payguard_webhook_queue_jobs",
    help: "Webhook delivery jobs in BullMQ, by state (delayed: waiting for a retry)",
    labelNames: ["state"] as const,
    registers: [registry],
    async collect() {
      const counts = await queue.counts();
      for (const state of ["waiting", "active", "delayed", "failed"] as const) {
        this.set({ state }, counts[state] ?? 0);
      }
    },
  });

  // The outbox: events written with their payment change, not yet fanned out to endpoints
  new Gauge({
    name: "payguard_outbox_pending_events",
    help: "Payment events not yet turned into webhook deliveries",
    registers: [registry],
    async collect() {
      this.set(await models.PaymentEvent.countDocuments({ deliveredAt: null }));
    },
  });
  new Gauge({
    name: "payguard_outbox_oldest_pending_seconds",
    help: "Age of the oldest payment event not yet fanned out (0 when none)",
    registers: [registry],
    async collect() {
      const oldest = await models.PaymentEvent.findOne({ deliveredAt: null })
        .sort({ createdAt: 1 })
        .select({ createdAt: 1 })
        .lean<{ createdAt: Date }>();
      this.set(oldest ? (Date.now() - oldest.createdAt.getTime()) / 1000 : 0);
    },
  });

  new Gauge({
    name: "payguard_risk_reviews_open",
    help: "Payments waiting for an analyst in the review queue",
    registers: [registry],
    async collect() {
      this.set(await models.RiskReview.countDocuments({ status: "open" }));
    },
  });

  new Gauge({
    name: "payguard_reconciliation_open_mismatches",
    help: "Differences between our records and Razorpay's that nobody has resolved",
    registers: [registry],
    async collect() {
      this.set(await models.ReconMismatch.countDocuments({ status: "open" }));
    },
  });

  return registry;
}

/** Everything, in one scrape: the process's counters and histograms and this app's gauges */
export async function scrape(
  appRegistry: Registry<OpenMetrics>,
): Promise<{ body: string; type: string }> {
  // Two OpenMetrics documents as one: the first one's closing "# EOF" goes (prom-client's
  // Registry.merge only takes plain-text registries)
  const [processPart, appPart] = await Promise.all([
    processRegistry.metrics(),
    appRegistry.metrics(),
  ]);
  return {
    body: processPart.replace(/# EOF\n?$/, "") + appPart,
    type: processRegistry.contentType,
  };
}
