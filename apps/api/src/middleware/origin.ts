import type { RequestHandler } from "express";

import { ApiError } from "../errors.js";

/**
 * Cookie-authenticated endpoints (refresh, logout) check where a browser request came from.
 * The cookie is SameSite=Strict already; this is the second layer against cross-site request
 * forgery (OWASP's "verify the origin with standard headers").
 *
 * - An Origin header must be one of the dashboard's origins.
 * - A browser that sends no Origin still sends Sec-Fetch-Site (every current browser does), and
 *   a request another site started is refused.
 * - A request with neither (curl, a server) isn't from a browser page, so it can't carry a
 *   victim's cookie by accident.
 */
export function allowedOrigins(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, _res, next) => {
    const origin = req.get("origin");
    const crossSite = req.get("sec-fetch-site") === "cross-site";
    if (origin ? !allowed.has(origin) : crossSite) {
      throw new ApiError(403, "forbidden_origin", "Requests from this origin are not allowed");
    }
    next();
  };
}
