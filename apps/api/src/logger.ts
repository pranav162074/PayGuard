import { pino, type DestinationStream, type Logger } from "pino";

import { currentRequestId } from "./context.js";
import { activeIds } from "./observability/tracing.js";

export type { Logger };

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "payguard-api" },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      // Every log line written while handling a request carries its ID, and every line
      // written inside a span carries the trace (Grafana links a log line to its trace)
      mixin: () => {
        const requestId = currentRequestId();
        const ids = activeIds();
        return {
          ...(requestId ? { requestId } : {}),
          ...(ids ? { trace_id: ids.traceId, span_id: ids.spanId } : {}),
        };
      },
      // Secrets must never reach the logs
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
        censor: "[redacted]",
      },
    },
    destination,
  );
}
