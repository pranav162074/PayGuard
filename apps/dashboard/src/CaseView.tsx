import { useCallback, useEffect, useState } from "react";

import { AnalysisPanel, SimilarPanel } from "./AiPanels";
import { ApiError, type Api } from "./api";
import { ago, featureValue, label, money, timeLeft } from "./format";
import type { Mode, ReviewDetail, Session } from "./types";

/** While the case is open on screen, the claim is renewed this often (the lease is 10 min) */
export const RENEW_MS = 3 * 60_000;

const ACTION_TEXT: Record<string, string> = {
  none: "Nothing else to do.",
  canceled: "The payment was canceled before it could complete.",
  refunded: "The payment was refunded.",
  failed: "Stopping the payment failed",
};

// The signals worth seeing first; the rest are one click away
const KEY_FEATURES = [
  "amount",
  "amount_zscore",
  "customer.successful_payments",
  "new_device_for_email",
  "velocity.ip.1h",
  "velocity.device.1h",
  "velocity.email.24h",
  "distinct.emails_per_device.24h",
  "distinct.devices_per_email.24h",
  "disposable_email",
  "hour_ist",
];

export function CaseView({
  api,
  mode,
  id,
  session,
  go,
}: {
  api: Api;
  mode: Mode;
  id: string;
  session: Session;
  go: (to: string) => void;
}) {
  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [refund, setRefund] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const canMoveMoney = session.role === "owner" || session.role === "developer";

  const load = useCallback(async () => {
    try {
      setReview(await api.review(mode, id));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load this case");
    }
  }, [api, mode, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const mine = review?.status === "open" && review.claim?.mine === true;
  const expired = mine && review.claim ? new Date(review.claim.expires_at).getTime() <= now : false;

  // The countdown, and keeping the claim alive while the analyst is looking at it
  useEffect(() => {
    if (!mine) return;
    const tick = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    const renew = setInterval(() => {
      api
        .claim(mode, id)
        .then((r) => {
          setReview((current) => (current ? { ...current, claim: r.claim } : current));
        })
        .catch(() => undefined);
    }, RENEW_MS);
    return () => {
      clearInterval(tick);
      clearInterval(renew);
    };
  }, [api, mode, id, mine]);

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await run();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong");
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function next() {
    setBusy(true);
    try {
      const n = await api.next(mode);
      go(n ? `#/reviews/${n.id}` : "#/");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't start the next case");
    } finally {
      setBusy(false);
    }
  }

  if (!review) {
    return error ? (
      <p role="alert" className="error">
        {error}
      </p>
    ) : (
      <p className="muted">Loading...</p>
    );
  }

  const d = review.risk_decision;
  const paid = review.payment?.status === "succeeded";
  const decide = (outcome: "approved" | "rejected") =>
    act(() =>
      api.resolve(mode, review.id, {
        outcome,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(outcome === "rejected" && refund ? { refund: true } : {}),
      }),
    );

  return (
    <>
      <p className="small">
        <a href="#/">Review queue</a> /
      </p>
      <div className="title-row">
        <h1>{money(review.amount, review.currency)}</h1>
        <span className="muted">{review.email ?? "no email"}</span>
        {review.payment && (
          <span className={`badge status-${review.payment.status}`}>{review.payment.status}</span>
        )}
        <span className="badge">priority {Math.round(review.priority * 100)}</span>
      </div>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <section className="panel decide" aria-label="Decision">
        {review.status === "resolved" && review.resolution ? (
          <>
            <h2>
              {review.resolution.outcome === "approved" ? "Approved" : "Rejected"} by{" "}
              {review.resolution.by}
            </h2>
            {review.resolution.note && <p>&ldquo;{review.resolution.note}&rdquo;</p>}
            <p className={review.resolution.action === "failed" ? "error" : "muted"}>
              {ACTION_TEXT[review.resolution.action]}
              {review.resolution.error && `: ${review.resolution.error}`}
            </p>
            <div className="row">
              <button type="button" onClick={() => void next()} disabled={busy}>
                Next case
              </button>
              <a href="#/">Back to the queue</a>
            </div>
          </>
        ) : mine && !expired ? (
          <>
            <div className="row">
              <h2>Your case</h2>
              <span className="muted small" data-testid="lease">
                {review.claim && timeLeft(review.claim.expires_at, now)}
              </span>
              <button
                type="button"
                className="link push-right"
                disabled={busy}
                onClick={() =>
                  void act(() => api.release(mode, review.id)).then(() => {
                    go("#/");
                  })
                }
              >
                Hand back
              </button>
            </div>
            <label className="stack">
              Note <span className="muted small">(optional; saved with the verdict)</span>
              <textarea
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                }}
                rows={2}
                maxLength={1000}
              />
            </label>
            {paid && canMoveMoney && (
              <label className="small">
                <input
                  type="checkbox"
                  checked={refund}
                  onChange={(e) => {
                    setRefund(e.target.checked);
                  }}
                />{" "}
                If rejected, refund the payment too
              </label>
            )}
            {paid && !canMoveMoney && (
              <p className="muted small">
                This payment has completed. Rejecting marks it as fraud; refunding needs an owner.
              </p>
            )}
            {!paid && (
              <p className="muted small">
                Not paid yet: rejecting cancels it, so it can&apos;t complete.
              </p>
            )}
            <div className="row">
              <button type="button" disabled={busy} onClick={() => void decide("approved")}>
                Approve: legitimate
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => void decide("rejected")}
              >
                Reject: fraud
              </button>
            </div>
          </>
        ) : (
          <div className="row">
            <p>
              {expired
                ? "Your claim ran out. Claim it again to decide."
                : review.claim
                  ? `${review.claim.name} is working on this case (${timeLeft(review.claim.expires_at, now)}).`
                  : "Nobody is working on this case."}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.claim(mode, review.id))}
            >
              Claim this case
            </button>
          </div>
        )}
      </section>

      <div className="columns">
        <AnalysisPanel api={api} mode={mode} id={review.id} />
        <SimilarPanel api={api} mode={mode} id={review.id} />
      </div>

      <div className="columns">
        <section className="panel" aria-label="Why it was flagged">
          <h2>Why it was flagged</h2>
          {d ? (
            <ul className="reasons">
              {d.reasons.map((r, i) => (
                <li key={i}>
                  <span className={`badge action-${r.action}`}>{r.action}</span>{" "}
                  <strong>{r.name}</strong> <span className="muted small">({r.source})</span>
                  {r.source !== "model" && Object.keys(r.values).length > 0 && (
                    <div className="muted small">
                      {Object.entries(r.values)
                        .map(([k, v]) => `${label(k)}: ${featureValue(k, v)}`)
                        .join(" · ")}
                    </div>
                  )}
                </li>
              ))}
              {d.degraded && (
                <li className="muted">Decided without velocity data (Redis was unavailable).</li>
              )}
            </ul>
          ) : (
            <p className="muted">The decision is gone.</p>
          )}
          {d?.model && (
            <div className="model" aria-label="Model score">
              <h3>
                Model score <span className="score">{Math.round(d.model.score * 100)}%</span>{" "}
                <span className="muted small">{d.model.version}</span>
              </h3>
              {d.model.top.length > 0 && (
                <ul className="contributions">
                  {d.model.top.map((c) => (
                    <li key={c.feature}>
                      <span>{label(c.feature)}</span>
                      <span
                        className="bar"
                        style={{ width: `${Math.min(100, c.logOdds * 25)}%` }}
                      />
                      <span className="muted small">+{c.logOdds.toFixed(2)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <section className="panel" aria-label="Customer">
          <h2>Customer</h2>
          {review.customer.payments.length === 0 ? (
            <p className="muted">No other payments with this email.</p>
          ) : (
            <ul className="history">
              {review.customer.payments.map((p) => (
                <li key={p.id}>
                  {money(p.amount, p.currency)}{" "}
                  <span className={`badge status-${p.status}`}>{p.status}</span>
                  {p.risk && p.risk !== "allow" && (
                    <span className={`badge action-${p.risk}`}>{p.risk}</span>
                  )}{" "}
                  <span className="muted small">{ago(p.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
          {review.customer.past_reviews.length > 0 && (
            <>
              <h3>Earlier reviews</h3>
              <ul className="history">
                {review.customer.past_reviews.map((r) => (
                  <li key={r.id}>
                    {money(r.amount)}{" "}
                    <span className={`badge outcome-${r.outcome}`}>{r.outcome}</span>
                    {r.at && <span className="muted small"> {ago(r.at)}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {d?.context && (
            <p className="muted small">
              IP {d.context.ip ?? "-"} · device {d.context.device_id ?? "none"}
            </p>
          )}
        </section>
      </div>

      {d && (
        <section className="panel" aria-label="Signals">
          <h2>Signals</h2>
          <table className="features">
            <tbody>
              {KEY_FEATURES.filter((f) => f in d.features).map((f) => (
                <tr key={f}>
                  <th>{label(f)}</th>
                  <td>{featureValue(f, d.features[f])}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details>
            <summary>All {Object.keys(d.features).length} features</summary>
            <table className="features">
              <tbody>
                {Object.entries(d.features).map(([f, v]) => (
                  <tr key={f}>
                    <th>{f}</th>
                    <td>{featureValue(f, v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </section>
      )}

      <section className="panel" aria-label="Case history">
        <h2>Case history</h2>
        <ol className="history">
          {review.history.map((h, i) => (
            <li key={i}>
              {h.type.replaceAll("_", " ")}
              {h.by && ` by ${h.by}`}
              {h.note && `: ${h.note}`} <span className="muted small">{ago(h.at)}</span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
