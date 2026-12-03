import { useEffect, useState } from "react";

import { ApiError, type Api } from "./api";
import { BarChart, Legend, LineChart, TableView, type Series } from "./Charts";
import { ago, money } from "./format";
import type { Breakdown, Daily, Mode } from "./types";

const RANGES = [7, 30, 90] as const;

/** 90%, 4.5%, 5% (a decimal only under 10%, and only when it says something) */
export const percent = (v: number | null) =>
  v === null ? "-" : `${Number((v * 100).toFixed(v > 0 && v < 0.1 ? 1 : 0)).toString()}%`;

/** Rupees without paise, compact for axes: ₹12k, ₹3.4L */
function rupeesShort(paise: number): string {
  const r = paise / 100;
  if (r >= 100_000) return `₹${(r / 100_000).toFixed(r >= 1_000_000 ? 0 : 1)}L`;
  if (r >= 1000) return `₹${(r / 1000).toFixed(r >= 10_000 ? 0 : 1)}k`;
  return `₹${Math.round(r)}`;
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {note ? <div className="muted small">{note}</div> : null}
    </div>
  );
}

/**
 * Volume, success and fraud over the last 7, 30 or 90 days. Reads the daily totals the API
 * keeps current from its change stream; "updated" says how fresh they are.
 */
export function Analytics({ api, mode }: { api: Api; mode: Mode }) {
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [daily, setDaily] = useState<Daily | null>(null);
  const [breakdown, setBreakdown] = useState<Breakdown | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    Promise.all([api.daily(mode, days), api.breakdown(mode, days)])
      .then(([d, b]) => {
        if (!live) return;
        setDaily(d);
        setBreakdown(b);
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof ApiError ? err.message : "Couldn't load analytics");
      });
    return () => {
      live = false;
    };
  }, [api, mode, days]);

  const dates = daily?.days.map((d) => d.date) ?? [];
  const risk: Series[] = daily
    ? [
        { name: "Blocked", values: daily.days.map((d) => d.block_rate) },
        { name: "Sent to review", values: daily.days.map((d) => d.review_rate) },
        { name: "Confirmed fraud", values: daily.days.map((d) => d.fraud_rate) },
      ]
    : [];
  const t = daily?.totals;

  return (
    <>
      <div className="title-row">
        <h1>Analytics</h1>
        <div className="tabs" role="group" aria-label="Range">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={days === r}
              onClick={() => {
                setDays(r);
              }}
            >
              {r} days
            </button>
          ))}
        </div>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {!daily || !t ? (
        error ? null : (
          <p className="muted">Loading...</p>
        )
      ) : (
        <>
          <p className="muted small">
            Days in {daily.timezone}.{" "}
            {daily.computed_at ? `Updated ${ago(daily.computed_at)}.` : "Nothing recorded yet."}
          </p>
          <div className="tiles">
            <Tile
              label="Volume"
              value={money(t.payments.volume)}
              note={`${t.payments.succeeded} payments`}
            />
            <Tile
              label="Success rate"
              value={percent(t.success_rate)}
              note={`${t.payments.failed} failed`}
            />
            <Tile
              label="Blocked"
              value={percent(t.block_rate)}
              note={`${t.risk.block} of ${t.risk.decisions} checks`}
            />
            <Tile
              label="Confirmed fraud"
              value={percent(t.fraud_rate)}
              note={`${t.risk.fraud} labelled`}
            />
            <Tile
              label="Refunded"
              value={money(t.refunds.amount)}
              note={percent(t.refund_rate) + " of volume"}
            />
          </div>

          <section className="panel">
            <h2>Volume per day</h2>
            <BarChart
              label="Volume of successful payments per day"
              days={dates}
              values={daily.days.map((d) => d.payments.volume)}
              format={rupeesShort}
            />
            <TableView
              days={dates}
              columns={[
                { name: "Volume", values: daily.days.map((d) => money(d.payments.volume)) },
                { name: "Payments", values: daily.days.map((d) => String(d.payments.succeeded)) },
              ]}
            />
          </section>

          <section className="panel">
            <h2>Success rate</h2>
            <p className="muted small">
              Successful out of finished attempts. Payments abandoned before paying aren&apos;t
              counted.
            </p>
            <LineChart
              label="Success rate per day"
              days={dates}
              series={[{ name: "Success rate", values: daily.days.map((d) => d.success_rate) }]}
              format={percent}
              max={1}
            />
            <TableView
              days={dates}
              columns={[
                { name: "Success rate", values: daily.days.map((d) => percent(d.success_rate)) },
                { name: "Failed", values: daily.days.map((d) => String(d.payments.failed)) },
              ]}
            />
          </section>

          <section className="panel">
            <h2>Fraud checks</h2>
            <p className="muted small">Share of each day&apos;s risk decisions.</p>
            <Legend series={risk} />
            <LineChart label="Risk decisions per day" days={dates} series={risk} format={percent} />
            <TableView
              days={dates}
              columns={risk.map((s) => ({ name: s.name, values: s.values.map(percent) }))}
            />
          </section>

          {breakdown ? (
            <div className="columns">
              <section className="panel">
                <h2>By payment method</h2>
                {breakdown.methods.length === 0 ? (
                  <p className="muted">No finished payments.</p>
                ) : (
                  <table className="list">
                    <thead>
                      <tr>
                        <th>Method</th>
                        <th>Volume</th>
                        <th>Success rate</th>
                      </tr>
                    </thead>
                    <tbody>
                      {breakdown.methods.map((m) => (
                        <tr key={m.method}>
                          <td>{m.method}</td>
                          <td>{money(m.volume)}</td>
                          <td>{percent(m.success_rate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <h3>Why payments failed</h3>
                {breakdown.failure_reasons.length === 0 ? (
                  <p className="muted">No failures.</p>
                ) : (
                  <ul className="reasons">
                    {breakdown.failure_reasons.map((f) => (
                      <li key={f.reason}>
                        {f.reason.replaceAll("_", " ")} <span className="muted">× {f.count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="panel">
                <h2>Rules that stopped payments</h2>
                {breakdown.risk_rules.length === 0 ? (
                  <p className="muted">None.</p>
                ) : (
                  <table className="list">
                    <thead>
                      <tr>
                        <th>Rule</th>
                        <th>Blocked</th>
                        <th>Reviewed</th>
                        <th>Confirmed fraud</th>
                      </tr>
                    </thead>
                    <tbody>
                      {breakdown.risk_rules.map((r) => (
                        <tr key={r.rule}>
                          <td>{r.name}</td>
                          <td>{r.block}</td>
                          <td>{r.review}</td>
                          <td>{r.confirmed_fraud}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}
