/**
 * Einzige Stelle, an der das Tool Mails verschickt (abgesichert durch integrations/readonly.test.ts). Benutzt nur von
 * mail/invitation.ts (Einladungslink an die Adresse der Einladung), mail/alerts.ts (Sicherheitswarnungen an die
 * Superadmins) und mail/reminders.ts (Erinnerung an die Adresse einer Karte, Text aus den Einstellungen, über
 * denselben Mailversand). Alle drei
 * bauen Empfänger und Text selbst; hier gibt es keinen Weg, beliebige Mails zu schicken, ausser über diese drei.
 *
 * - Zugangsdaten aus den Einstellungen (Abschnitt smtp, Passwort verschlüsselt); auch die Erinnerungen gehen darüber.
 * - Der Rechnername muss auf eine öffentliche Adresse zeigen; verbunden wird mit der geprüften Adresse, das
 *   Zertifikat wird gegen den Namen geprüft (TLS ab 1.2, STARTTLS Pflicht ausser Port 465).
 * - In Tests geht ohne Attrappe (setTransportFactoryForTests) nie eine Mail hinaus.
 */
import type { Db } from "../db.ts";
import { readSection, readValues } from "../settings/store.ts";
import { resolvePublic } from "../settings/connections.ts";

const TIMEOUT_MS = 15_000;

/**
 * Fehler beim Versand, ohne Zugangsdaten im Text.
 * - kind „setup“: nicht eingerichtet, ausgeschaltet, Rechner nicht erlaubt (nichts verschickt);
 *   „server“: Verbindung, Anmeldung, Absender oder Inhalt abgelehnt bzw. vorübergehend gesperrt (nichts verschickt,
 *   trifft jede weitere Mail genauso); „recipient“: nur diese Empfängeradresse abgelehnt (nichts verschickt);
 *   „unclear“: keine Antwort mehr, nachdem der Server die Mail vielleicht schon angenommen hatte.
 */
export class MailError extends Error {
  constructor(
    message: string,
    public readonly kind: "setup" | "server" | "recipient" | "unclear" = "setup",
  ) {
    super(message);
  }
}

/** Ordnet einen Fehler von nodemailer ein: Wurde sicher nichts verschickt, und trifft es auch die nächste Mail? */
function failureKind(err: unknown): MailError["kind"] {
  const e = (err ?? {}) as { code?: string; command?: string; responseCode?: number };
  if (e.command === "RCPT TO" || e.code === "EENVELOPE") return "recipient";
  if (typeof e.responseCode === "number") return "server";
  if (["ECONNECTION", "EDNS", "ECONNREFUSED", "EAUTH", "ETLS", "ECONFIG"].includes(e.code ?? "") || e.command === "CONN") return "server";
  return "unclear";
}

export interface Transport {
  sendMail(message: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export type TransportFactory = (options: Record<string, unknown>) => Promise<Transport>;

let testFactory: TransportFactory | null = null;

async function createTransport(options: Record<string, unknown>): Promise<Transport> {
  if (testFactory) return testFactory(options);
  // Doppelte Sicherung: In Tests nie ein echter Versand, auch wenn eine Attrappe vergessen ging.
  if (process.env.VITEST || process.env.NODE_ENV === "test") throw new MailError("Im Test wird ohne Attrappe keine Mail verschickt.");
  const nodemailer = await import("nodemailer");
  return nodemailer.createTransport(options) as unknown as Transport;
}

/** Nur für Tests: Versand durch eine Attrappe ersetzen, damit nie eine echte Mail hinausgeht. */
export function setTransportFactoryForTests(factory: TransportFactory) {
  testFactory = factory;
}

export interface SmtpAccount {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  fromName?: string;
  /** Antworten gehen an diese Adresse (fehlt: an den Absender). */
  replyTo?: string;
  /** Empfängerliste aus den Einstellungen (Text, durch Komma, Strichpunkt oder Leerzeichen getrennt). */
  recipients: string;
}

/**
 * Mailkonto aus den Einstellungen. Wirft MailError mit einem verständlichen Text, wenn der Versand ausgeschaltet
 * oder nicht vollständig eingerichtet ist.
 */
export async function readSmtpAccount(db: Db, fieldKey: CryptoKey): Promise<SmtpAccount> {
  const { values, secrets } = await readSection(db, fieldKey, "smtp");
  if (!values.enabled) throw new MailError("Der Mailversand ist ausgeschaltet (Einstellungen → Mailversand).");
  if (!values.host || !values.user || !secrets.password) throw new MailError("Der Mailversand ist nicht eingerichtet (Einstellungen → Mailversand).");
  return { host: values.host, port: values.port, user: values.user, password: secrets.password, from: values.from || values.user, fromName: values.fromName || undefined, recipients: values.recipients };
}

export async function readReminderAccount(db: Db, fieldKey: CryptoKey, opts: { test?: boolean } = {}): Promise<SmtpAccount> {
  const reminders = await readValues(db, "erinnerung");
  // Eine Testmail geht auch bei ausgeschalteten Erinnerungen (vor dem Einschalten anschauen)
  if (!reminders.enabled && !opts.test) throw new MailError("Die Erinnerungen sind ausgeschaltet (Einstellungen → Erinnerungen).");
  const account = await readSmtpAccount(db, fieldKey);
  return { ...account, fromName: account.fromName ?? "AgentFlux", recipients: "" };
}

export async function sendTextMail(account: SmtpAccount, message: { to: string | string[]; subject: string; text: string; priority?: "high" | "normal" }): Promise<void> {
  let address: string;
  try {
    address = await resolvePublic(account.host);
  } catch (err) {
    throw new MailError(`Mailserver: ${err instanceof Error ? err.message : "nicht erreichbar"}`);
  }
  const transport = await createTransport({
    host: address,
    port: account.port,
    secure: account.port === 465,
    requireTLS: account.port !== 465,
    auth: { user: account.user, pass: account.password },
    tls: { servername: account.host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS * 2,
  });
  try {
    await transport.sendMail({
      from: { name: account.fromName ?? "AgentFlux CRM", address: account.from },
      ...(account.replyTo ? { replyTo: account.replyTo } : {}),
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.priority === "high" ? { priority: "high" } : {}),
      xMailer: false,
    });
  } catch (err) {
    const kind = failureKind(err);
    const code = err instanceof Error && "responseCode" in err ? ` (${String((err as { responseCode?: unknown }).responseCode)})` : "";
    throw new MailError(kind === "unclear" ? "Der Mailserver hat nicht mehr geantwortet; unklar, ob die Mail angekommen ist." : `Der Mailserver hat die Mail nicht angenommen${code}.`, kind);
  } finally {
    transport.close();
  }
}
