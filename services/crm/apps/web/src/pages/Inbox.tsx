/** Eingangskorb: was der Abgleich nicht sicher zuordnen konnte, und Funde der Selbstkontrolle (4.12). */
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { call, errorText } from "../lib/api";
import { Icon, type IconName } from "../components/Icon";
import { boardKey, type BoardData } from "./Board";

/** Vorschlag über den Namen: nur zum Anklicken, nie automatisch zugeordnet. */
export interface InboxSuggestion {
  dealId: string;
  name: string;
  stage: string;
  reason: string;
}

export interface InboxItem {
  id: string;
  source: "email" | "calendly" | "bexio" | "pruefung";
  reason: string;
  /** Selbstkontrolle: die Karte, um die es geht. */
  dealId?: string | null;
  createdAt: string;
  suggestions?: InboxSuggestion[];
  data: {
    subject?: string;
    from?: string;
    fromName?: string | null;
    to?: string[];
    /** Absender nicht bestätigt: erkannter Typ; bei einer Anfrage deren Name und Adresse. */
    kind?: string;
    name?: string;
    email?: string | null;
    concern?: string | null;
    date?: string;
    snippet?: string;
    documentNr?: string;
    contactName?: string;
    total?: number;
    currency?: string | null;
    issuedAt?: string | null;
    program?: string | null;
    /** Selbstkontrolle: Spalte der Karte, Fakten (mit Datum) und weitere Karten derselben Person in Gewonnen/Bezahlt. */
    stage?: string;
    facts?: string[];
    wonElsewhere?: string[];
  };
}

export const inboxKey = ["inbox"];

const REASON: Record<string, { text: string; icon: IconName }> = {
  unbekannter_absender: { text: "Mail von unbekannter Adresse", icon: "mail" },
  angebot_unbekannte_adresse: { text: "Angebot an unbekannte Adresse", icon: "send" },
  zusage_unbekannte_adresse: { text: "Zusage an unbekannte Adresse", icon: "send" },
  rechnung_ohne_karte: { text: "Bexio-Rechnung ohne Karte", icon: "euro" },
  nicht_lesbar: { text: "Mail konnte nicht ausgewertet werden", icon: "alert" },
  absender_ungeprueft: { text: "Absender nicht bestätigt", icon: "alert" },
  kundin_vor_gewonnen: { text: "Selbstkontrolle: vermutlich bereits gekauft", icon: "sparkle" },
};

/** Erkannter Typ einer Mail mit nicht bestätigtem Absender. */
const KIND: Record<string, string> = {
  anfrage: "Kontaktanfrage",
  angebot: "Angebot",
  zusage: "Zusage",
  einladung: "Einladung zum Kennenlerngespräch",
  gesendet: "gesendete Mail",
  calendly: "Calendly-Termin",
  zoom_beitritt: "Zoom-Beitritt",
  eingang: "eingehende Mail",
};

const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short" }) : "");
const money = (n: number | undefined, c: string | null | undefined) => (n === undefined ? "" : `${n.toLocaleString("de-CH", { maximumFractionDigits: 2 })} ${c ?? ""}`.trim());

export function InboxPanel({ onClose, onOpenDeal }: { onClose: () => void; onOpenDeal?: (dealId: string) => void }) {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({ queryKey: inboxKey, queryFn: () => call<InboxItem[]>("inbox.list") });
  const board = qc.getQueryData<BoardData>(boardKey);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="panel" role="dialog" aria-modal="true" aria-label="Eingangskorb">
        <header className="panel-head">
          <div className="tile-icon"><Icon name="inbox" size={18} /></div>
          <div className="panel-title">
            <h2>Eingangskorb</h2>
            <div className="panel-meta">{data ? `${data.length} offen` : ""}</div>
          </div>
          <button className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen"><Icon name="x" /></button>
        </header>
        <div className="panel-body">
          {isLoading && <div className="loading"><span className="spinner" />Wird geladen …</div>}
          {error && <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>}
          {data?.length === 0 && <div className="empty"><Icon name="check" size={28} />Nichts offen.</div>}
          {data?.map((item) => (item.source === "pruefung" ? <CheckCard key={item.id} item={item} onOpenDeal={onOpenDeal} /> : <InboxCard key={item.id} item={item} board={board} />))}
        </div>
      </aside>
    </div>
  );
}

/**
 * Fund der Selbstkontrolle: Die Karte steht vor „Gewonnen“, die Daten sprechen aber für eine Kundin. Nichts wurde
 * verschoben; die Karte bitte prüfen, bei Bedarf auf dem Board verschieben und den Eintrag abhaken.
 */
