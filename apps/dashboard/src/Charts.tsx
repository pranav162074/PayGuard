/**
 * Small SVG charts, no library: a bar chart for amounts per day and a line chart for rates.
 * One y-axis each, recessive grid, thin marks. Every day has a hover target with a tooltip
 * (the browser's native one, from <title>), and every chart has a table view, so nothing
 * depends on reading a colour.
 */
import type { ReactNode } from "react";

/** Categorical slots, in fixed order (blue, orange, aqua): checked for colour-blind separation */
export const SERIES = ["#257de0", "#f47230", "#00b894"] as const;

const W = 640;
const H = 200;
const PAD = { top: 12, right: 104, bottom: 24, left: 56 };
const plotW = W - PAD.left - PAD.right;
const plotH = H - PAD.top - PAD.bottom;

/** A round number at or above `max`, and the gridlines under it */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const step = [1, 2, 2.5, 5, 10].find((s) => s * pow >= max) ?? 10;
  return step * pow;
}

const shortDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

function Frame({
  label,
  days,
  max,
  format,
  children,
}: {
  label: string;
  days: string[];
  max: number;
  format: (v: number) => string;
  children: ReactNode;
}) {
  const ticks = [0, 0.5, 1].map((f) => f * max);
  // Some date labels: first, last, and a few between
  const every = Math.max(1, Math.ceil(days.length / 6));
  const x = (i: number) => PAD.left + (plotW * (i + 0.5)) / Math.max(days.length, 1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={label}>
      {ticks.map((v) => {
        const y = PAD.top + plotH - (v / max) * plotH;
        return (
          <g key={v} className="grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y} y2={y} />
            <text x={PAD.left - 8} y={y + 4} textAnchor="end">
              {format(v)}
            </text>
          </g>
        );
      })}
      {days.map((d, i) =>
        i % every === 0 || i === days.length - 1 ? (
          <text key={d} className="axis" x={x(i)} y={H - 6} textAnchor="middle">
            {shortDate(d)}
          </text>
        ) : null,
      )}
      {children}
    </svg>
  );
}

export function BarChart({
  label,
  days,
  values,
  format,
}: {
  label: string;
  days: string[];
  values: number[];
  format: (v: number) => string;
}) {
  const max = niceMax(Math.max(0, ...values));
  const slot = plotW / Math.max(days.length, 1);
  // Thin bars with a gap between, never wider than 24px
  const width = Math.max(2, Math.min(24, slot - 2));
  return (
    <Frame label={label} days={days} max={max} format={format}>
      {values.map((v, i) => {
        const h = (v / max) * plotH;
        const x = PAD.left + slot * i + (slot - width) / 2;
        const y = PAD.top + plotH - h;
        const r = Math.min(4, width / 2, h);
        const day = days[i] ?? "";
        return (
          <g key={day} className="hover">
            <title>{`${shortDate(day)}: ${format(v)}`}</title>
            {/* The hover target: the whole day's column, not only the bar */}
            <rect
              x={PAD.left + slot * i}
              y={PAD.top}
              width={slot}
              height={plotH}
              fill="transparent"
            />
            {h > 0 ? (
              <path
                fill={SERIES[0]}
                d={`M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + h}Z`}
              />
            ) : null}
          </g>
        );
      })}
    </Frame>
  );
}

export type Series = { name: string; values: (number | null)[] };

export function LineChart({
  label,
  days,
  series,
  format,
  max: fixedMax,
}: {
  label: string;
  days: string[];
  series: Series[];
  format: (v: number) => string;
  max?: number;
}) {
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = fixedMax ?? niceMax(Math.max(0, ...all));
  const x = (i: number) => PAD.left + (plotW * (i + 0.5)) / Math.max(days.length, 1);
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const slot = plotW / Math.max(days.length, 1);
  return (
    <Frame label={label} days={days} max={max} format={format}>
      {series.map((s, si) => {
        // A gap where a day has no value (nothing to take a rate of), not a dip to zero
        const parts: string[] = [];
        let pen = "M";
        s.values.forEach((v, i) => {
          if (v === null) {
            pen = "M";
            return;
          }
          parts.push(`${pen}${x(i).toFixed(1)},${y(v).toFixed(1)}`);
          pen = "L";
        });
        const lastIndex = s.values.findLastIndex((v) => v !== null);
        const last = lastIndex >= 0 ? s.values[lastIndex] : null;
        return (
          <g key={s.name}>
            <path d={parts.join("")} fill="none" stroke={SERIES[si]} strokeWidth={2} />
            {s.values.map((v, i) =>
              v === null ? null : (
                <circle
                  key={days[i]}
                  cx={x(i)}
                  cy={y(v)}
                  r={days.length > 45 ? 0 : 3}
                  fill={SERIES[si]}
                  stroke="#fff"
                  strokeWidth={2}
                />
              ),
            )}
            {/* Direct label at the line's end, in text colour; the legend carries the swatch */}
            {series.length > 1 && last !== null && last !== undefined ? (
              <text className="end-label" x={x(lastIndex) + 8} y={y(last) + 4}>
                {s.name}
              </text>
            ) : null}
          </g>
        );
      })}
      {days.map((d, i) => (
        <g key={d} className="hover">
          <title>
            {`${shortDate(d)}: ${series
              .map((s) => `${s.name} ${s.values[i] === null ? "-" : format(s.values[i] ?? 0)}`)
              .join(", ")}`}
          </title>
          <rect
            x={PAD.left + slot * i}
            y={PAD.top}
            width={slot}
            height={plotH}
            fill="transparent"
          />
        </g>
      ))}
    </Frame>
  );
}

export function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <ul className="legend">
      {series.map((s, i) => (
        <li key={s.name}>
          <span className="swatch" style={{ background: SERIES[i] }} aria-hidden="true" />
          {s.name}
        </li>
      ))}
    </ul>
  );
}

/** The chart's numbers as a table, folded away */
export function TableView({
  days,
  columns,
}: {
  days: string[];
  columns: { name: string; values: string[] }[];
}) {
  return (
    <details className="table-view">
      <summary>Show as table</summary>
      <table className="list">
        <thead>
          <tr>
            <th>Day</th>
            {columns.map((c) => (
              <th key={c.name}>{c.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d, i) => (
            <tr key={d}>
              <td>{shortDate(d)}</td>
              {columns.map((c) => (
                <td key={c.name}>{c.values[i]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
