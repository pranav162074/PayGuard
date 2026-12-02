import { useState, type SyntheticEvent } from "react";

import { ApiError, type Api } from "./api";
import { ago, money } from "./format";
import type { Mode, SearchResult } from "./types";

const LABELS: Record<string, string> = {
  statuses: "Status",
  min_amount_rupees: "At least ₹",
  max_amount_rupees: "At most ₹",
  created_after: "From",
  created_before: "Before",
  email_domain: "Email domain",
  risk_decisions: "Risk decision",
  refunded: "Refunded",
  sort: "Sort",
  limit: "Show",
  unsupported: "Couldn't filter on",
};

function value(key: string, v: unknown): string {
  if (Array.isArray(v)) return v.map(String).join(" or ");
  if ((key === "created_after" || key === "created_before") && typeof v === "string") {
    return new Date(v).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  }
  if (typeof v === "boolean") return v ? "yes" : "no";
  return typeof v === "string" || typeof v === "number" ? String(v) : JSON.stringify(v);
}

/**
 * Search payments by asking. The answer shows the filters the question became, so a
 * misreading is plain to see; the search itself is built from those filters, never by the
 * model.
 */
export function Search({ api, mode }: { api: Api; mode: Mode }) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (query.trim().length < 3) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await api.search(mode, query.trim()));
    } catch (err) {
      setResult(null);
      setError(err instanceof ApiError ? err.message : "Search failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Search payments</h1>
      <form className="row search" onSubmit={(e) => void submit(e)}>
        <label className="sr-only" htmlFor="q">
          Question
        </label>
        <input
          id="q"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          placeholder="failed payments over ₹5,000 from gmail yesterday"
          maxLength={500}
        />
        <button type="submit" disabled={busy}>
          {busy ? "Searching..." : "Search"}
        </button>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {result && (
        <>
          <div className="filters" aria-label="Understood as">
            <span className="muted small">Understood as:</span>
            {Object.keys(result.filters).length === 0 && (
              <span className="badge">all payments</span>
            )}
            {Object.entries(result.filters).map(([k, v]) => (
              <span key={k} className={`badge${k === "unsupported" ? " warn" : ""}`}>
                {LABELS[k] ?? k}: {value(k, v)}
              </span>
            ))}
          </div>
          {result.data.length === 0 ? (
            <p className="muted panel">No payments match.</p>
          ) : (
            <table className="list">
              <thead>
                <tr>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Customer</th>
                  <th>Risk</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {result.data.map((p) => (
                  <tr key={p.id} data-testid="payment-row">
                    <td>{money(p.amount, p.currency)}</td>
                    <td>
                      <span className={`badge status-${p.status}`}>{p.status}</span>
                    </td>
                    <td>{p.customer.email ?? <span className="muted">-</span>}</td>
                    <td>{p.risk?.decision ?? "-"}</td>
                    <td className="muted">{ago(p.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
