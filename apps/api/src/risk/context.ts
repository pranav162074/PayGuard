import type { Request } from "express";

import type { RiskContext } from "./engine.js";

/** The checkout page sends a random id it keeps in the browser (localStorage). */
export const DEVICE_HEADER = "x-payguard-device";
const DEVICE_ID = /^[A-Za-z0-9_-]{8,100}$/;

export function riskContextOf(req: Request): RiskContext {
  const device = req.get(DEVICE_HEADER);
  return {
    // req.ip honours "trust proxy" (TRUST_PROXY_HOPS), so it's the client, not the proxy
    ip: req.ip ?? null,
    deviceId: device && DEVICE_ID.test(device) ? device : null,
    userAgent: req.get("user-agent")?.slice(0, 300) ?? null,
  };
}
