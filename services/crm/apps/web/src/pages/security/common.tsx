/** Gemeinsame Bausteine der Sicherheitszentrale. Alle Daten sind fremder Text: nie als HTML einsetzen. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ApiError, call, errorText, reauth } from "../../lib/api";
import { Icon, type IconName } from "../../components/Icon";
import type { ConnectionsDraft, LogDraft, LoginsDraft, Period, SeverityLevel, StatusClass } from "./types";

/* ---------- Abfragen ---------- */

let reauthing: Promise<void> | null = null;
let reauthedAt = 0;

/**
 * Wie withReauth(() => call(op, body)), aber gleichzeitige Abfragen teilen sich eine einzige
 * Passkey-Bestätigung (sonst würde jede Abfrage der Seite einzeln nachfragen).
 */
export async function adminCall<T>(op: string, body: unknown = {}): Promise<T> {
  const started = Date.now();
  try {
    return await call<T>(op, body);
  } catch (err) {
    if (!(err instanceof ApiError && err.code === "reauth_required")) throw err;
    if (reauthedAt < started) {
      reauthing ??= reauth()
        .then(() => {
          reauthedAt = Date.now();
        })
        .finally(() => {
          reauthing = null;
        });
      await reauthing;
    }
    return call<T>(op, body);
  }
}

export function useAdmin<T>(key: string, op: string, body: unknown = {}) {
  return useQuery({ queryKey: ["admin", key, body], queryFn: () => adminCall<T>(op, body), retry: false });
}

/**
 * Protokoll-Listen mit «Ältere laden». Eigener Schlüssel ausserhalb von ["admin"], damit Live-Ereignisse
 * die geladenen Seiten nicht unter der Hand neu laden.
 */
export function useLogPages<P extends { nextBefore: number | null }>(key: string, op: string, body: Record<string, unknown>, limit: number) {
  return useInfiniteQuery({
    queryKey: ["seclog", key, body],
    queryFn: ({ pageParam }) => adminCall<P>(op, { ...body, limit, ...(pageParam !== null ? { before: pageParam } : {}) }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore,
    retry: false,
    staleTime: 30_000,
  });
}

/** Leere Felder weglassen (der Server lehnt leere Texte ab). */
export function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    out[k] = typeof v === "string" ? v.trim() : v;
  }
  return out as Partial<T>;
}

/* ---------- Navigation innerhalb der Seite ---------- */

export type TabId = "overview" | "connections" | "logins" | "host" | "log" | "alerts" | "devices" | "sessions" | "access";

export type Jump =
  | { tab: "connections"; filter?: Partial<ConnectionsDraft> }
  | { tab: "logins"; filter?: Partial<LoginsDraft> }
  | { tab: "log"; filter?: Partial<LogDraft> }
  | { tab: Exclude<TabId, "connections" | "logins" | "log"> };

interface SecurityNav {
  openIp: (ip: string) => void;
  jump: (j: Jump) => void;
}

const NavContext = createContext<SecurityNav>({ openIp: () => {}, jump: () => {} });
export const SecurityNavProvider = NavContext.Provider;
export const useSecurityNav = () => useContext(NavContext);

export const DEFAULT_CONNECTIONS: ConnectionsDraft = { period: "24h", from: "", to: "", ip: "", country: "", status: "", method: "", path: "" };
export const DEFAULT_LOGINS: LoginsDraft = { result: "", ip: "" };
export const DEFAULT_LOG: LogDraft = { kind: "", severity: "", ip: "", period: "7d", from: "", to: "" };

/* ---------- Formatierung ---------- */

const dtShort = new Intl.DateTimeFormat("de-CH", { dateStyle: "short", timeStyle: "short" });
const dtSec = new Intl.DateTimeFormat("de-CH", { dateStyle: "short", timeStyle: "medium" });
const nf = new Intl.NumberFormat("de-CH");

