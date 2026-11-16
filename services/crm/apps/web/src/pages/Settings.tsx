/**
 * Einstellungen, nur für Superadmins. Zugangsdaten gehen über die
 * Zusatzverschlüsselung zum Server, werden dort verschlüsselt gespeichert und nie wieder angezeigt.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { call, errorText, withReauth } from "../lib/api";
import { Icon, type IconName } from "../components/Icon";
import { boardKey } from "./Board";

type SectionName = "imap" | "smtp" | "erinnerung" | "calendly" | "bexio" | "zoom" | "general";
type Values = Record<string, string | number | boolean>;

interface SecretInfo {
  set: boolean;
  updatedAt?: string;
  updatedBy?: string | null;
}

interface SectionView {
  values: Values;
  secrets: Record<string, SecretInfo>;
  updatedAt: string | null;
  updatedBy: string | null;
  lastTest: { ok: boolean; message: string; at: string } | null;
  connection?: { connected: boolean; since?: string; by?: string | null };
}

interface SettingsView {
  sections: Record<SectionName, SectionView>;
}

const fmt = (iso: string) => new Date(iso).toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short" });
const settingsKey = ["admin", "settings"];

interface FieldDef {
  key: string;
  label: string;
  /** heading: Zwischentitel; checkbox: Schalter; textarea: mehrzeiliger Text. */
  type?: "text" | "number" | "email" | "date" | "textarea" | "checkbox" | "heading";
  placeholder?: string;
  help?: string;
  wide?: boolean;
}

interface SectionDef {
  name: SectionName;
  title: string;
  icon: IconName;
  intro?: ReactNode;
  toggle?: boolean;
  fields: FieldDef[];
  secrets: { key: string; label: string; help?: ReactNode }[];
  testable?: boolean;
  extra?: (section: SectionView, saved: boolean) => ReactNode;
}

