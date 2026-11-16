/**
 * Einzelheiten einer Warnung für die Sicherheitszentrale: warum sie gemeldet wurde und die Fakten des auslösenden
 * Ereignisses (wer, wann, von wo, was). Nur unbedenkliche Angaben: Art, Zeit, Adresse, Land, Name des Kontos,
 * bei Ereignissen vom Server Pfade, Programm, geschwärzte Befehlszeile, Linux-Benutzer. Nie Kundendaten, Tokens
 * oder Zugangsdaten.
 */
import { cleanText, redactSecrets } from "./hostAudit.ts";
import { KNOWN_HOST_IP_DAYS } from "./securityLog.ts";

export interface AlertFact {
  label: string;
  value: string;
  /** Wert ist eine IP-Adresse (in der Oberfläche anklickbar). */
  ip?: boolean;
}

export interface AlertEventInfo {
  kind: string;
  ip: string | null;
  country: string | null;
  userId: string | null;
  details: Record<string, unknown>;
  createdAt: Date;
}

const timeFormat = new Intl.DateTimeFormat("de-CH", { dateStyle: "medium", timeStyle: "medium", timeZone: "Europe/Zurich" });
const fmt = (iso: unknown): string | null => {
  if (typeof iso !== "string" && !(iso instanceof Date)) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : timeFormat.format(d);
};
const str = (d: Record<string, unknown>, key: string, max = 200) => (typeof d[key] === "string" ? cleanText(d[key] as string, max) : null);
const num = (d: Record<string, unknown>, key: string) => (typeof d[key] === "number" && Number.isFinite(d[key]) ? (d[key] as number) : null);

/** Warum die Warnung entsteht, in einem Satz. */
const WHY: Record<string, string> = {
  "device.pending": "Ein neues Gerät wartet auf Freigabe (Konten).",
  "login.new_country": "Anmeldung aus einem Land, aus dem sich dieses Konto bisher nicht angemeldet hat.",
  "account.locked": "Zu viele fehlgeschlagene Anmeldungen: Das Konto ist vorübergehend gesperrt.",
  "recovery.used": "Ein Notfall-Code wurde verwendet.",
  "access.bulk": "Sehr viele Karten in kurzer Zeit geöffnet.",
  "passkey.counter_regression": "Der Zähler des Passkeys ging zurück: Der Passkey könnte kopiert worden sein.",
  "app.signature_invalid": "Ein Browser meldete eine App-Version mit ungültiger Signatur.",
  "chain.broken": "Die Prüfsummen-Kette des Sicherheitsprotokolls stimmt nicht mehr.",
  "user.role_changed": "Die Rolle eines Kontos wurde geändert.",
  "user.deleted": "Ein Konto wurde gelöscht: Passkeys entfernt, Geräte gesperrt, Sitzungen beendet.",
  "board.manual_moves": "Viele Karten wurden von Hand in eine andere Spalte verschoben. Oft fehlt dann eine Regel oder greift nicht.",
  "settings.secret_changed": "Zugangsdaten in den Einstellungen wurden geändert.",
  "bexio.connected": "Die Verbindung zu Bexio wurde neu hergestellt.",
  "scan.suspected": "Viele abgelehnte Anfragen von einer Adresse, vermutlich ein automatischer Scan.",
  "host.datei": "Zugriff auf eine geschützte Datei direkt auf dem Server, nicht durch das CRM selbst.",
  "host.ueberwachung": "Die Server-Überwachung wurde geändert oder gestoppt.",
  "host.stumm": "Die Server-Überwachung meldet sich seit 5 Minuten nicht mehr.",
  "host.flut": "Sehr viele Ereignisse auf dem Server in kurzer Zeit.",
};

const OP_TEXT: Record<string, string> = { lesen: "lesen", schreiben: "schreiben", attribute: "Rechte oder Attribute ändern", ausfuehren: "ausführen" };
const TERMINAL_TEXT: Record<string, string> = { ssh: "SSH (verschlüsselte Fernanmeldung)" };

/** Unbedenkliche Felder aus den Details von App-Ereignissen, mit Beschriftung. */
const APP_DETAIL_LABELS: Record<string, string> = {
  deviceName: "Gerät",
  device: "Gerät",
  targetName: "Betroffenes Konto",
  role: "Rolle",
  newRole: "Neue Rolle",
  previousRole: "Bisherige Rolle",
  oldRole: "Bisherige Rolle",
  section: "Bereich",
  opened10min: "Geöffnete Karten in 10 Minuten",
  attempts: "Fehlversuche",
  rejected: "Abgelehnte Anfragen",
  count: "Anzahl",
  byAccount: "Nach Konto",
  byStage: "Nach Zielspalte",
};

