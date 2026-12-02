/**
 * Scoring the AI analyst on a fixed evaluation set (search.json, summaries.json):
 *
 * - search: does each question become exactly the expected filters? Dates compare as
 *   instants (to the minute), lists as sets; a filter nobody asked for is a miss
 * - summaries: is every point grounded (grounding.ts), and is the recommendation the one a
 *   reviewer would make on facts that point clearly one way?
 *
 * `npm run eval:ai` runs them against the configured model (a handful of calls, a fraction
 * of a cent); the tests run the same scorer against a fake, so it's always checked.
 */
import type { AiClient } from "../client.js";
import { promptFor, SYSTEM } from "../analysis.js";
import type { Fact } from "../facts.js";
import { checkGrounding } from "../grounding.js";
import { interpret, type Filters } from "../search.js";
import search from "./search.json" with { type: "json" };
import summaries from "./summaries.json" with { type: "json" };

type Expected = Record<string, unknown>;

export const THRESHOLDS = { search: 0.8, grounded: 0.9, recommendation: 0.66 };

function same(key: string, want: unknown, got: unknown): boolean {
  if (key === "unsupported")
    return want === true ? typeof got === "string" && got.length > 0 : got === undefined;
  if (key === "created_after" || key === "created_before") {
    if (typeof want !== "string" || typeof got !== "string") return false;
    return Math.abs(Date.parse(want) - Date.parse(got)) < 60_000;
  }
  if (Array.isArray(want)) {
    return (
      Array.isArray(got) &&
      (want as unknown[]).map(String).sort().join(",") ===
        (got as unknown[]).map(String).sort().join(",")
    );
  }
  return want === got;
}

export function scoreFilters(expected: Expected, got: Filters): { ok: boolean; wrong: string[] } {
  const wrong: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    if (!same(key, want, (got as Record<string, unknown>)[key])) wrong.push(key);
  }
  // Filters nobody asked for narrow (or widen) the search: a miss. An explanation of what
  // couldn't be done, or the default sort and size, isn't
  for (const key of Object.keys(got)) {
    if (!(key in expected) && !["unsupported", "sort", "limit"].includes(key))
      wrong.push(`+${key}`);
  }
  return { ok: wrong.length === 0, wrong };
}

export async function evaluateSearch(ai: AiClient) {
  const now = new Date(search.now);
  const results = [];
  for (const c of search.cases) {
    try {
      const { filters } = await interpret(ai, c.query, now);
      results.push({ query: c.query, ...scoreFilters(c.expected, filters), filters });
    } catch (err) {
      results.push({
        query: c.query,
        ok: false,
        wrong: [`error: ${(err as Error).message}`],
        filters: null,
      });
    }
  }
  const accuracy = results.filter((r) => r.ok).length / results.length;
  return { accuracy, results };
}

const summaryAnswer = async (ai: AiClient, facts: Fact[]) => {
  const { z } = await import("zod");
  return ai.json({
    purpose: "case_summary_eval",
    system: SYSTEM,
    prompt: promptFor(facts),
    responseSchema: { type: "object" },
    validate: z.object({
      headline: z.string(),
      points: z.array(z.object({ text: z.string(), facts: z.array(z.string()) })),
      recommendation: z.enum(["approve", "reject", "unsure"]),
      confidence: z.enum(["low", "medium", "high"]),
    }),
  });
};

export async function evaluateSummaries(ai: AiClient) {
  const results = [];
  let points = 0;
  let grounded = 0;
  for (const c of summaries.cases) {
    const facts = c.facts.map((text, i) => ({ id: `F${i + 1}`, text }));
    const { value } = await summaryAnswer(ai, facts);
    const checked = checkGrounding(value.points, facts);
    points += value.points.length;
    grounded += checked.kept.length;
    results.push({
      name: c.name,
      expected: c.expected,
      recommendation: value.recommendation,
      ok: value.recommendation === c.expected,
      dropped: checked.dropped,
    });
  }
  return {
    groundedRate: points === 0 ? 0 : grounded / points,
    recommendationAccuracy: results.filter((r) => r.ok).length / results.length,
    results,
  };
}

export { search as searchCases, summaries as summaryCases };