const SECTIONS: SectionDef[] = [
  {
    name: "imap",
    title: "Postfach (IMAP)",
    icon: "inbox",
    intro:
      "Das Postfach, das das Tool liest: am besten direkt das Arbeitspostfach mit Posteingang und Gesendet, damit auch verschickte Angebote, Zusagen und Rechnungen ankommen. Das Tool liest nur; es verschiebt, löscht und markiert nie etwas, auch nicht als gelesen. Wechselt das Konto, liest das Tool die Ordner neu ab «Neue Mails ab»; schon bekannte Mails überspringt es.",
    toggle: true,
    fields: [
      { key: "host", label: "Server", placeholder: "z. B. imap.beispiel.test" },
      { key: "port", label: "Port", type: "number", placeholder: "993", help: "993 = verschlüsselt (empfohlen)" },
      { key: "user", label: "Benutzername", placeholder: "z. B. postfach@beispiel.test", wide: true },
      { key: "inboxFolder", label: "Ordner Posteingang", placeholder: "INBOX" },
      { key: "sentFolder", label: "Ordner Gesendet", placeholder: "z. B. Sent (leer = keiner)", help: "«Verbindung testen» zeigt den Namen auf dem Server." },
      { key: "startDate", label: "Neue Mails ab", type: "date", help: "Nur beim ersten Abruf eines Postfachs oder nach einem Wechsel des Kontos: ab diesem Tag lesen. Leer = ab 1.1.2026." },
    ],
    secrets: [{ key: "password", label: "Passwort" }],
    testable: true,
  },
  {
    name: "smtp",
    title: "Mailversand (SMTP)",
    icon: "send",
    intro:
      "Über diesen Zugang verschickt das Tool Einladungslinks an neue Konten, die wichtigen Sicherheitswarnungen (welche, steht in der Sicherheitszentrale unter „Warnungen“) und die automatischen Erinnerungen an Interessierte. Für die Erinnerungen am besten die Adresse, mit der ihr sonst schreibt, z. B. info@team.example.test: Antworten kommen dann im Postfach und im CRM an.",
    toggle: true,
    fields: [
      { key: "host", label: "Server", placeholder: "z. B. smtp.beispiel.test" },
      { key: "port", label: "Port", type: "number", placeholder: "465", help: "465 = verschlüsselt, 587 = STARTTLS" },
      { key: "user", label: "Benutzername", wide: true, placeholder: "z. B. info@team.example.test" },
      { key: "fromName", label: "Absender-Name", placeholder: "z. B. AgentFlux", help: "So steht der Absender beim Empfänger. Leer = «AgentFlux CRM» (Erinnerungen: «AgentFlux»)." },
      { key: "from", label: "Absender-Adresse", type: "email", placeholder: "z. B. info@team.example.test", help: "Leer = der Benutzername." },
      { key: "recipients", label: "Empfänger der Sicherheitswarnungen", placeholder: "kommagetrennt", help: "Leer = alle aktiven Superadmins." },
    ],
    secrets: [{ key: "password", label: "Passwort" }],
    testable: true,
  },
  {
    name: "erinnerung",
    title: "Erinnerungen",
    icon: "clock",
    intro:
      "Automatische Erinnerungen an Interessierte, verschickt über den Mailversand oben (Absender-Name und -Adresse von dort). Der Schalter schaltet den Versand ganz ein oder aus, jede Art hat zusätzlich ihren eigenen. Versand Montag bis Freitag, 8 bis 18 Uhr; je Person höchstens eine Erinnerung am Tag, keine, wenn sie seit dem Auslöser selbst geschrieben hat. Platzhalter in Betreff und Text: {vorname}, {name}, {link} (Buchungslink), {termin} (verpasster Termin). Auf dem Board wirkt eine Erinnerung wie dieselbe Mail von Hand.",
    toggle: true,
    fields: [
      { key: "bookingLink", label: "Buchungslink für {link}", placeholder: "https://calendly.com/…", help: "Link zur Buchung des Kennenlerngesprächs." },
      { key: "testAddress", label: "Testmails an", type: "email", placeholder: "z. B. die eigene Adresse", help: "Unten bei der Vorschau schickt «Testmail» die Erinnerung mit Beispiel-Werten (Anna Beispiel) an diese Adresse, auch wenn die Erinnerungen noch aus sind." },
      { key: "_noShow", label: "Erinnerung nach Nichterscheinen: neuen Termin buchen", type: "heading" },
      { key: "noShowEnabled", label: "Diese Erinnerung verschicken", type: "checkbox" },
      { key: "noShowDays", label: "Tage nach dem Nichterscheinen", placeholder: "1, 7", help: "Für Karten in «Nicht erschienen». Z. B. «1, 7»: erste Erinnerung nach 1 Tag, zweite nach 7 Tagen (höchstens 5)." },
      { key: "noShowSubject", label: "Betreff", wide: true },
      { key: "noShowText", label: "Text", type: "textarea", wide: true },
      { key: "_noBooking", label: "Erinnerung, wenn noch kein Termin gebucht ist", type: "heading" },
      { key: "noBookingEnabled", label: "Diese Erinnerung verschicken", type: "checkbox" },
      { key: "noBookingDays", label: "Tage nach der Anfrage", placeholder: "3, 10", help: "Für Karten in «Neue Anfrage», «Nachfassen» oder «Nachgefasst», für die nie ein Kennenlerngespräch gebucht war. Z. B. «3, 10» (höchstens 5)." },
      { key: "noBookingSubject", label: "Betreff", wide: true },
      { key: "noBookingText", label: "Text", type: "textarea", wide: true },
    ],
    secrets: [],
    extra: (_section, saved) => <ReminderPreview saved={saved} />,
  },
  {
    name: "calendly",
    title: "Calendly",
    icon: "calendar",
    intro: "Gebuchte und abgesagte Kennenlerngespräche erscheinen automatisch auf dem Board.",
    toggle: true,
    fields: [],
    secrets: [
      {
        key: "token",
        label: "Zugangsschlüssel (Personal Access Token)",
        help: "In Calendly: Integrationen → API und Webhooks → Personal Access Token erstellen.",
      },
    ],
    testable: true,
  },
  {
    name: "bexio",
    title: "Bexio",
    icon: "euro",
    intro: "Rechnungen und Zahlungen aus Bexio. Das Tool liest nur; es legt in Bexio nichts an und ändert nichts.",
    toggle: true,
    fields: [{ key: "clientId", label: "Client-ID", wide: true }],
    secrets: [{ key: "clientSecret", label: "Client Secret" }],
    testable: true,
    extra: (section, saved) => <BexioConnect section={section} saved={saved} />,
  },
  {
    name: "zoom",
    title: "Zoom",
    icon: "users",
    intro:
      "Prüft nach jedem Kennenlerngespräch, ob die Person im Zoom-Meeting war. Wenn nicht: Markierung «nicht erschienen», Karte nach «Nicht erschienen». Das Tool liest nur; es ändert in Zoom nichts. Einrichten: marketplace.zoom.us → Develop → Build App → «Server-to-Server OAuth» → Name vergeben → Account ID, Client ID und Client Secret hier eintragen → unter «Scopes» die Berechtigungen unten hinzufügen → App aktivieren → «Verbindung testen» zeigt, welche erteilt sind.",
    extra: () => <ZoomScopes />,
    toggle: true,
    fields: [
      { key: "accountId", label: "Account ID" },
      { key: "clientId", label: "Client ID" },
    ],
    secrets: [{ key: "clientSecret", label: "Client Secret" }],
    testable: true,
  },
  {
    name: "general",
    title: "Allgemein",
    icon: "sliders",
    fields: [
      { key: "staleDays", label: "Karte markieren nach … Tagen ohne Fortschritt", type: "number", help: "Liegt eine Karte so lange in derselben Spalte, wird sie markiert (7 bis 365)." },
      {
        key: "followUpDays",
        label: "Nachfassen nach … Tagen ohne Reaktion",
        type: "number",
        help: "Offene Karte ohne Mail, Termin oder Rechnung so lange: Sie kommt in die Spalte «Nachfassen». Sobald sich etwas tut, geht sie von selbst zurück in den Ablauf. 3 bis 365, 0 = aus.",
      },
      {
        key: "autoCloseDays",
        label: "Verloren nach … Tagen ohne Aktivität",
        type: "number",
        help: "Offene Karte oder «Nachfassen» so lange ganz ohne Aktivität: Sie geht mit der Markierung «ohne Rückmeldung» nach «Verloren» und kommt zurück, sobald sich wieder etwas tut. Länger als die Frist fürs Nachfassen; 14 bis 365, 0 = aus.",
      },
      {
        key: "maxFollowUps",
        label: "Höchstens … Mal nachfassen",
        type: "number",
        help: "Kommt nach dem Nachfassen so viele Tage wie oben keine Antwort, wandert die Karte aus «Nachgefasst» wieder nach «Nachfassen» für die nächste Runde. Nach so vielen Runden geht sie nach «Verloren». 1 bis 10, Vorgabe 3.",
      },
    ],
    secrets: [],
  },
];