function toDate(iso: string | null | undefined) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const fmtTime = (iso: string | null | undefined) => {
  const d = toDate(iso);
  return d ? dtShort.format(d) : "–";
};
export const fmtTimeSec = (iso: string | null | undefined) => {
  const d = toDate(iso);
  return d ? dtSec.format(d) : "–";
};
export const fmtNum = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? nf.format(n) : "–");

export function fmtBytes(n: number | null | undefined) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "–";
  if (n < 1024) return `${nf.format(n)} B`;
  const units = ["kB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toLocaleString("de-CH", { maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[i]}`;
}

export function fmtDuration(ms: number | null | undefined) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "–";
  if (ms < 1000) return `${nf.format(Math.round(ms))} ms`;
  return `${(ms / 1000).toLocaleString("de-CH", { maximumFractionDigits: ms < 10_000 ? 2 : 1 })} s`;
}

/** Details eines Ereignisses als eingerücktes JSON (wird nur als Text angezeigt). */
export function fmtJson(value: unknown) {
  if (value === undefined || value === null) return "–";
  try {
    return JSON.stringify(value, null, 2) ?? "–";
  } catch {
    return String(value);
  }
}

/** Zeitstempel für Dateinamen, z. B. 2026-11-25-1503. */
export function fileStamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/* ---------- Zeitraum ---------- */

export const PERIODS: { id: Period; label: string }[] = [
  { id: "1h", label: "Letzte Stunde" },
  { id: "24h", label: "Letzte 24 h" },
  { id: "7d", label: "Letzte 7 Tage" },
  { id: "30d", label: "Letzte 30 Tage" },
  { id: "all", label: "Alles" },
  { id: "custom", label: "Eigener Zeitraum" },
];

const PERIOD_MS: Partial<Record<Period, number>> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };

export const isRelative = (p: Period) => PERIOD_MS[p] !== undefined;

/** Wert eines datetime-local-Felds (Ortszeit) als ISO-Zeit. */
export function localToIso(value: string) {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function periodRange(period: Period, from: string, to: string, now: number): { from?: string; to?: string } {
  const ms = PERIOD_MS[period];
  if (ms !== undefined) return { from: new Date(now - ms).toISOString() };
  if (period === "custom") return clean({ from: localToIso(from), to: localToIso(to) });
  return {};
}

export function PeriodFields({ period, from, to, onChange }: { period: Period; from: string; to: string; onChange: (next: { period?: Period; from?: string; to?: string }) => void }) {
  return (
    <>
      <label className="field">
        <span>Zeitraum</span>
        <select className="input" value={period} onChange={(e) => onChange({ period: e.target.value as Period })}>
          {PERIODS.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>
      </label>
      {period === "custom" && (
        <>
          <label className="field">
            <span>Von</span>
            <input className="input" type="datetime-local" value={from} onChange={(e) => onChange({ from: e.target.value })} />
          </label>
          <label className="field">
            <span>Bis</span>
            <input className="input" type="datetime-local" value={to} onChange={(e) => onChange({ to: e.target.value })} />
          </label>
        </>
      )}
    </>
  );
}

/* ---------- Länder ---------- */

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["de-CH"], { type: "region" });
  } catch {
    return null;
  }
})();

/**
 * Kann das System Flaggen-Emojis zeichnen? Windows zeigt statt der Flagge nur zwei Buchstaben,
 * die neben dem Code doppelt stünden. Einmalige Prüfung über ein Canvas: farbige Pixel = Flagge.
 */
let flagSupport: boolean | null = null;
function canDrawFlags() {
  if (flagSupport !== null) return flagSupport;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 24;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return (flagSupport = true);
    ctx.font = "18px sans-serif";
    ctx.textBaseline = "top";
    ctx.fillStyle = "#000";
    ctx.fillText(String.fromCodePoint(0x1f1e8, 0x1f1ed), 0, 0);
    const px = ctx.getImageData(0, 0, 24, 24).data;
    flagSupport = false;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3]! > 0 && (Math.abs(px[i]! - px[i + 1]!) > 24 || Math.abs(px[i + 1]! - px[i + 2]!) > 24)) {
        flagSupport = true;
        break;
      }
    }
  } catch {
    flagSupport = true;
  }
  return flagSupport;
}

