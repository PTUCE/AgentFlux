/**
 * Verlauf einer Karte oder Person: was passiert ist, nach Tagen gruppiert, neueste zuerst.
 * Die Zeilen (Text, Betreff, Bewegung) baut der Server; hier ist nur die Darstellung.
 */
import { useState } from "react";
import { Icon, type IconName } from "../../components/Icon";
import { stageColor, type Stage } from "../Board";
import { stageKeyOf, stageTitle } from "./status";

export interface HistoryEntry {
  id: string;
  at: string;
  /** Nur der Tag ist bekannt (z. B. Rechnungsdatum aus Bexio). */
  dateOnly: boolean;
  type: "anfrage" | "mail_ein" | "mail_aus" | "termin" | "angebot" | "zusage" | "rechnung" | "zahlung" | "auto" | "person" | "notiz" | "karte";
  tone: "neutral" | "ok" | "warn" | "muted";
  title: string;
  quote: string | null;
  note: string | null;
  move: { fromId: number | null; fromName: string | null; toId: number; toName: string; created: boolean } | null;
  source: string;
  byUser: boolean;
  dealId: string | null;
}

const ICON: Record<HistoryEntry["type"], IconName> = {
  anfrage: "form",
  mail_ein: "mail",
  mail_aus: "send",
  termin: "calendar",
  angebot: "note",
  zusage: "check",
  rechnung: "euro",
  zahlung: "euro",
  auto: "refresh",
  person: "user",
  notiz: "note",
  karte: "board",
};

/** Zuerst so viele Zeilen; der Rest auf Knopfdruck. */
const FIRST = 30;

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

function dayLabel(d: Date, now: Date) {
  const diff = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (diff === 0) return "Heute";
  if (diff === 1) return "Gestern";
  return d.toLocaleDateString("de-CH", { weekday: "short", day: "numeric", month: "long", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

const timeOf = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

function MoveBadge({ move, stages }: { move: NonNullable<HistoryEntry["move"]>; stages: Stage[] }) {
  const stage = stages.find((s) => s.id === move.toId);
  const name = stage ? stageTitle(stage, stageKeyOf(stage)) : move.toName;
  const color = stage ? stageColor(stage) : "#776f6a";
  const title = move.created ? `Karte angelegt in «${move.toName}»` : `Karte verschoben${move.fromName ? ` von «${move.fromName}»` : ""} nach «${move.toName}»`;
  return (
    <span className="chip hist-move" style={{ background: `${color}1a`, color }} title={title}>
      <Icon name="chevron" size={11} />
      <span className="hist-move-name">{name}</span>
    </span>
  );
}

export function History({
  entries,
  older,
  stages,
  dealLabel,
}: {
  entries: HistoryEntry[];
  /** So viele ältere Einträge hat der Server weggelassen. */
  older: number;
  stages: Stage[];
  /** Kundenkartei mit mehreren Karten: zu welcher Karte die Zeile gehört. */
  dealLabel?: (dealId: string | null) => string | null;
}) {
  const [all, setAll] = useState(false);
  if (entries.length === 0) return <p className="muted">Noch nichts passiert.</p>;
  const now = new Date();
  const shown = all ? entries : entries.slice(0, FIRST);
  const days: { key: number; label: string; items: HistoryEntry[] }[] = [];
  for (const e of shown) {
    const d = new Date(e.at);
    const key = startOfDay(d);
    const last = days[days.length - 1];
    if (last && last.key === key) last.items.push(e);
    else days.push({ key, label: dayLabel(d, now), items: [e] });
  }
  return (
    <div className="hist">
      {days.map((day) => (
        <section key={day.key} className="hist-day" aria-label={day.label}>
          <h4 className="hist-date">{day.label}</h4>
          <ul className="hist-items">
            {day.items.map((e) => {
              const card = dealLabel?.(e.dealId);
              const meta = [e.dateOnly ? null : timeOf(new Date(e.at)), e.source, e.note, card].filter(Boolean);
              return (
                <li key={e.id} className={`hist-item ${e.tone}${e.byUser ? " by-user" : ""}`}>
                  <span className="hist-icon">
                    <Icon name={ICON[e.type] ?? "activity"} size={14} />
                  </span>
                  <div className="hist-main">
                    <div className="hist-line">
                      <span className="hist-title">
                        {e.title}
                        {e.quote && <>: <span className="hist-quote">«{e.quote}»</span></>}
                      </span>
                      {e.move && <MoveBadge move={e.move} stages={stages} />}
                    </div>
                    <div className="hist-meta">{meta.join(" · ")}</div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {!all && entries.length > FIRST && (
        <button type="button" className="btn btn-sm hist-more" onClick={() => setAll(true)}>
          Ältere anzeigen ({entries.length - FIRST})
        </button>
      )}
      {(all || entries.length <= FIRST) && older > 0 && <p className="hist-older">Älter: weitere Einträge sind hier nicht aufgeführt.</p>}
    </div>
  );
}
