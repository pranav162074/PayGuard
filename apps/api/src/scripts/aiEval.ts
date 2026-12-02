/**
 * The AI analyst's evaluation set, against the configured model (AI_PROVIDER=gemini):
 *
 *     npm run eval:ai -w apps/api
 *
 * About 15 small calls: well under a cent. Exits non-zero below the thresholds, so it can
 * gate a model or prompt change. Never run by the tests (they use a fake model).
 */
import { createAi } from "../ai/client.js";
import { evaluateSearch, evaluateSummaries, THRESHOLDS } from "../ai/evals/score.js";
import { loadConfig } from "../config.js";

const config = loadConfig();
const ai = createAi(config);
if (!ai.enabled) {
  console.error(
    "The AI analyst is off: set AI_PROVIDER=gemini and GEMINI_API_KEY in apps/api/.env",
  );
  process.exit(2);
}
console.log(`Model: ${ai.model}\n`);

const search = await evaluateSearch(ai);
console.log(
  `Search: ${(search.accuracy * 100).toFixed(0)}% of questions became exactly the expected filters`,
);
for (const r of search.results.filter((x) => !x.ok)) {
  console.log(`  miss: "${r.query}" (${r.wrong.join(", ")}) -> ${JSON.stringify(r.filters)}`);
}

const summaries = await evaluateSummaries(ai);
console.log(
  `\nSummaries: ${(summaries.groundedRate * 100).toFixed(0)}% of points grounded in their facts`,
);
console.log(`Recommendations: ${(summaries.recommendationAccuracy * 100).toFixed(0)}% as expected`);
for (const r of summaries.results) {
  console.log(
    `  ${r.ok ? "ok  " : "miss"} ${r.name}: ${r.recommendation} (expected ${r.expected})`,
  );
  for (const d of r.dropped) console.log(`       dropped: "${d.text}" (${d.why})`);
}

const failed =
  search.accuracy < THRESHOLDS.search ||
  summaries.groundedRate < THRESHOLDS.grounded ||
  summaries.recommendationAccuracy < THRESHOLDS.recommendation;
console.log(`\n${failed ? "Below" : "Meets"} the thresholds (${JSON.stringify(THRESHOLDS)})`);
process.exit(failed ? 1 : 0);