/** Flagge aus dem ISO-Code (zwei Regional-Indicator-Zeichen). Leer bei unbekanntem Code oder wenn das System keine Flaggen zeichnen kann. */
export function countryFlag(code: string | null | undefined) {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return "";
  const c = code.toUpperCase();
  if (c === "XX" || c === "T1" || !canDrawFlags()) return "";
  return String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

export function countryName(code: string | null | undefined) {
  if (!code) return "Unbekannt";
  const c = code.toUpperCase();
  if (c === "XX") return "Unbekannt";
  if (c === "T1") return "Tor-Netz";
  try {
    return regionNames?.of(c) ?? c;
  } catch {
    return c;
  }
}

export function Country({ code, name }: { code: string | null | undefined; name?: boolean }) {
  if (!code || code.toUpperCase() === "XX") return <span className="muted">–</span>;
  const c = code.toUpperCase();
  const flag = countryFlag(c);
  return (
    <span className="sec-country" title={countryName(c)}>
      {flag && <span className="sec-flag" aria-hidden="true">{flag}</span>}
      <span>{c}</span>
      {name && <span className="muted">{countryName(c)}</span>}
    </span>
  );
}

/* ---------- Kleine Bausteine ---------- */

export function IpLink({ ip }: { ip: string | null | undefined }) {
  const nav = useSecurityNav();
  if (!ip) return <span className="muted">–</span>;
  return (
    <button type="button" className="sec-ip" onClick={() => nav.openIp(ip)} title="Details zu dieser Adresse">
      {ip}
    </button>
  );
}

export function State({ error, loading, onRetry }: { error: unknown; loading: boolean; onRetry?: () => void }) {
  if (error)
    return (
      <div className="banner danger">
        <Icon name="alert" />
        {errorText(error)}
        {onRetry && <button type="button" className="btn btn-sm" onClick={onRetry}>Erneut versuchen</button>}
      </div>
    );
  if (loading) return <div className="loading"><span className="spinner" />Wird geladen …</div>;
  return null;
}

export function Empty({ text = "Keine Einträge." }: { text?: string }) {
  return <div className="empty"><Icon name="inbox" size={28} />{text}</div>;
}

export function Table({ head, children, empty, label, tall, dim }: { head: ReactNode; children: ReactNode; empty?: boolean; label?: string; tall?: boolean; dim?: boolean }) {
  return (
    <div className={`table-wrap sec-table${tall ? " tall" : ""}${dim ? " sec-stale" : ""}`}>
      <table aria-label={label}>
        <thead>{head}</thead>
        <tbody>{children}</tbody>
      </table>
      {empty && <Empty />}
    </div>
  );
}

export function Card({ title, icon, aside, children, className }: { title: string; icon: IconName; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`section sec-card${className ? ` ${className}` : ""}`}>
      <div className="section-head">
        <Icon name={icon} size={16} />
        <h3>{title}</h3>
        {aside !== undefined && aside !== null && aside !== false && <span className="aside sec-aside">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/** Umschalter mit gedrückten Knöpfen (z. B. 24 h / 7 Tage / 30 Tage). */
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="sec-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={o.id === value} className={o.id === value ? "on" : ""} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function RefreshButton({ onClick, busy, label = "Neu laden" }: { onClick: () => void; busy?: boolean; label?: string }) {
  return (
    <button type="button" className="btn btn-sm" onClick={onClick} disabled={busy} title={label}>
      <Icon name="refresh" size={14} className={busy ? "sec-spin" : undefined} />
      <span className="sec-hide-sm">{label}</span>
    </button>
  );
}

export function LoadMore({ hasNext, loading, onClick }: { hasNext: boolean; loading: boolean; onClick: () => void }) {
  if (!hasNext) return null;
  return (
    <div className="sec-more">
      <button type="button" className="btn btn-sm" onClick={onClick} disabled={loading}>
        {loading ? <><span className="spinner" />Lädt …</> : "Ältere laden"}
      </button>
    </div>
  );
}

const SEVERITY: Record<string, { text: string; chip: string }> = {
  high: { text: "hoch", chip: "danger" },
  warn: { text: "Warnung", chip: "warn" },
  info: { text: "Info", chip: "" },
};
export const severityText = (s: string) => SEVERITY[s]?.text ?? s;
export const Severity = ({ s }: { s: string }) => <span className={`chip ${SEVERITY[s]?.chip ?? ""}`}>{severityText(s)}</span>;
export const SEVERITIES: { id: SeverityLevel; label: string }[] = [
  { id: "high", label: "hoch" },
  { id: "warn", label: "Warnung" },
  { id: "info", label: "Info" },
];

export function statusClass(status: number): StatusClass | null {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return null;
}
const STATUS_CHIP: Record<StatusClass, string> = { "2xx": "ok", "3xx": "petrol", "4xx": "warn", "5xx": "danger" };
export function StatusChip({ status }: { status: number }) {
  const cls = statusClass(status);
  return <span className={`chip sec-status ${cls ? STATUS_CHIP[cls] : ""}`}>{status}</span>;
}

const DEVICE_STATUS: Record<string, { text: string; chip: string }> = {
  pending: { text: "wartet", chip: "warn" },
  approved: { text: "freigegeben", chip: "ok" },
  rejected: { text: "abgelehnt", chip: "" },
  blocked: { text: "gesperrt", chip: "danger" },
};
export const DeviceStatus = ({ s }: { s: string }) => <span className={`chip ${DEVICE_STATUS[s]?.chip ?? ""}`}>{DEVICE_STATUS[s]?.text ?? s}</span>;

/** Kurze deutsche Namen der Ereignisarten; Unbekanntes erscheint roh. */
const KIND_TEXT: Record<string, string> = {
  "login.ok": "Anmeldung",
  "login.failed": "Anmeldung fehlgeschlagen",
  "login.new_country": "Anmeldung aus neuem Land",
  "login.superadmin": "Anmeldung Superadmin",
  logout: "Abmeldung",
  "account.locked": "Konto vorübergehend gesperrt",
  "reauth.ok": "Passkey bestätigt",
  "reauth.failed": "Passkey-Bestätigung fehlgeschlagen",
  "device.pending": "Neues Gerät wartet",
  "device.approved": "Gerät freigegeben",
  "device.foreign_user": "Gerät einer anderen Person",
  "invite.created": "Einladung erstellt",
  "invite.used": "Einladung verwendet",
  "user.activated": "Konto aktiviert",
  "user.deactivated": "Konto deaktiviert",
  "user.deleted": "Konto gelöscht",
  "session.ended_by_admin": "Sitzung beendet",
  "access.forbidden": "Zugriff verweigert",
  "access.bulk": "Viele Karten geöffnet",
  "board.manual_moves": "Viel von Hand verschoben",
  "passkey.counter_regression": "Passkey möglicherweise kopiert",
  "recovery.used": "Notfall-Code verwendet",
  "app.signature_invalid": "Ungültige App-Signatur",
  "chain.broken": "Protokoll verändert",
  "settings.secret_changed": "Zugangsdaten geändert",
  "settings.tested": "Verbindung getestet",
  "bexio.auth_started": "Bexio-Verbindung gestartet",
  "bexio.connected": "Bexio verbunden",
  "bexio.auth_denied": "Bexio-Verbindung abgelehnt",
  "bexio.auth_failed": "Bexio-Verbindung fehlgeschlagen",
  "server.start": "Server gestartet",
  "device.bootstrap": "Erstes Gerät eingerichtet",
  "device.blocked": "Gerät gesperrt",
  "device.blocked_attempt": "Gesperrtes Gerät abgewiesen",
  "envelope.replay": "Wiederholte Anfrage abgewiesen",
  "invite.revoked": "Einladung widerrufen",
  "user.role_changed": "Rolle geändert",
  "scan.suspected": "Viele abgelehnte Anfragen",
  "connections.retention": "Alte Verbindungen gelöscht",
  "board.neuaufbau": "Board aus den Quellen neu aufgebaut",
  "settings.changed": "Einstellungen geändert",
  "rate.limited": "Zu viele Anfragen",
  "envelope.invalid": "Ungültige Anfrage",
  "stream.invalid_ticket": "Live-Verbindung abgewiesen",
  "bexio.callback_invalid": "Ungültiger Bexio-Rückruf",
  "host.datei": "Geschützte Datei",
  "host.anmeldung": "Anmeldung am Server",
  "host.befehl": "Root-Befehl",
  "host.docker": "Docker benutzt",
  "host.ueberwachung": "Überwachung geändert",
  "host.stumm": "Überwachung stumm",
  "host.wieder_da": "Überwachung wieder aktiv",
  "host.flut": "Sehr viele Server-Ereignisse",
};
export const kindLabel = (kind: string) => KIND_TEXT[kind] ?? kind;

export function Kind({ kind }: { kind: string }) {
  const label = KIND_TEXT[kind];
  return (
    <span className="sec-kind">
      <span>{label ?? kind}</span>
      {label && <code>{kind}</code>}
    </span>
  );
}

/** Balkenliste: Name, dünner Balken im Verhältnis zum grössten Wert, Zahl. */
export function MeterList({ rows, label }: { rows: { key: string; name: ReactNode; value: number; note?: ReactNode }[]; label: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <p className="muted sec-none">Keine Einträge.</p>;
  return (
    <ul className="sec-meters" aria-label={label}>
      {rows.map((r) => (
        <li key={r.key}>
          <span className="sec-meter-name">{r.name}</span>
          <span className="sec-meter-value">
            {fmtNum(r.value)}
            {r.note && <small>{r.note}</small>}
          </span>
          <span className="sec-meter-track" aria-hidden="true">
            <span style={{ width: `${Math.max(1.5, (r.value / max) * 100)}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/* ---------- CSV ---------- */

export type CsvCell = string | number | boolean | null | undefined;

/**
 * Eine Zelle: Texte, die mit = + - @ (oder Tab/Zeilenumbruch) beginnen, bekommen ein ' davor, damit
 * Excel und Co. sie nicht als Formel ausführen. Danach übliches Quoting.
 */
export function csvCell(value: CsvCell) {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r\n＝＋－＠]/.test(s)) s = `'${s}`;
  return /[";,\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(head: string[], rows: CsvCell[][]) {
  return [head, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n");
}

/** Lädt die Zeilen als CSV herunter (nur im Browser erzeugt, nichts verlässt das Gerät). */
export function downloadCsv(name: string, head: string[], rows: CsvCell[][]) {
  const blob = new Blob(["﻿", toCsv(head, rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function CsvButton({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn-sm" onClick={onClick} disabled={disabled} title="Geladene Zeilen als CSV">
      <Icon name="download" size={14} />
      CSV
    </button>
  );
}

/* ---------- Hilfen ---------- */

/** Breite eines Elements, folgt Grössenänderungen. */
export function useWidth<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([entry]) => entry && setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, width] as const;
}

/** Fokus beim Öffnen ins Panel, beim Schliessen zurück zum auslösenden Element. */
export function useFocusReturn<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus();
    return () => before?.focus();
  }, []);
  return ref;
}

export function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}