export function Settings({ embedded = false }: { embedded?: boolean }) {
  const { data, error, isLoading } = useQuery({ queryKey: settingsKey, queryFn: () => withReauth(() => call<SettingsView>("admin.settings.get")), retry: false });
  return (
    <>
      {!embedded && (
        <header className="page-head">
          <div>
            <div className="eyebrow">Nur für Superadmins</div>
            <h1>Einstellungen</h1>
            <p>Zugänge zu Postfach, Mailversand, Calendly, Bexio und Zoom sowie Fristen und Erinnerungen.</p>
          </div>
        </header>
      )}
      <div className={embedded ? "settings" : "page-body settings"}>
        <div className="banner info">
          <Icon name="lock" />
          Passwörter und Schlüssel werden verschlüsselt gespeichert und nie wieder angezeigt. Jede Änderung steht im Sicherheitsprotokoll.
        </div>
        {isLoading ? (
          <div className="loading"><span className="spinner" />Wird geladen …</div>
        ) : error || !data ? (
          <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>
        ) : (
          SECTIONS.map((def) => <SectionCard key={def.name} def={def} view={data} />)
        )}
      </div>
    </>
  );
}

function SectionCard({ def, view }: { def: SectionDef; view: SettingsView }) {
  const qc = useQueryClient();
  const section = view.sections[def.name];
  const [values, setValues] = useState<Values>(section.values);
  const [secrets, setSecrets] = useState<Record<string, string | null>>({});
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<"" | "save" | "test">("");

  useEffect(() => setValues(section.values), [section.values]);

  const dirty = JSON.stringify(values) !== JSON.stringify(section.values) || Object.keys(secrets).length > 0;
  const configured = def.secrets.length === 0 || def.secrets.every((s) => section.secrets[s.key]?.set);
  const enabled = def.toggle ? Boolean(values.enabled) : true;

  const save = async () => {
    setBusy("save");
    setStatus(null);
    try {
      const body: Record<string, unknown> = { section: def.name, values: normalize(def, values) };
      if (Object.keys(secrets).length) body.secrets = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v === null || (v ?? "").length > 0));
      await withReauth(() => call("admin.settings.update", body));
      setSecrets({});
      setStatus({ ok: true, text: "Gespeichert." });
      await qc.invalidateQueries({ queryKey: settingsKey });
      if (def.name === "general") await qc.invalidateQueries({ queryKey: boardKey });
    } catch (err) {
      setStatus({ ok: false, text: errorText(err) });
    } finally {
      setBusy("");
    }
  };

  const test = async () => {
    setBusy("test");
    setStatus(null);
    try {
      const r = await withReauth(() => call<{ ok: boolean; message: string }>("admin.settings.test", { section: def.name }));
      setStatus({ ok: r.ok, text: r.message });
      await qc.invalidateQueries({ queryKey: settingsKey });
    } catch (err) {
      setStatus({ ok: false, text: errorText(err) });
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="section setting-card">
      <div className="setting-head">
        <div className="tile-icon"><Icon name={def.icon} size={18} /></div>
        <div className="grow">
          <h2>{def.title}</h2>
          {def.intro && <p className="muted">{def.intro}</p>}
        </div>
        {def.toggle && (
          <label className="switch" title={enabled ? "Eingeschaltet" : "Ausgeschaltet"}>
            <input type="checkbox" checked={enabled} onChange={(e) => setValues((v) => ({ ...v, enabled: e.target.checked }))} />
            <span className="switch-track" aria-hidden="true" />
            <span className="switch-label">{enabled ? "Ein" : "Aus"}</span>
          </label>
        )}
      </div>

      <div className="form-grid">
        {def.fields.map((f) =>
          f.type === "heading" ? (
            <h3 key={f.key} className="field-heading">{f.label}</h3>
          ) : f.type === "checkbox" ? (
            <label key={f.key} className="field field-check">
              <input type="checkbox" checked={Boolean(values[f.key])} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.checked }))} />
              <span>{f.label}</span>
            </label>
          ) : (
            <label key={f.key} className={`field${f.wide ? " wide" : ""}`}>
              <span>{f.label}</span>
              {f.type === "textarea" ? (
                <textarea
                  className="input"
                  rows={8}
                  value={String(values[f.key] ?? "")}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  spellCheck
                  data-1p-ignore
                />
              ) : (
                <input
                  className="input"
                  type={f.type ?? "text"}
                  value={String(values[f.key] ?? "")}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  autoComplete="off"
                  spellCheck={false}
                  data-1p-ignore
                />
              )}
              {f.help && <small className="field-help">{f.help}</small>}
            </label>
          ),
        )}
        {def.secrets.map((s) => (
          <SecretField
            key={s.key}
            label={s.label}
            help={s.help}
            info={section.secrets[s.key] ?? { set: false }}
            pending={secrets[s.key]}
            onChange={(v) => setSecrets((cur) => (v === undefined ? omit(cur, s.key) : { ...cur, [s.key]: v }))}
          />
        ))}
      </div>

      {def.extra?.(section, !dirty)}

      <div className="setting-foot">
        {section.lastTest && !status && (
          <span className={`chip ${section.lastTest.ok ? "ok" : "danger"}`} title={`Zuletzt getestet: ${fmt(section.lastTest.at)}`}>
            <Icon name={section.lastTest.ok ? "check" : "alert"} size={13} />
            {section.lastTest.message}
          </span>
        )}
        {status && (
          <span className={`chip ${status.ok ? "ok" : "danger"}`} role="status">
            <Icon name={status.ok ? "check" : "alert"} size={13} />
            {status.text}
          </span>
        )}
        {!status && !section.lastTest && section.updatedAt && <span className="muted small">Zuletzt geändert {fmt(section.updatedAt)}{section.updatedBy ? ` von ${section.updatedBy}` : ""}</span>}
        <span className="spacer" />
        {def.testable && (
          <button className="btn" onClick={test} disabled={busy !== "" || dirty || !configured} title={dirty ? "Erst speichern" : !configured ? "Erst die Zugangsdaten eintragen" : undefined}>
            <Icon name="activity" size={16} />
            {busy === "test" ? "Teste …" : "Verbindung testen"}
          </button>
        )}
        <button className="btn btn-primary" onClick={save} disabled={busy !== "" || !dirty}>
          <Icon name="check" size={16} />
          {busy === "save" ? "Speichert …" : "Speichern"}
        </button>
      </div>
    </section>
  );
}