export function alertFacts(e: AlertEventInfo, names: ReadonlyMap<string, string>): { why: string; facts: AlertFact[] } {
  const d = e.details ?? {};
  const facts: AlertFact[] = [];
  const add = (label: string, value: string | null | undefined, ip = false) => {
    if (value) facts.push(ip ? { label, value, ip: true } : { label, value });
  };
  let why = WHY[e.kind] ?? "";

  if (e.kind.startsWith("host.")) {
    add("Wann", fmt(d.at) ?? fmt(e.createdAt));
    if (e.kind === "host.anmeldung") {
      why = e.ip ? `Erste Anmeldung von dieser Adresse seit mindestens ${KNOWN_HOST_IP_DAYS} Tagen.` : "Anmeldung ohne IP-Adresse, also direkt an der Konsole des Servers.";
      add("Linux-Benutzer", str(d, "user", 64) ?? "unbekannt");
      add("Von", e.ip ? cleanText(e.ip, 64) : "Konsole (ohne IP)", Boolean(e.ip));
      const terminal = str(d, "terminal", 64);
      add("Zugang", terminal ? (TERMINAL_TEXT[terminal] ?? terminal) : null);
      add("Ergebnis", d.success === true ? "erfolgreich" : d.success === false ? "fehlgeschlagen" : "unbekannt");
      add("Programm", str(d, "exe", 300));
      return { why, facts };
    }
    if (e.kind === "host.stumm") {
      add("Letztes Lebenszeichen", fmt(d.lastSeenAt) ?? "noch keines");
      return { why, facts };
    }
    if (e.kind === "host.flut") {
      add("Nicht einzeln erfasst", num(d, "count") !== null ? `${num(d, "count")} Ereignisse` : null);
      const since = fmt(d.since);
      const until = fmt(d.until);
      if (since && until) add("Zeitraum", `${since} bis ${until}`);
      return { why, facts };
    }
    const paths = Array.isArray(d.paths) ? d.paths.map((p) => (typeof p === "string" ? cleanText(p, 300) : null)).filter((p): p is string => p !== null) : [];
    add(paths.length > 1 ? "Dateien" : "Datei", paths.length ? `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` (+${paths.length - 5})` : ""}` : null);
    const op = str(d, "op", 20);
    add("Zugriff", op ? (OP_TEXT[op] ?? op) : null);
    const exe = str(d, "exe", 300);
    const comm = str(d, "comm", 64);
    add("Programm", exe && comm && !exe.endsWith(`/${comm}`) ? `${exe} (${comm})` : (exe ?? comm));
    const cmd = str(d, "cmd", 2000);
    add("Befehl", cmd ? cleanText(redactSecrets(cmd), 300) : null);
    add("Linux-Benutzer", str(d, "user", 64) ?? "Systemdienst (keine Anmeldung)");
    add("Von", e.ip ? cleanText(e.ip, 64) : null, true);
    const detail = str(d, "detail", 1000);
    add("Hinweis", detail ? cleanText(redactSecrets(detail), 300) : null);
    const count = num(d, "count");
    if (count !== null && count > 1) add("Anzahl", String(count));
    return { why, facts };
  }

  if (e.kind === "board.manual_moves") {
    const n = num(d, "count");
    const days = num(d, "days");
    const limit = num(d, "limit");
    if (n !== null && days !== null && limit !== null)
      why = `In ${days} Tagen wurden ${n} Karten von Hand in eine andere Spalte verschoben (Warnung ab ${limit}). Oft fehlt dann eine Regel oder greift nicht.`;
  }

  add("Wann", fmt(e.createdAt));
  const name = e.userId ? names.get(e.userId) : undefined;
  add("Konto", name ? cleanText(name, 100) : null);
  add("Von", e.ip ? cleanText(e.ip, 64) : null, true);
  add("Land", e.country ? cleanText(e.country, 8) : null);
  for (const [key, label] of Object.entries(APP_DETAIL_LABELS)) {
    const v = d[key];
    if (typeof v === "string") add(label, cleanText(v, 100));
    else if (typeof v === "number" && Number.isFinite(v)) add(label, String(v));
  }
  return { why, facts };
}
