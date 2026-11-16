/**
 * Sicherheitswarnungen per Mail. Notifier für das Sicherheitsprotokoll: Jede Warnung, die per
 * Mail gehen soll (ALERTS mit mail: true in security/securityLog.ts; die übrigen stehen nur in der
 * Sicherheitszentrale), kommt in eine Warteschlange; verschickt wird je Sammlung EINE reine Textmail.
 *
 * - Sammeln: 20 Sekunden nach der ersten Warnung, sofort ab 50 wartenden. Wurden in der letzten Stunde mehr als
 *   10 Mails verschickt, kommen die Mails höchstens alle 5 Minuten, bis es wieder ruhiger ist. Eine Mail enthält
 *   immer alles, was seit der letzten gewartet hat: Es geht nie eine Warnung verloren (Grund: eine Flut harmloser
 *   Warnungen darf echte Warnungen bei einem Angriff nicht zum Schweigen bringen).
 * - Empfänger: Liste aus den Einstellungen (Mailversand → Empfänger), sonst alle aktiven Superadmins.
 * - Nur wenn der Mailversand eingeschaltet und eingerichtet ist; sonst nur ein Hinweis auf der Konsole.
 * - Inhalt: Zeit, Stufe, Titel und nur unbedenkliche Angaben (Art, Adresse, Land, Name des Kontos; bei Ereignissen
 *   vom Server Pfade, Programm, geschwärzte Befehlszeile, Linux-Benutzer). Nie Kundendaten, Tokens, Links mit
 *   Tokens oder Zugangsdaten. Am Ende der Link zur Sicherheitszentrale.
 * - Ein Fehler beim Versand wirft nie in record() hinein: Konsole, Zustand für die Sicherheitszentrale, die
 *   Warnungen kommen zurück in die Warteschlange und werden 5 Minuten später erneut verschickt.
 */
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import type { AlertInfo, Notifier, NotifierStatus, Severity } from "../security/securityLog.ts";
import { cleanText, redactSecrets } from "../security/hostAudit.ts";
import { alertFacts } from "../security/alertFacts.ts";
import { MailError, readSmtpAccount, sendTextMail, type SmtpAccount } from "./smtp.ts";

export const BATCH_DELAY_MS = 20_000;
export const SLOW_DELAY_MS = 5 * 60_000;
export const FLUSH_AT = 50;
/** Mehr als so viele Mails in der letzten Stunde: nur noch alle 5 Minuten eine. */
export const SLOW_AFTER_MAILS = 10;
export const RETRY_MS = 5 * 60_000;
const HOUR_MS = 3600_000;
/** Obergrenze für einen Versand; zusammen mit den 20 Sekunden wartet eine Warnung höchstens 60 Sekunden. */
const SEND_TIMEOUT_MS = 40_000;
/** Notbremse für den Arbeitsspeicher; darüber werden Warnungen nur noch gezählt (und in der Mail genannt). */
const MAX_QUEUE = 20_000;
const MAX_RECIPIENTS = 20;
const MAX_PATHS = 5;

type Timer = unknown;