function SecretField({ label, help, info, pending, onChange }: { label: string; help?: ReactNode; info: SecretInfo; pending: string | null | undefined; onChange: (v: string | null | undefined) => void }) {
  const [editing, setEditing] = useState(!info.set);
  useEffect(() => setEditing(!info.set), [info.set]);
  const markedForDeletion = pending === null;
  return (
    <div className="field wide">
      <span>{label}</span>
      {info.set && !editing ? (
        <div className={`secret-row${markedForDeletion ? " deleting" : ""}`}>
          <Icon name="lock" size={16} />
          <span className="grow">
            {markedForDeletion ? "Wird beim Speichern gelöscht" : <>Gespeichert{info.updatedAt ? ` am ${fmt(info.updatedAt)}` : ""}{info.updatedBy ? ` von ${info.updatedBy}` : ""}</>}
          </span>
          {markedForDeletion ? (
            <button type="button" className="btn btn-sm" onClick={() => onChange(undefined)}>Rückgängig</button>
          ) : (
            <>
              <button type="button" className="btn btn-sm" onClick={() => setEditing(true)}>Ersetzen</button>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => onChange(null)}><Icon name="trash" size={14} />Löschen</button>
            </>
          )}
        </div>
      ) : (
        <div className="secret-row editing">
          <input
            className="input"
            type="password"
            value={pending ?? ""}
            onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}
            placeholder={info.set ? "Neuen Wert eingeben" : "Eingeben"}
            autoComplete="new-password"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
          />
          {info.set && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => { onChange(undefined); setEditing(false); }}>Abbrechen</button>
          )}
        </div>
      )}
      {help && <small className="field-help">{help}</small>}
    </div>
  );
}

