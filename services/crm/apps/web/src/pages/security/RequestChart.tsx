/** Säulendiagramm: Anfragen pro Stunde oder Tag, abgelehnte Anfragen unten abgesetzt. Reines SVG, keine Bibliothek. */
import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { fmtNum, Table, useWidth } from "./common";
import type { SecurityStats } from "./types";

type Point = SecurityStats["series"][number];

const HEIGHT = 216; // Zeichenfläche plus Achsenband
const TOP = 10;
const RIGHT = 6;
const BOTTOM = 24;
const SEG_GAP = 2;

const fmtHour = new Intl.DateTimeFormat("de-CH", { hour: "2-digit", minute: "2-digit" });
const fmtDay = new Intl.DateTimeFormat("de-CH", { day: "2-digit", month: "2-digit" });
const fmtLongHour = new Intl.DateTimeFormat("de-CH", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const fmtLongDay = new Intl.DateTimeFormat("de-CH", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });

function safeDate(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function niceStep(raw: number) {
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
}

function scale(max: number) {
  if (max <= 0) return { top: 1, ticks: [0] };
  const step = Math.max(1, niceStep(max / 4));
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push(Math.round(v));
  return { top, ticks };
}

const tickText = (v: number) => (v >= 1_000_000 ? `${(v / 1_000_000).toLocaleString("de-CH", { maximumFractionDigits: 1 })} Mio.` : fmtNum(v));

/** Säule mit gerundetem oberem Ende, unten gerade auf der Grundlinie. */
function column(x: number, yTop: number, w: number, h: number, round: boolean) {
  if (h <= 0) return "";
  const r = round ? Math.min(4, w / 2, h) : 0;
  const b = yTop + h;
  if (r <= 0) return `M${x},${b}V${yTop}H${x + w}V${b}Z`;
  return `M${x},${b}V${yTop + r}A${r},${r} 0 0 1 ${x + r},${yTop}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${yTop + r}V${b}Z`;
}

export function RequestChart({ series, bucket, table }: { series: Point[]; bucket: "hour" | "day"; table: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const readoutId = useId();
  const n = series.length;
  const unit = bucket === "hour" ? "Stunde" : "Tag";
  const longLabel = (p: Point) => {
    const d = safeDate(p.at);
    return d ? (bucket === "hour" ? fmtLongHour : fmtLongDay).format(d) : p.at;
  };

  const max = Math.max(0, ...series.map((p) => Math.max(p.requests, p.rejected)));
  const { top, ticks } = scale(max);
  const left = 14 + Math.max(...ticks.map((t) => tickText(t).length)) * 6.4;
  const plotW = Math.max(0, width - left - RIGHT);
  const plotH = HEIGHT - TOP - BOTTOM;
  const baseline = TOP + plotH;
  const slot = n ? plotW / n : 0;
  const gap = slot >= 6 ? 2 : slot >= 3 ? 1 : 0;
  const barW = Math.max(1, Math.min(24, slot - gap));
  const y = (v: number) => baseline - (v / top) * plotH;

  const peak = series.reduce((best, p, i) => (p.requests > (series[best]?.requests ?? -1) ? i : best), 0);
  const shown = active ?? (max > 0 ? peak : null);
  const shownPoint = shown !== null ? series[shown] : undefined;

  const xTicks = useMemo(() => {
    const out: { i: number; text: string }[] = [];
    if (!slot) return out;
    const midnightOnly = bucket === "hour" && n > 48;
    let lastX = -Infinity;
    series.forEach((p, i) => {
      const d = safeDate(p.at);
      if (!d || (midnightOnly && d.getHours() !== 0)) return;
      const cx = left + (i + 0.5) * slot;
      if (cx - lastX < 72) return;
      lastX = cx;
      out.push({ i, text: (bucket === "day" || midnightOnly ? fmtDay : fmtHour).format(d) });
    });
    return out;
  }, [series, slot, bucket, n, left]);

  if (table) {
    return (
      <Table label={`Anfragen pro ${unit}`} tall head={<tr><th>Zeit</th><th className="num">Anfragen</th><th className="num">Abgelehnt</th><th className="num">Adressen</th></tr>} empty={n === 0}>
        {[...series].reverse().map((p) => (
          <tr key={p.at}>
            <td className="nowrap">{longLabel(p)}</td>
            <td className="num">{fmtNum(p.requests)}</td>
            <td className="num">{fmtNum(p.rejected)}</td>
            <td className="num">{fmtNum(p.uniqueIps)}</td>
          </tr>
        ))}
      </Table>
    );
  }

  const onPointer = (e: PointerEvent<SVGSVGElement>) => {
    if (!slot) return;
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - box.left - left) / slot);
    setActive(i >= 0 && i < n ? i : null);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!n) return;
    const key = e.key;
    const step = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    if (!step && key !== "Home" && key !== "End") return;
    e.preventDefault();
    setActive((cur) => {
      const next = key === "Home" ? 0 : key === "End" ? n - 1 : (cur ?? peak) + step;
      return Math.min(n - 1, Math.max(0, next));
    });
  };

  return (
    <div className="sec-chart">
      <div className="sec-chart-top">
        <div className="sec-legend" aria-hidden="true">
          <span><i className="sec-swatch ok" />Angenommen</span>
          <span><i className="sec-swatch rej" />Abgelehnt</span>
        </div>
        <div className="sec-readout" id={readoutId} aria-live="polite">
          {shownPoint && (
            <>
              <span className="muted">{active === null ? "Spitze · " : ""}{longLabel(shownPoint)}</span>
              <span><strong>{fmtNum(shownPoint.requests)}</strong> Anfragen</span>
              <span><strong>{fmtNum(shownPoint.rejected)}</strong> abgelehnt</span>
              <span><strong>{fmtNum(shownPoint.uniqueIps)}</strong> Adressen</span>
            </>
          )}
        </div>
      </div>
      <div
        ref={ref}
        className="sec-plot"
        tabIndex={0}
        role="group"
        aria-label={`Anfragen pro ${unit}. Mit den Pfeiltasten durchgehen.`}
        aria-describedby={readoutId}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        {width > 0 && (
          <svg width={width} height={HEIGHT} onPointerMove={onPointer} onPointerLeave={() => setActive(null)}>
            {ticks.map((t) => (
              <g key={t}>
                <line className={t === 0 ? "sec-axis" : "sec-gridline"} x1={left} x2={width - RIGHT} y1={y(t)} y2={y(t)} />
                <text className="sec-tick" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end">{tickText(t)}</text>
              </g>
            ))}
            {active !== null && <rect className="sec-band" x={left + active * slot} y={TOP} width={slot} height={plotH} rx={3} />}
            {series.map((p, i) => {
              const total = Math.max(p.requests, p.rejected);
              const rej = Math.min(p.rejected, total);
              const ok = total - rej;
              const hTotal = (total / top) * plotH;
              const hRej = rej > 0 ? Math.min(hTotal, Math.max(1.5, (rej / top) * plotH)) : 0;
              let hOk = ok > 0 ? Math.max(1.5, hTotal - hRej) : 0;
              const segGap = rej > 0 && hOk > SEG_GAP + 1.5 ? SEG_GAP : 0;
              hOk -= segGap;
              const x = left + i * slot + (slot - barW) / 2;
              return (
                <g key={p.at}>
                  <title>{`${longLabel(p)}: ${fmtNum(p.requests)} Anfragen, ${fmtNum(p.rejected)} abgelehnt, ${fmtNum(p.uniqueIps)} Adressen`}</title>
                  {rej > 0 && <path className="sec-bar-rej" d={column(x, baseline - hRej, barW, hRej, ok === 0)} />}
                  {ok > 0 && <path className="sec-bar-ok" d={column(x, baseline - hRej - segGap - hOk, barW, hOk, true)} />}
                  <rect x={left + i * slot} y={TOP} width={slot} height={plotH} fill="transparent" />
                </g>
              );
            })}
            {xTicks.map((t) => (
              <text key={t.i} className="sec-tick" x={Math.min(width - RIGHT - 18, Math.max(left + 18, left + (t.i + 0.5) * slot))} y={HEIGHT - 6} textAnchor="middle">
                {t.text}
              </text>
            ))}
            {max === 0 && (
              <text className="sec-tick" x={left + plotW / 2} y={TOP + plotH / 2} textAnchor="middle">Keine Anfragen in diesem Zeitraum.</text>
            )}
          </svg>
        )}
      </div>
    </div>
  );
}