export interface AlertMailerOptions {
  db: Db;
  fieldKey: CryptoKey;
  origin: string;
  /** Nur für Tests: eigene Uhr und Zeitgeber. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

interface Overflow {
  count: number;
  high: number;
  titles: Map<string, number>;
}

const emptyOverflow = (): Overflow => ({ count: 0, high: 0, titles: new Map() });

// ---------------------------------------------------------------- Text der Mail

const SEVERITY_TEXT: Record<Severity, string> = { high: "hoch", warn: "Warnung", info: "Info" };
const HOST_KIND_TEXT: Record<string, string> = {
  datei: "Datei",
  anmeldung: "Anmeldung",
  befehl: "Befehl",
  docker: "Docker",
  ueberwachung: "Überwachung",
  stumm: "Überwachung stumm",
  flut: "Sehr viele Ereignisse",
  wieder_da: "Überwachung wieder aktiv",
};
const OP_TEXT: Record<string, string> = { lesen: "lesen", schreiben: "schreiben", attribute: "Rechte oder Attribute ändern", ausfuehren: "ausführen" };

const timeFormat = new Intl.DateTimeFormat("de-CH", { dateStyle: "medium", timeStyle: "medium", timeZone: "Europe/Zurich" });

function fmtTime(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : timeFormat.format(d);
}

function str(details: Record<string, unknown>, key: string, max = 200): string | null {
  const v = details[key];
  return typeof v === "string" ? cleanText(v, max) : null;
}

function num(details: Record<string, unknown>, key: string): number | null {
  const v = details[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Zeit des Ereignisses: bei Ereignissen vom Server, wann es dort geschah; sonst, wann das CRM es erfasst hat. */
function eventTime(a: AlertInfo): string {
  const at = a.event.kind.startsWith("host.") ? fmtTime(str(a.event.details, "at", 40)) : null;
  return at ?? fmtTime(a.createdAt) ?? "–";
}

function program(details: Record<string, unknown>): string | null {
  const exe = str(details, "exe", 300);
  const comm = str(details, "comm", 64);
  if (exe && comm && !exe.endsWith(`/${comm}`)) return `${exe} (${comm})`;
  return exe ?? comm;
}

function hostLines(a: AlertInfo): string[] {
  const d = a.event.details;
  const kind = a.event.kind.slice("host.".length);
  const lines: string[] = [];
  const op = str(d, "op", 20);
  lines.push(`Was: ${HOST_KIND_TEXT[kind] ?? kind}${op ? `, ${OP_TEXT[op] ?? op}` : ""}`);
  if (kind === "stumm") {
    lines.push(`Letztes Lebenszeichen: ${fmtTime(str(d, "lastSeenAt", 40)) ?? "noch keines"}`);
    return lines;
  }
  if (kind === "flut") {
    const kinds = d.kinds && typeof d.kinds === "object" && !Array.isArray(d.kinds) ? Object.entries(d.kinds as Record<string, unknown>) : [];
    const parts = kinds
      .filter(([, n]) => typeof n === "number")
      .slice(0, 10)
      .map(([k, n]) => `${HOST_KIND_TEXT[k] ?? cleanText(k, 20)} ${n as number}`);
    lines.push(`Nicht einzeln erfasst: ${num(d, "count") ?? "?"} Ereignisse${parts.length ? ` (${parts.join(", ")})` : ""}`);
    const since = fmtTime(str(d, "since", 40));
    const until = fmtTime(str(d, "until", 40));
    if (since && until) lines.push(`Zeitraum: ${since} bis ${until}`);
    return lines;
  }
  const paths = Array.isArray(d.paths) ? d.paths.map((p) => (typeof p === "string" ? cleanText(p, 300) : null)).filter((p): p is string => p !== null) : [];
  if (paths.length) lines.push(`Pfade: ${paths.slice(0, MAX_PATHS).join(", ")}${paths.length > MAX_PATHS ? ` (+${paths.length - MAX_PATHS})` : ""}`);
  const prog = program(d);
  if (prog) lines.push(`Programm: ${prog}`);
  const cmd = str(d, "cmd", 2000);
  if (cmd) lines.push(`Befehl: ${cleanText(redactSecrets(cmd), 500)}`);
  const detail = str(d, "detail", 1000);
  if (detail) lines.push(`Hinweis: ${cleanText(redactSecrets(detail), 300)}`);
  lines.push(`Person: ${str(d, "user", 64) ?? "Systemdienst"}`);
  if (a.event.ip) lines.push(`IP: ${cleanText(a.event.ip, 64)}`);
  const count = num(d, "count");
  if (count !== null) lines.push(`Anzahl: ${count}`);
  return lines;
}

function appLines(a: AlertInfo, names: ReadonlyMap<string, string>): string[] {
  const lines = [`Ereignis: ${cleanText(a.event.kind, 64) ?? "?"}`];
  const name = a.event.userId ? names.get(a.event.userId) : undefined;
  if (name) lines.push(`Person: ${cleanText(name, 100)}`);
  if (a.event.ip) lines.push(`IP: ${cleanText(a.event.ip, 64)}`);
  if (a.event.country) lines.push(`Land: ${cleanText(a.event.country, 8)}`);
  if (a.event.kind === "board.manual_moves") {
    const byAccount = str(a.event.details, "byAccount", 300);
    const byStage = str(a.event.details, "byStage", 300);
    if (byAccount) lines.push(`Nach Konto: ${byAccount}`);
    if (byStage) lines.push(`Nach Zielspalte: ${byStage}`);
  }
  return lines;
}

/** Anmeldung am Server in einer Zeile: Zeit, Linux-Benutzer, Adresse, Ergebnis. */
function loginLine(a: AlertInfo): string {
  const d = a.event.details;
  const success = d.success;
  const result = success === true ? "ok" : success === false ? "fehlgeschlagen" : "Ergebnis unbekannt";
  const count = num(d, "count");
  return [eventTime(a), str(d, "user", 64) ?? "?", a.event.ip ? cleanText(a.event.ip, 64) : "ohne IP", `${result}${count !== null && count > 1 ? ` (${count}×)` : ""}`].join(" · ");
}

export function alertMailSubject(alerts: readonly Pick<AlertInfo, "severity" | "title">[], overflow: Pick<Overflow, "count" | "high"> = emptyOverflow()): string {
  const n = alerts.length + overflow.count;
  if (n === 1 && alerts.length === 1) return `CRM-Warnung: ${alerts[0]!.title}`;
  const high = alerts.filter((a) => a.severity === "high").length + overflow.high;
  return `CRM: ${n} Warnungen (${high} hoch)`;
}

/** Text der Mail (rein, ohne Zugriff auf Datenbank oder Netz; names = Konto-Kennung → Name). */
export function alertMailText(
  alerts: readonly AlertInfo[],
  options: { origin: string; names?: ReadonlyMap<string, string>; overflow?: Overflow; slow?: boolean },
): string {
  const names = options.names ?? new Map<string, string>();
  const overflow = options.overflow ?? emptyOverflow();
  const total = alerts.length + overflow.count;
  const high = alerts.filter((a) => a.severity === "high").length + overflow.high;
  const out: string[] = [total === 1 ? "Das AgentFlux CRM meldet eine Warnung." : `Das AgentFlux CRM meldet ${total} Warnungen (${high} hoch).`];
  if (options.slow) out.push("Zurzeit gibt es viele Warnungen: Die Mails kommen höchstens alle 5 Minuten, gesammelt.");

  const logins = alerts.filter((a) => a.event.kind === "host.anmeldung");
  for (const a of alerts) {
    if (a.event.kind === "host.anmeldung") continue;
    const why = alertFacts({ kind: a.event.kind, ip: a.event.ip, country: a.event.country, userId: a.event.userId, details: a.event.details, createdAt: a.createdAt instanceof Date ? a.createdAt : new Date(a.createdAt) }, names).why;
    out.push("", `[${SEVERITY_TEXT[a.severity] ?? a.severity}] ${a.title}`, ...(why ? [`Warum: ${why}`] : []), `Zeit: ${eventTime(a)}`, ...(a.event.kind.startsWith("host.") ? hostLines(a) : appLines(a, names)));
  }
  if (logins.length) {
    const failed = logins.filter((a) => a.event.details.success === false).length;
    // Gemeldet werden nur Anmeldungen ohne IP und die erste erfolgreiche von einer Adresse seit 90 Tagen.
    out.push("", `Anmeldungen am Server von einer neuen Adresse oder ohne IP: ${logins.length}${failed ? `, davon ${failed} fehlgeschlagen` : ""}`, ...logins.map(loginLine));
  }
  if (overflow.count) {
    const titles = [...overflow.titles].map(([t, n]) => `${t} (${n})`).join(", ");
    out.push("", `Wegen Überlast nicht einzeln aufgeführt: ${overflow.count} weitere Warnungen: ${titles}.`);
  }
  out.push("", `Sicherheitszentrale: ${options.origin.replace(/\/+$/, "")}/crm/#/sicherheit`, "Diese Mail wurde automatisch vom AgentFlux CRM erzeugt.");
  return out.join("\n");
}

// ---------------------------------------------------------------- Versand

const emailSchema = z.email().max(200);

/** Gültige, eindeutige Adressen (ohne Zeichen, mit denen sich Kopfzeilen einschleusen liessen). */
export function validRecipients(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const e = raw.trim();
    if (!e || /[\r\n\0<>",;\s]/.test(e) || !emailSchema.safeParse(e).success) continue;
    if (seen.has(e.toLowerCase())) continue;
    seen.add(e.toLowerCase());
    out.push(e);
    if (out.length >= MAX_RECIPIENTS) break;
  }
  return out;
}

export class AlertMailer implements Notifier {
  private queue: AlertInfo[] = [];
  private overflow: Overflow = emptyOverflow();
  private firstQueuedAt: number | null = null;
  private timer: Timer | null = null;
  private dueAt: number | null = null;
  private sending: Promise<void> | null = null;
  private sentTimes: number[] = [];
  private lastSentAt: number | null = null;
  private lastError: string | null = null;
  private retryAt: number | null = null;
  private closed = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;

  constructor(private readonly options: AlertMailerOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  /** Nimmt eine Warnung an; wartet nie auf den Versand und wirft nie. */
  async notify(alert: AlertInfo): Promise<void> {
    try {
      if (this.closed) {
        console.warn(`[Warnung ${alert.severity}] ${alert.title} (#${alert.id}), Mail-Warnungen schon beendet`);
        return;
      }
      if (this.queue.length >= MAX_QUEUE) this.addOverflow([alert]);
      else this.queue.push(alert);
      this.firstQueuedAt ??= this.now();
      this.schedule();
    } catch (err) {
      console.error(`Mail-Warnungen: Warnung #${alert.id} nicht angenommen (${err instanceof Error ? err.name : "Fehler"})`);
    }
  }

  status(): NotifierStatus {
    return { enabled: true, lastSentAt: this.lastSentAt === null ? null : new Date(this.lastSentAt).toISOString(), lastError: this.lastError };
  }

  /** Wartende Warnungen (für Tests und die Konsole). */
  get pending(): number {
    return this.queue.length + this.overflow.count;
  }

  /** Mehr als 10 Mails in der letzten Stunde? */
  isSlow(now = this.now()): boolean {
    this.sentTimes = this.sentTimes.filter((t) => now - t < HOUR_MS);
    return this.sentTimes.length > SLOW_AFTER_MAILS;
  }

  /** Wartet, bis ein laufender Versand fertig ist (für Tests). */
  async idle(): Promise<void> {
    while (this.sending) await this.sending;
  }

  /** Beim Herunterfahren: alles Wartende sofort verschicken, höchstens timeoutMs lang. */
  async close(timeoutMs = 8_000): Promise<void> {
    this.closed = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const work = (async () => {
      await this.idle();
      if (this.pending > 0) await this.flush(true);
    })();
    let t: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => (t = setTimeout(resolve, timeoutMs)))]).finally(() => clearTimeout(t));
  }