/** Lesende Zoom-Berechtigungen zum Eintragen in der Zoom-App (gleiche Liste wie integrations/zoom.ts). */
const ZOOM_SCOPE_GROUPS: { title: string; scopes: [string, string][] }[] = [
  {
    title: "Nötig: erschienen oder nicht",
    scopes: [
      ["meeting:read:past_meeting:admin", "vergangenes Meeting (wer war Host)"],
      ["meeting:read:list_past_participants:admin", "wer war im Meeting"],
    ],
  },
  {
    title: "Für spätere Funktionen",
    scopes: [
      ["meeting:read:list_past_instances:admin", "Coachings im persönlichen Raum, je Termin"],
      ["report:read:list_meeting_participants:admin", "Teilnahme mit Dauer, auch ältere Gespräche"],
      ["report:read:meeting:admin", "Dauer und Anzahl Teilnehmende"],
      ["report:read:user:admin", "alle Meetings, auch direkt in Zoom gestartete (6 Monate)"],
      ["meeting:read:meeting:admin", "geplantes Meeting prüfen"],
      ["meeting:read:list_meetings:admin", "direkt in Zoom geplante Termine"],
      ["user:read:user:admin", "eigenes Zoom-Konto erkennen"],
    ],
  },
  {
    title: "Für spätere Funktionen mit Gesprächsinhalten",
    scopes: [
      ["meeting:read:summary:admin", "Zusammenfassung des AI Companion"],
      ["meeting:read:list_summaries:admin", "Liste der Zusammenfassungen"],
      ["cloud_recording:read:meeting_transcript:admin", "Transkript"],
      ["cloud_recording:read:list_user_recordings:admin", "Liste der Aufzeichnungen"],
      ["cloud_recording:read:list_recording_files:admin", "Aufzeichnung eines Meetings"],
    ],
  },
];

