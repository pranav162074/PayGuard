/**
 * Holding a summary to its facts. Each point must cite at least one fact that exists, and
 * every number it states (amounts, counts, percentages, scores) must appear in the facts it
 * cites. A point that fails is dropped, not shown: a reviewer acting on an invented "5
 * earlier chargebacks" is worse than a shorter summary.
 */
import type { Fact } from "./facts.js";

/** Numbers as written: 2,50,000 and 250000 are the same; ₹ and % don't matter */
export function numbersIn(text: string): string[] {
  return [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) =>
    m[0].replace(/,/g, "").replace(/\.0+$/, ""),
  );
}

export type Point = { text: string; facts: string[] };

export type Checked = { kept: Point[]; dropped: (Point & { why: string })[] };

export function checkGrounding(points: Point[], facts: Fact[]): Checked {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const kept: Point[] = [];
  const dropped: (Point & { why: string })[] = [];
  for (const point of points) {
    const cited = [...new Set(point.facts)].map((id) => byId.get(id));
    if (point.facts.length === 0) {
      dropped.push({ ...point, why: "cites no fact" });
      continue;
    }
    if (cited.some((f) => f === undefined)) {
      dropped.push({ ...point, why: "cites a fact that doesn't exist" });
      continue;
    }
    const available = new Set(cited.flatMap((f) => numbersIn(f?.text ?? "")));
    // Fact ids themselves (F3) aren't claims
    const claimed = numbersIn(point.text.replace(/\bF\d+\b/g, ""));
    const invented = claimed.filter((n) => !available.has(n));
    if (invented.length > 0) {
      dropped.push({ ...point, why: `states ${invented.join(", ")}, which its facts don't` });
      continue;
    }
    kept.push({ ...point, facts: [...new Set(point.facts)] });
  }
  return { kept, dropped };
}