  /** Zeitpunkt der nächsten Mail. */
  private nextDue(now: number): number {
    const slow = this.isSlow(now);
    let due = (this.firstQueuedAt ?? now) + BATCH_DELAY_MS;
    if (!slow && this.pending >= FLUSH_AT) due = now;
    if (slow && this.lastSentAt !== null) due = Math.max(due, this.lastSentAt + SLOW_DELAY_MS);
    if (this.retryAt !== null) due = Math.max(due, this.retryAt);
    return due;
  }

  private schedule() {
    if (this.closed || this.sending || this.pending === 0) return;
    const now = this.now();
    const due = this.nextDue(now);
    if (this.timer !== null && this.dueAt !== null && this.dueAt <= due) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.dueAt = due;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.dueAt = null;
      void this.flush(false);
    }, Math.max(0, due - now));
  }

  private flush(force: boolean): Promise<void> {
    if (this.sending) return this.sending;
    if (this.pending === 0) return Promise.resolve();
    const now = this.now();
    if (!force && this.nextDue(now) > now) {
      this.schedule();
      return Promise.resolve();
    }
    this.sending = this.sendBatch(now)
      .catch((err) => {
        this.lastError = "Unerwarteter Fehler beim Versand";
        console.error(`Mail-Warnungen: ${err instanceof Error ? err.name : "Fehler"}`);
      })
      .finally(() => {
        this.sending = null;
        this.schedule();
      });
    return this.sending;
  }

  private addOverflow(alerts: readonly AlertInfo[], into: Overflow = this.overflow) {
    for (const a of alerts) {
      into.count++;
      if (a.severity === "high") into.high++;
      into.titles.set(a.title, (into.titles.get(a.title) ?? 0) + 1);
    }
  }

  /** Nach einem Fehler: zurück an den Anfang der Warteschlange (nichts geht verloren). */
  private requeue(batch: AlertInfo[], overflow: Overflow, firstQueuedAt: number | null) {
    const all = batch.concat(this.queue);
    this.queue = all.slice(0, MAX_QUEUE);
    const merged = overflow;
    this.addOverflow(all.slice(MAX_QUEUE), merged);
    merged.count += this.overflow.count;
    merged.high += this.overflow.high;
    for (const [t, n] of this.overflow.titles) merged.titles.set(t, (merged.titles.get(t) ?? 0) + n);
    this.overflow = merged;
    if (firstQueuedAt !== null) this.firstQueuedAt = Math.min(firstQueuedAt, this.firstQueuedAt ?? firstQueuedAt);
  }

  private async recipients(account: SmtpAccount): Promise<string[]> {
    const listed = account.recipients.split(/[,;\s]+/).filter(Boolean);
    if (listed.length) {
      const valid = validRecipients(listed);
      if (valid.length) return valid;
      console.warn("Mail-Warnungen: Empfängerliste ohne gültige Adresse, gehe an die Superadmins");
    }
    const rows = await this.options.db
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(and(eq(schema.users.role, "superadmin"), eq(schema.users.active, true)));
    return validRecipients(rows.map((r) => r.email));
  }

  private async userNames(batch: readonly AlertInfo[]): Promise<Map<string, string>> {
    const ids = [...new Set(batch.map((a) => a.event.userId).filter((id): id is string => typeof id === "string"))].slice(0, 500);
    if (!ids.length) return new Map();
    const rows = await this.options.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, ids));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private async sendBatch(now: number): Promise<void> {
    const batch = this.queue;
    const overflow = this.overflow;
    const firstQueuedAt = this.firstQueuedAt;
    this.queue = [];
    this.overflow = emptyOverflow();
    this.firstQueuedAt = null;
    const count = batch.length + overflow.count;

    let account: SmtpAccount;
    try {
      account = await readSmtpAccount(this.options.db, this.options.fieldKey);
    } catch (err) {
      if (err instanceof MailError) {
        // Ausgeschaltet oder nicht eingerichtet: nur Hinweis, die Warnungen stehen in der Sicherheitszentrale.
        console.warn(`Mail-Warnungen: ${count} nicht verschickt. ${err.message}`);
        return;
      }
      this.fail("Einstellungen für den Mailversand nicht lesbar", batch, overflow, firstQueuedAt);
      return;
    }

    let text: string;
    let to: string[];
    try {
      to = await this.recipients(account);
      text = alertMailText(batch, { origin: this.options.origin, names: await this.userNames(batch), overflow, slow: this.isSlow(now) });
    } catch {
      this.fail("Empfänger oder Namen nicht lesbar", batch, overflow, firstQueuedAt);
      return;
    }
    if (!to.length) {
      this.lastError = "Keine Empfänger: weder eine gültige Adresse in den Einstellungen noch ein aktiver Superadmin";
      console.warn(`Mail-Warnungen: ${count} nicht verschickt. ${this.lastError}`);
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        sendTextMail(account, { to, subject: alertMailSubject(batch, overflow), text, priority: batch.some((a) => a.severity === "high") || overflow.high > 0 ? "high" : "normal" }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new MailError("Der Mailserver antwortet nicht.")), SEND_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      const sentAt = this.now();
      this.sentTimes.push(sentAt);
      if (this.sentTimes.length > 1000) this.sentTimes = this.sentTimes.slice(-1000);
      this.lastSentAt = sentAt;
      this.lastError = null;
      this.retryAt = null;
    } catch (err) {
      this.fail(err instanceof MailError ? err.message : "Versand fehlgeschlagen", batch, overflow, firstQueuedAt);
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(message: string, batch: AlertInfo[], overflow: Overflow, firstQueuedAt: number | null) {
    this.lastError = message;
    this.retryAt = this.now() + RETRY_MS;
    this.requeue(batch, overflow, firstQueuedAt);
    console.error(`Mail-Warnungen: ${message}. ${batch.length + overflow.count} Warnungen werden in 5 Minuten erneut verschickt.`);
  }
}
