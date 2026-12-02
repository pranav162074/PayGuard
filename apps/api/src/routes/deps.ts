import type { Redis } from "ioredis";
import type { Connection } from "mongoose";

import type { AiClient } from "../ai/client.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { Models } from "../models/index.js";
import type { Gateways } from "../payments/checkout.js";
import type { RateLimiter } from "../ratelimit.js";
import type { WebhookDeps } from "../webhooks/delivery.js";
import type { Lookup } from "../webhooks/ssrf.js";

export type RouteDeps = {
  config: Config;
  logger: Logger;
  mongo: Connection;
  models: Models;
  rateLimiter: RateLimiter;
  /** The app's Redis (risk velocity counters) */
  redis: Redis;
  /** Razorpay clients per mode (null when that mode has no keys). */
  gateways: Gateways;
  /** Queueing deliveries to merchants' webhook endpoints. */
  webhooks: WebhookDeps;
  /** DNS, for checking webhook URLs; tests pass a fake. */
  lookup: Lookup;
  /** The language model behind the AI analyst (disabled unless configured); tests pass a fake */
  ai: AiClient;
};
