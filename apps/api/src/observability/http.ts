import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Request, RequestHandler } from "express";

import { httpDuration, observeWithTrace, statusLabel } from "./metrics.js";
import { tracer } from "./tracing.js";

/** The route's template (/v1/payment_intents/:id), never the URL: one series per route, not per payment */
function routeOf(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return "unmatched";
  return `${req.baseUrl}${path}` || "/";
}

/**
 * A server span per request (continuing the caller's trace if it sent a W3C traceparent), and
 * its duration into the latency histogram, with the trace id as an exemplar. The span is
 * named and labelled with the route once routing has found it.
 */
export const observeRequests: RequestHandler = (req, res, next) => {
  const parent = propagation.extract(context.active(), req.headers);
  const span = tracer().startSpan(
    req.method,
    {
      kind: SpanKind.SERVER,
      attributes: { "http.request.method": req.method, "url.path": req.path },
    },
    parent,
  );
  const started = process.hrtime.bigint();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const route = routeOf(req);
    const status = res.statusCode;
    span.updateName(`${req.method} ${route}`);
    span.setAttributes({ "http.route": route, "http.response.status_code": status });
    if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    context.with(trace.setSpan(context.active(), span), () => {
      observeWithTrace(httpDuration, seconds, {
        method: req.method,
        route,
        status: statusLabel(status),
      });
    });
    span.end();
  };
  res.once("finish", finish);
  // A client that hangs up mid-response still ends the span
  res.once("close", finish);
  context.with(trace.setSpan(parent, span), next);
};