function CheckCard({ item, onOpenDeal }: { item: InboxItem; onOpenDeal: ((dealId: string) => void) | undefined }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reason = REASON[item.reason] ?? { text: "Selbstkontrolle", icon: "sparkle" as IconName };
  const d = item.data;
  const done = async () => {
    setBusy(true);
    setError("");
    try {
      await call("inbox.resolve", { id: item.id, action: "erledigt" });
      await qc.invalidateQueries({ queryKey: inboxKey });
      await qc.invalidateQueries({ queryKey: ["sync"] });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <section className="section inbox-card">
      <div className="section-head">
        <Icon name={reason.icon} size={16} />
        <h3>{reason.text}</h3>
        <span className="aside">{fmt(item.createdAt)}</span>
      </div>
      <div className="inbox-lines">
        <strong>{d.name || "Unbekannt"}</strong>
        <span>Steht in „{d.stage ?? "?"}“, laut Daten aber vermutlich bereits gekauft:</span>
        <ul className="inbox-facts">
          {(d.facts ?? []).map((f, i) => <li key={i}>{f}</li>)}
        </ul>
        {d.wonElsewhere?.length ? <span>Weitere Karte derselben Person: {d.wonElsewhere.join(", ")}</span> : null}
        <span className="inbox-hint">Nichts wurde verschoben. Karte prüfen, bei Bedarf von Hand verschieben, dann abhaken.</span>
      </div>
      {error && <div className="banner danger"><Icon name="alert" />{error}</div>}
      <div className="setting-foot">
        {item.dealId && onOpenDeal && (
          <button className="btn btn-sm" onClick={() => onOpenDeal(item.dealId!)} disabled={busy}>Karte öffnen</button>
        )}
        <span className="spacer" />
        <button className="btn btn-sm btn-primary" onClick={done} disabled={busy}>
          <Icon name="check" size={14} />
          Erledigt
        </button>
      </div>
    </section>
  );
}

function InboxCard({ item, board }: { item: InboxItem; board: BoardData | undefined }) {
  const qc = useQueryClient();
  const [assign, setAssign] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reason = REASON[item.reason] ?? { text: item.reason, icon: "inbox" as IconName };
  const d = item.data;
  // Absender nicht bestätigt: nichts wurde übernommen. Nur eine Kontaktanfrage lässt sich als Karte anlegen
  // oder zuordnen (mit der Adresse der Anfragenden); alles andere bitte auf dem Board von Hand prüfen.
  const unverified = item.reason === "absender_ungeprueft";
  const canAssign = !unverified || d.kind === "anfrage";
  const suggestions = item.suggestions ?? [];

  const resolve = async (action: "anlegen" | "zuordnen" | "ignorieren", dealId?: string) => {
    setBusy(true);
    setError("");
    try {
      await call("inbox.resolve", { id: item.id, action, ...(dealId ? { dealId } : {}) });
      await qc.invalidateQueries({ queryKey: inboxKey });
      await qc.invalidateQueries({ queryKey: boardKey });
      await qc.invalidateQueries({ queryKey: ["sync"] });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!board || !q) return [];
    return board.deals.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 6);
  }, [board, query]);

  return (
    <section className="section inbox-card">
      <div className="section-head">
        <Icon name={reason.icon} size={16} />
        <h3>{reason.text}</h3>
        <span className="aside">{fmt(d.date ?? d.issuedAt ?? item.createdAt)}</span>
      </div>
      {item.source === "bexio" ? (
        <div className="inbox-lines">
          <strong>{d.contactName || "Unbekannt"}</strong>
          <span>Rechnung {d.documentNr} · {money(d.total, d.currency)}{d.program ? ` · ${d.program}` : ""}</span>
        </div>
      ) : (
        <div className="inbox-lines">
          <strong>{d.subject || "(ohne Betreff)"}</strong>
          <span>{d.from ? `Von ${d.fromName ? `${d.fromName} ` : ""}<${d.from}>` : d.to?.length ? `An ${d.to.join(", ")}` : ""}</span>
          {unverified && (
            <>
              {d.to?.length ? <span>An {d.to.join(", ")}</span> : null}
              <span>
                Erkannt als {KIND[d.kind ?? ""] ?? "Mail"}
                {d.kind === "anfrage" && (d.name || d.email) ? ` von ${[d.name, d.email ? `<${d.email}>` : ""].filter(Boolean).join(" ")}` : ""}
              </span>
              <span className="inbox-hint">Absender nicht bestätigt: Nichts wurde übernommen. {canAssign ? "Vor dem Anlegen prüfen." : "Karte bei Bedarf auf dem Board von Hand verschieben."}</span>
            </>
          )}
          {(d.snippet || (unverified && d.concern)) && <p className="muted pre inbox-snippet">{d.snippet || d.concern}</p>}
        </div>
      )}
      {canAssign && suggestions.length > 0 && (
        <div className="inbox-suggestions">
          {suggestions.map((sug) => (
            <button key={sug.dealId} className="btn btn-sm assign-hit" onClick={() => resolve("zuordnen", sug.dealId)} disabled={busy} title={sug.reason}>
              <Icon name="check" size={14} />
              Zuordnen: {sug.name} ({sug.stage})
              <span className="inbox-suggestion-why">{sug.reason}</span>
            </button>
          ))}
        </div>
      )}
      {assign && canAssign && (
        <div className="assign">
          <label className="search">
            <Icon name="search" />
            <input className="input" placeholder="Karte suchen" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
          </label>
          {matches.map((m) => (
            <button key={m.id} className="btn btn-sm assign-hit" onClick={() => resolve("zuordnen", m.id)} disabled={busy}>
              {m.name}
            </button>
          ))}
        </div>
      )}
      {error && <div className="banner danger"><Icon name="alert" />{error}</div>}
      <div className="setting-foot">
        <button className="btn btn-sm btn-ghost" onClick={() => resolve("ignorieren")} disabled={busy}>Ignorieren</button>
        <span className="spacer" />
        {canAssign && (
          <>
            <button className="btn btn-sm" onClick={() => setAssign((a) => !a)} disabled={busy}>Zuordnen</button>
            <button className="btn btn-sm btn-primary" onClick={() => resolve("anlegen")} disabled={busy}>
              <Icon name="plus" size={14} />
              Karte anlegen
            </button>
          </>
        )}
      </div>
    </section>
  );
}
