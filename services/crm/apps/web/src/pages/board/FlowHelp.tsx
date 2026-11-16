/** Hilfe «Wie funktioniert der Ablauf?»: Spalten, automatische Schritte, Statuszeile und Markierungen. */
import { useEffect } from "react";
import { Icon } from "../../components/Icon";
import type { Stage } from "../Board";
import { FLAG_ORDER, STAGE_COLOR, STAGE_INFO, flagInfo, stageKeyOf, stageTitle, type FlowSettings, type StatusTone } from "./status";

const TONES: { tone: StatusTone; icon: Parameters<typeof Icon>[0]["name"]; example: string; meaning: string }[] = [
  { tone: "todo", icon: "chevron", example: "Gespräch am 3.11. – Angebot fehlt", meaning: "Wir sind dran: Hier ist etwas zu tun." },
  { tone: "date", icon: "calendar", example: "Termin Do 28.11., 10:00", meaning: "Ein Termin steht. Nichts zu tun bis dahin." },
  { tone: "wait", icon: "clock", example: "Angebot seit 5 Tagen offen", meaning: "Antwort offen: Wir warten auf ihre Antwort." },
  { tone: "late", icon: "alert", example: "Seit 16 Tagen keine Antwort · nach Angebot", meaning: "Es stockt: bitte nachfragen." },
  { tone: "ok", icon: "check", example: "Coaching läuft · nächster Termin 2.12.", meaning: "Läuft oder ist erledigt." },
  { tone: "closed", icon: "x", example: "Abgesagt am 12.10.", meaning: "Geschlossen. Kommt bei neuer Aktivität von selbst zurück." },
];

export function StepBadge({ stage, size = "md" }: { stage: Stage | undefined; size?: "md" | "sm" }) {
  const key = stageKeyOf(stage);
  const info = key ? STAGE_INFO[key] : null;
  const color = key ? STAGE_COLOR[key] : "#A69D97";
  return (
    <span className={`column-step${size === "sm" ? " sm" : ""}`} style={{ background: color }} aria-hidden="true">
      {info?.icon ? <Icon name={info.icon} size={size === "sm" ? 11 : 13} /> : info?.step ?? stage?.position ?? ""}
    </span>
  );
}

export function FlowHelp({ stages, settings, onClose }: { stages: Stage[]; settings: FlowSettings; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="overlay center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal flow-help" role="dialog" aria-modal="true" aria-label="Wie funktioniert der Ablauf?">
        <header className="panel-head">
          <div className="panel-title">
            <h2>Wie funktioniert der Ablauf?</h2>
            <div className="panel-meta">Jede Karte ist eine Person. Sie wandert von links nach rechts – meist von selbst.</div>
          </div>
          <button type="button" className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen" autoFocus>
            <Icon name="x" />
          </button>
        </header>
        <div className="panel-body">
          <section className="section">
            <div className="section-head"><Icon name="board" size={16} /><h3>Die Spalten</h3></div>
            <ol className="help-stages">
              {stages.map((stage) => {
                const key = stageKeyOf(stage);
                const info = key ? STAGE_INFO[key] : null;
                return (
                  <li key={stage.id}>
                    <StepBadge stage={stage} />
                    <div>
                      <strong>{stageTitle(stage, key)}</strong>
                      {info && <span className="turn-tag">{info.turn}</span>}
                      {info && <p>{info.help(settings)}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>

          <section className="section">
            <div className="section-head"><Icon name="refresh" size={16} /><h3>Das passiert automatisch</h3></div>
            <ul className="help-list">
              <li>Mails, Termine aus Calendly und Zahlungen aus Bexio verschieben die Karten von selbst. Von Hand ziehen geht jederzeit. Alle Regeln stehen unter «Regeln».</li>
              <li><strong>Wenn {settings.followUpDays} Tage keine Reaktion kommt,</strong> dann wandert die Karte nach «Nachfassen». Dort steht, nach welchem Schritt es stockt.</li>
              <li><strong>Wenn {settings.autoCloseDays} Tage gar nichts passiert,</strong> dann wandert die Karte nach «Verloren».</li>
              <li><strong>Wenn wieder etwas passiert</strong> (Antwort, Buchung, Angebot, Zusage, Zahlung), dann kommt die Karte von selbst zurück in den Ablauf. Nach einer stornierten Rechnung reicht eine blosse Antwort dafür nicht.</li>
              <li><strong>Wenn sie das Kennenlerngespräch selbst absagt,</strong> dann geht die Karte nach «Verloren». <strong>Wenn wir es in Calendly absagen,</strong> dann geht sie nach «Nachfassen» mit dem Hinweis «Termin neu ansetzen».</li>
              <li><strong>Wenn sie nicht erschienen ist</strong> (Zoom, Calendly oder Knopf in der Karte), dann wandert die Karte nach «Nicht erschienen». Bucht sie neu, geht sie von selbst nach «Gespräch gebucht».</li>
              <li><strong>Wenn wir jemandem in «Nachfassen» schreiben</strong> (oder eine Erinnerung hinausgeht), dann wandert die Karte nach «Nachgefasst» und zählt die Runde. Antwortet sie, kommt sie zurück in den Ablauf. Kommt {settings.followUpDays} Tage nichts, geht sie wieder nach «Nachfassen», bis {settings.maxFollowUps}-mal nachgefasst wurde; danach nach «Verloren».</li>
              <li><strong>Wenn die einzige Rechnung storniert wird,</strong> dann geht eine Karte aus «Gewonnen» nach «Verloren» mit «Rechnung storniert».</li>
              <li><strong>Wenn eine Person mit laufendem Auftrag schreibt, einen Coaching-Termin bucht oder das Formular schickt,</strong> dann entsteht keine zweite Karte; es steht im Verlauf ihrer Karte.</li>
              <li><strong>Wenn Erinnerungen eingeschaltet sind</strong> (Einstellungen → Erinnerungen), dann bekommt sie nach dem Nichterscheinen bzw. ohne gebuchten Termin eine Mail mit dem Buchungslink. Sie steht im Verlauf der Karte.</li>
              <li>«Bezahlt» und «Verloren» zeigen die letzten 30 Tage, «Gewonnen» die Kontakte mit Aktivität in den letzten {settings.autoCloseDays} Tagen. Ältere Karten erscheinen über «ältere anzeigen» oder über die Suche.</li>
            </ul>
          </section>

          <section className="section">
            <div className="section-head"><Icon name="eye" size={16} /><h3>Die Statuszeile auf der Karte</h3></div>
            <ul className="help-tones">
              {TONES.map((t) => (
                <li key={t.tone}>
                  <span className={`deal-status ${t.tone}`}><Icon name={t.icon} size={13} /><span>{t.example}</span></span>
                  <span>{t.meaning}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="section">
            <div className="section-head"><Icon name="note" size={16} /><h3>Markierungen</h3></div>
            <ul className="help-flags">
              {FLAG_ORDER.map((flag) => {
                const f = flagInfo(flag);
                return (
                  <li key={flag}>
                    <span className={`chip flag ${f.tone}`}>{f.label}</span>
                    <span>{f.tip}</span>
                  </li>
                );
              })}
            </ul>
            <p className="hint">«Eingeladen», «Termin neu ansetzen», «Termin abgesagt», «Ohne Rückmeldung» und «Rechnung storniert» stehen direkt in der Statuszeile der Karte.</p>
          </section>
        </div>
        <footer className="panel-foot">
          <span className="spacer" />
          <button type="button" className="btn btn-primary" onClick={onClose}>Verstanden</button>
        </footer>
      </div>
    </div>
  );
}
