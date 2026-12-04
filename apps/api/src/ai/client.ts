/**
 * The language model behind the AI analyst, behind one small interface: "answer this, as
 * JSON matching this schema". Gemini over its REST API in production; a scripted fake in
 * tests (tests/helpers.ts), so no test ever calls a paid API.
 *
 * Whatever comes back is parsed and validated with zod before anything uses it: a model's
 * JSON is input from outside, like a request body.
 */
import type { z } from "zod";
import { aiCost, aiRequests } from "../observability/metrics.js";
import { SpanKind, withSpan } from "../observability/tracing.js";

import type { Config } from "../config.js";
import { ApiError } from "../errors.js";

export type Usage = { inputTokens: number; outputTokens: number; costUsd: number };

export type JsonRequest<T> = {
  /** What the model is and isn't to do. Never contains user data */
  system: string;
  /** The task, with the (masked) data */
  prompt: string;
  /** For the model: the response shape (OpenAPI-style schema, as Gemini takes it) */
  responseSchema: Record<string, unknown>;
  /** For us: what a valid answer is */
  validate: z.ZodType<T>;
  /** A short name for logs and cost tracking */
  purpose: string;
};

export type JsonResponse<T> = { value: T; usage: Usage; model: string };

export interface AiClient {
  readonly enabled: boolean;
  readonly model: string;
  json<T>(request: JsonRequest<T>): Promise<JsonResponse<T>>;
}

export class AiUnavailable extends ApiError {
  constructor(message: string) {
    super(503, "ai_unavailable", message);
  }
}

export class DisabledAi implements AiClient {
  readonly enabled = false;
  readonly model = "none";

  json<T>(): Promise<JsonResponse<T>> {
    return Promise.reject(new AiUnavailable("The AI analyst is turned off (AI_PROVIDER=none)"));
  }
}

type GeminiResponse = {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { message?: string };
};

export class GeminiClient implements AiClient {
  readonly enabled = true;
  readonly model: string;

  constructor(
    private readonly config: Config["ai"] & { apiKey: string },
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.model = config.model;
  }

  json<T>(request: JsonRequest<T>): Promise<JsonResponse<T>> {
    return withSpan(
      "ai.generate",
      { "gen_ai.system": "gemini", "gen_ai.request.model": this.model },
      async (span) => {
        try {
          const result = await this.call(request);
          span.setAttributes({
            "gen_ai.usage.input_tokens": result.usage.inputTokens,
            "gen_ai.usage.output_tokens": result.usage.outputTokens,
          });
          aiRequests.inc({ outcome: "ok" });
          aiCost.inc(result.usage.costUsd);
          return result;
        } catch (err) {
          aiRequests.inc({ outcome: "unavailable" });
          throw err;
        }
      },
      { kind: SpanKind.CLIENT },
    );
  }

  private async call<T>(request: JsonRequest<T>): Promise<JsonResponse<T>> {
    const url = `${this.config.apiUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    let res: Response;
    try {
      res = await this.fetcher(url, {
        method: "POST",
        // The key goes in a header, never in the URL (URLs end up in logs)
        headers: { "Content-Type": "application/json", "x-goog-api-key": this.config.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: request.system }] },
          contents: [{ role: "user", parts: [{ text: request.prompt }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
            responseSchema: request.responseSchema,
          },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (err) {
      throw new AiUnavailable(
        err instanceof Error && err.name === "TimeoutError"
          ? "The model took too long to answer"
          : "Couldn't reach the model",
      );
    }
    const body = (await res.json().catch(() => ({}))) as GeminiResponse;
    if (!res.ok) {
      // Never pass the provider's message through: it can echo the request
      throw new AiUnavailable(
        res.status === 429
          ? "The model is rate limited; try again shortly"
          : `The model returned HTTP ${res.status}`,
      );
    }
    const text = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AiUnavailable("The model's answer wasn't JSON");
    }
    const checked = request.validate.safeParse(parsed);
    if (!checked.success)
      throw new AiUnavailable("The model's answer didn't match the expected shape");
    const inputTokens = body.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = body.usageMetadata?.candidatesTokenCount ?? 0;
    return {
      value: checked.data,
      model: this.model,
      usage: {
        inputTokens,
        outputTokens,
        costUsd:
          (inputTokens * this.config.inputUsdPerMTok +
            outputTokens * this.config.outputUsdPerMTok) /
          1_000_000,
      },
    };
  }
}

export function createAi(config: Config, fetcher?: typeof fetch): AiClient {
  if (config.ai.provider === "gemini" && config.ai.apiKey) {
    return new GeminiClient({ ...config.ai, apiKey: config.ai.apiKey }, fetcher);
  }
  return new DisabledAi();
}
