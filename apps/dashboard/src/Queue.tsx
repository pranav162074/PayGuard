import { useCallback, useEffect, useState } from "react";

import { ApiError, type Api } from "./api";
import { ago, money } from "./format";
import type { Mode, ReviewList } from "./types";

/** How often the queue refreshes itself: others claim and resolve cases meanwhile */
export const POLL_MS = 10_000;

export function Queue({ api, mode, go }: { api: Api; mode: Mode; go: (to: string) => void }) {
  const [tab, setTab] = useState<"open" | "resolved">("open");
  const [list, setList] = useState<ReviewList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [empty, setEmpty] = useState(false);

  const load = useCallback(async () => {
    try {
      setList(await api.reviews(mode, tab));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load the queue");
    }
  }, [api, mode, tab]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [load]);

  async function startNext() {
    setStarting(true);
    setEmpty(false);
    try {
      const next = await api.next(mode);
      if (next) go(`#/reviews/${next.id}`);
      else {
        setEmpty(true);
        await load();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start a case");
    } finally {
      setStarting(false);
    }
  }

  return (
    <>
      <div className="title-row">
        <h1>Review queue</h1>
        {list && <span className="badge">{list.open} open</span>}
        <button
          type="button"
          className="push-right"
          onClick={() => void startNext()}
          disabled={starting}
        >
          {starting ? "Finding one..." : "Start next case"}
        </button>
      </div>
      <p className="muted">
        Payments the risk engine wasn&apos;t sure about. Each case is worked by one person at a
        time; your verdict trains the model.
      </p>
      {empty && <p className="notice">Nothing left to review. Nice.</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <nav className="tabs" aria-label="Cases">
        <button
          type="button"
          aria-pressed={tab === "open"}
          onClick={() => {
            setTab("open");
          }}
        >
          Open
        </button>
        <button
          type="button"
          aria-pressed={tab === "resolved"}
          onClick={() => {
            setTab("resolved");
          }}
        >
          Resolved
        </button>
      </nav>
      {list && list.data.length === 0 && <p className="muted panel">No {tab} cases.</p>}
      {list && list.data.length > 0 && (
        <table className="list">
          <thead>
            <tr>
              <th>Priority</th>
              <th>Amount</th>
              <th>Customer</th>
              <th>Flagged by</th>
              <th>{tab === "open" ? "Who's on it" : "Verdict"}</th>
              <th>Opened</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((r) => (
              <tr key={r.id} data-testid="case-row">
                <td>
                  <meter
                    min={0}
                    max={1}
                    value={r.priority}
                    aria-label={`Priority ${Math.round(r.priority * 100)}%`}
                  />
                </td>
                <td>
                  <a href={`#/reviews/${r.id}`}>{money(r.amount, r.currency)}</a>
                </td>
                <td>{r.email ?? <span className="muted">no email</span>}</td>
                <td className="small">{r.flagged_by.join(", ")}</td>
                <td>
                  {tab === "open" ? (
                    r.claim ? (
                      <span className={r.claim.mine ? "badge mine" : "badge"}>
                        {r.claim.mine ? "You" : r.claim.name}
                      </span>
                    ) : (
                      <span className="muted">Nobody</span>
                    )
                  ) : (
                    r.resolution && (
                      <span className={`badge outcome-${r.resolution.outcome}`}>
                        {r.resolution.outcome} by {r.resolution.by}
                      </span>
                    )
                  )}
                </td>
                <td className="muted">{ago(r.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
