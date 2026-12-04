/**
 * OpenTelemetry tracing. One trace follows a payment from the API request through the
 * webhook outbox, the BullMQ queue and the worker that delivers it:
 *
 *   POST /v1/payment_intents/:id/test_actions        (the request; its context is saved on
 *     └─ payment event written in the transaction      the event, in the outbox)
 *          ··· later, another loop ···
 *          └─ webhook.dispatch                        (continues the saved context)
 *               └─ publish webhook-deliveries          (BullMQ carries it inside the job)
 *                    └─ process webhook-deliveries     (the worker)
 *                         └─ webhook.deliver           (the POST to the merchant)
 *
 * Spans are always made (log lines carry their trace id); they're exported only when
 * OTEL_EXPORTER_OTLP_ENDPOINT is set. Tests install an in-memory exporter.
 */
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export const TRACER_NAME = "payguard";

export const tracer = () => trace.getTracer(TRACER_NAME);

export type TracingOptions = {
  serviceName: string;
  sampleRatio: number;
  otlpEndpoint: string | null;
  /** Instead of OTLP: tests pass an in-memory exporter, exported span by span */
  exporter?: SpanExporter;
};

let installed: {
  provider: TracerProvider;
  contextManager: AsyncLocalStorageContextManager;
} | null = null;

/** Installs the global tracer provider, context manager and W3C propagator. Idempotent. */
export function startTracing(options: TracingOptions): { shutdown: () => Promise<void> } {
  if (installed) return { shutdown: () => Promise.resolve() };
  const processors = [];
  if (options.exporter) processors.push(new SimpleSpanProcessor({ exporter: options.exporter }));
  else if (options.otlpEndpoint) {
    processors.push(
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: `${options.otlpEndpoint.replace(/\/$/, "")}/v1/traces`,
        }),
      }),
    );
  }
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      [ATTR_SERVICE_VERSION]: process.env.npm_package_version ?? "dev",
    }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(options.sampleRatio) }),
    spanProcessors: processors,
  });
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  installed = { provider, contextManager };
  return {
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}

/**
 * Runs `fn` in a new span, child of the current one. Records an exception and marks the
 * span failed if `fn` throws; ends it either way.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  options: { kind?: SpanKind; parent?: Context } = {},
): Promise<T> {
  const parent = options.parent ?? context.active();
  return tracer().startActiveSpan(
    name,
    { kind: options.kind ?? SpanKind.INTERNAL, attributes },
    parent,
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

/** The current trace context as a W3C traceparent header value, to store with work for later */
export function currentTraceparent(): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

/** A context to continue a trace saved earlier (null: a new trace) */
export function contextFrom(traceparent: string | null | undefined): Context {
  if (!traceparent) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, { traceparent });
}

/** The ids of the span this code runs in, for log lines and exemplars */
export function activeIds(): { traceId: string; spanId: string } | null {
  const span = trace.getActiveSpan();
  const ctx = span?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return null;
  return { traceId: ctx.traceId, spanId: ctx.spanId };
}

export { SpanKind };
