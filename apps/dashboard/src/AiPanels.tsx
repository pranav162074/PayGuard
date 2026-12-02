import { useEffect, useState } from "react";

import { ApiError, type Api } from "./api";
import { ago, money } from "./format";
import type { Analysis, Mode, SimilarCase } from "./types";

const RECOMMENDATION: Record<Analysis["recommendation"], string> = {
  approve: "Leans legitimate",
  reject: "Leans fraud",
  unsure: "Could go either way",
};

/**
 * The AI summary: generated on request (it costs a model call), every point showing the
 * facts it rests on. Advisory: nothing here decides anything.
 */
export function AnalysisPanel({ api, mode, id }: { api: Api; mode: Mode; id: string }) {
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(force = false) {
    setBusy(true);
    setError(null);
    try {
      setAnalysis(await api.analysis(mode, id, force));
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "ai_unavailable"
          ? `AI summary unavailable: ${err.message}`
          : "Couldn't summarise this case",
      );
    } finally {
      setBusy(false);
    }
  }

  const factText = (factId: string) => analysis?.facts.find((f) => f.id === factId)?.text ?? factId;

  return (
    <section className="panel" aria-label="AI summary">
      <div className="row">
        <h2>AI summary</h2>
        <button
          type="button"
          className="link push-right"
          disabled={busy}
          onClick={() => void run(Boolean(analysis))}
        >
          {busy ? "Summarising..." : analysis ? "Regenerate" : "Summarise this case"}
        </button>
      </div>
      {error && (
        <p role="alert" className="error small">
          {error}
        </p>
      )}
      {!analysis && !error && (
        <p className="muted small">
          A summary of the evidence, each point tied to the facts behind it. Customer details are
          masked before anything is sent to the model.
        </p>
      )}
      {analysis && (
        <>
          <p>
            <strong>{analysis.headline}</strong>
          </p>
          <ul className="points">
            {analysis.points.map((p, i) => (
              <li key={i}>
                {p.text}{" "}
                {p.facts.map((f) => (
                  <abbr key={f} className="fact" title={factText(f)}>
                    {f}
                  </abbr>
                ))}
              </li>
            ))}
          </ul>
          <p className="small">
            <span className={`badge suggest-${analysis.recommendation}`}>
              {RECOMMENDATION[analysis.recommendation]}
            </span>{" "}
            <span className="muted">
              {analysis.confidence} confidence · a suggestion; the decision is yours
              {analysis.points_removed > 0 &&
                ` · ${analysis.points_removed} point${analysis.points_removed === 1 ? "" : "s"} removed: not backed by the facts`}
            </span>
          </p>
          <details>
            <summary className="small">The {analysis.facts.length} facts it was given</summary>
            <ol className="facts-list small">
              {analysis.facts.map((f) => (
                <li key={f.id}>
                  <strong>{f.id}</strong> {f.text}
                </li>
              ))}
            </ol>
          </details>
          <p className="muted small">
            {analysis.model} · {ago(analysis.generated_at)} · ${analysis.usage.cost_usd.toFixed(4)}
          </p>
        </>
      )}
    </section>
  );
}

/** The nearest past payments with a known outcome: no model call, so it loads right away */
export function SimilarPanel({ api, mode, id }: { api: Api; mode: Mode; id: string }) {
  const [cases, setCases] = useState<SimilarCase[] | null>(null);

  useEffect(() => {
    let live = true;
    api
      .similar(mode, id)
      .then((r) => {
        if (live) setCases(r.data);
      })
      .catch(() => {
        if (live) setCases([]);
      });
    return () => {
      live = false;
    };
  }, [api, mode, id]);

  if (cases === null) return null;
  const fraud = cases.filter((c) => c.label === "fraud").length;
  return (
    <section className="panel" aria-label="Similar past cases">
      <h2>Similar past cases</h2>
      {cases.length === 0 ? (
        <p className="muted small">
          No similar payments with a known outcome yet. Verdicts here build this up.
        </p>
      ) : (
        <>
          <p className="small">
            {fraud} of the {cases.length} most similar turned out to be fraud.
          </p>
          <ul className="history">
            {cases.map((c) => (
              <li key={c.decision}>
                {money(c.amount)}{" "}
                <span className={`badge outcome-${c.label === "fraud" ? "rejected" : "approved"}`}>
                  {c.label}
                </span>{" "}
                <span className="muted small">
                  engine said {c.engine_decision} · {ago(c.created_at)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