function ZoomScopes() {
  const [copied, setCopied] = useState(false);
  const all = ZOOM_SCOPE_GROUPS.flatMap((g) => g.scopes.map(([s]) => s));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(all.join(" "));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="zoom-scopes">
      <div className="zoom-scopes-head">
        <strong>Berechtigungen (Scopes) für die Zoom-App, alle nur lesend</strong>
        <button type="button" className="btn btn-sm" onClick={copy}>{copied ? "Kopiert" : "Alle kopieren"}</button>
      </div>
      {ZOOM_SCOPE_GROUPS.map((g) => (
        <div key={g.title}>
          <div className="muted small">{g.title}</div>
          <ul>
            {g.scopes.map(([s, why]) => (
              <li key={s}>
                <code>{s}</code> <span className="muted small">– {why}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

interface ReminderPreviewData {
  active: boolean;
  inWindow: boolean;
  lastError: string | null;
  upcoming: { name: string; kind: "nicht_erschienen" | "kein_termin"; step: number; days: number; dueAt: string; due: boolean; enabled: boolean }[];
  recent: { name: string; kind: "nicht_erschienen" | "kein_termin"; step: number; status: "sendet" | "gesendet" | "fehler"; error: string | null; at: string }[];
}

const KIND_TEXT = { nicht_erschienen: "Nicht erschienen", kein_termin: "Kein Termin" } as const;

/** Wer in den nächsten 14 Tagen eine Erinnerung bekäme und was zuletzt verschickt wurde. */
function ReminderPreview({ saved }: { saved: boolean }) {
  const { data, error } = useQuery({
    queryKey: ["admin", "reminders-preview", saved],
    queryFn: () => withReauth(() => call<ReminderPreviewData>("admin.reminders.preview")),
    retry: false,
  });
  const [testing, setTesting] = useState<"" | "nicht_erschienen" | "kein_termin">("");
  const [testStatus, setTestStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const sendTest = async (kind: "nicht_erschienen" | "kein_termin") => {
    setTesting(kind);
    setTestStatus(null);
    try {
      const r = await withReauth(() => call<{ to: string }>("admin.reminders.test", { kind }));
      setTestStatus({ ok: true, text: `Testmail «${KIND_TEXT[kind]}» an ${r.to} verschickt.` });
    } catch (err) {
      setTestStatus({ ok: false, text: errorText(err) });
    } finally {
      setTesting("");
    }
  };
  if (error) return <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>;
  if (!data) return null;
  return (
    <div className="reminder-preview">
      <div className="reminder-test">
        <strong>Testmail</strong>
        <span className="muted small">{saved ? "Mit Beispiel-Werten an die Adresse «Testmails an»." : "Erst speichern."}</span>
        <button type="button" className="btn btn-sm" onClick={() => void sendTest("nicht_erschienen")} disabled={!saved || testing !== ""}>
          <Icon name="send" size={14} />
          {testing === "nicht_erschienen" ? "Schickt …" : "Nach Nichterscheinen"}
        </button>
        <button type="button" className="btn btn-sm" onClick={() => void sendTest("kein_termin")} disabled={!saved || testing !== ""}>
          <Icon name="send" size={14} />
          {testing === "kein_termin" ? "Schickt …" : "Noch kein Termin"}
        </button>
        {testStatus && (
          <span className={`chip ${testStatus.ok ? "ok" : "danger"}`} role="status">
            <Icon name={testStatus.ok ? "check" : "alert"} size={13} />
            {testStatus.text}
          </span>
        )}
      </div>
      {data.lastError && (
        <div className="banner danger reminder-preview-error"><Icon name="alert" />Letzter Lauf: {data.lastError}</div>
      )}
      <div className="reminder-preview-col">
        <strong>Als Nächstes (14 Tage)</strong>
        {data.upcoming.length === 0 ? (
          <p className="muted small">Keine Erinnerung fällig.</p>
        ) : (
          <ul>
            {data.upcoming.map((u, i) => (
              <li key={i}>
                <span>{u.due ? "fällig" : fmt(u.dueAt)}</span>
                <span>{u.name}</span>
                <span className="muted small">
                  {KIND_TEXT[u.kind]}, Erinnerung {u.step} ({u.days} Tage){!u.enabled || !data.active ? " · ausgeschaltet, geht nicht hinaus" : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="reminder-preview-col">
        <strong>Zuletzt</strong>
        {data.recent.length === 0 ? (
          <p className="muted small">Noch keine Erinnerung verschickt.</p>
        ) : (
          <ul>
            {data.recent.map((r, i) => (
              <li key={i}>
                <span>{fmt(r.at)}</span>
                <span>{r.name}</span>
                <span className={`small ${r.status === "fehler" ? "danger-text" : "muted"}`}>
                  {KIND_TEXT[r.kind]}, Erinnerung {r.step} · {r.status === "gesendet" ? "verschickt" : r.status === "fehler" ? `Fehler: ${r.error ?? "unbekannt"}` : "unklar (Versand abgebrochen)"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function BexioConnect({ section, saved }: { section: SectionView; saved: boolean }) {
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const redirect = `${window.location.origin}/crm/api/v1/bexio/callback`;
  const ready = Boolean(section.values.clientId) && Boolean(section.secrets.clientSecret?.set) && saved;
  const connect = async () => {
    setError("");
    // Fenster sofort beim Klick öffnen (sonst blockiert der Browser es), die Adresse folgt vom Server.
    const win = window.open("", "bexio-anmeldung", "width=560,height=760");
    if (!win) return setError("Das Anmeldefenster wurde blockiert. Bitte Popups für diese Seite erlauben.");
    try {
      const { url } = await withReauth(() => call<{ url: string }>("admin.bexio.authStart"));
      win.location.href = url;
      window.addEventListener("focus", () => void qc.invalidateQueries({ queryKey: settingsKey }), { once: true });
    } catch (err) {
      win.close();
      setError(errorText(err));
    }
  };
  const conn = section.connection;
  return (
    <div className="bexio-connect">
      <label className="field">
        <span>Weiterleitungsadresse (in der Bexio-App unter „Allowed redirect URL“ eintragen)</span>
        <div className="link-box">
          <code>{redirect}</code>
          <button
            type="button"
            className="btn btn-sm"
            onClick={async () => {
              await navigator.clipboard.writeText(redirect);
              setCopied(true);
            }}
          >
            <Icon name={copied ? "check" : "copy"} size={15} />
            {copied ? "Kopiert" : "Kopieren"}
          </button>
        </div>
      </label>
      <div className="secret-row">
        <Icon name={conn?.connected ? "check" : "lock"} size={16} />
        <span className="grow">
          {conn?.connected ? <>Verbunden seit {fmt(conn.since!)}{conn.by ? ` (${conn.by})` : ""}</> : "Nicht verbunden"}
        </span>
        <button type="button" className="btn btn-sm btn-dark" onClick={connect} disabled={!ready} title={ready ? undefined : "Erst Client-ID und Client Secret speichern"}>
          {conn?.connected ? "Neu verbinden" : "Mit Bexio verbinden"}
        </button>
      </div>
      {error && <div className="banner danger"><Icon name="alert" />{error}</div>}
    </div>
  );
}

function omit<T extends Record<string, unknown>>(obj: T, key: string): T {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

/** Zahlenfelder als Zahl schicken, leere Zahlen weglassen (Vorgabe des Servers). */
function normalize(def: SectionDef, values: Values): Values {
  const out: Values = { ...values };
  for (const f of def.fields) {
    if (f.type === "number") {
      const raw = String(out[f.key] ?? "").trim();
      if (raw === "") delete out[f.key];
      else out[f.key] = Number(raw);
    }
  }
  return out;
}
