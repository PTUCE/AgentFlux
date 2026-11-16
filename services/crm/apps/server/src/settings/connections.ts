/**
 * Verbindungstests für die Einstellungen. Sie melden nur Erfolg, Anzahl Mails oder den Namen
 * des Calendly-Kontos, nie Inhalte und nie Zugangsdaten.
 *
 * Schutz gegen Missbrauch als Netzwerk-Scanner: Rechnernamen müssen auf öffentliche Adressen
 * zeigen. Verbunden wird mit der geprüften Adresse; das Zertifikat wird gegen den Namen geprüft.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Db } from "../db.ts";
import { readSection, type Section } from "./store.ts";
import { getJson } from "../integrations/readonly.ts";
import { bexioGet } from "../integrations/bexio.ts";
import { OAuthError } from "../integrations/oauth.ts";
import { zoomCheck, ZoomError } from "../integrations/zoom.ts";

export interface TestResult {
  ok: boolean;
  message: string;
}

const TIMEOUT_MS = 15_000;

function ipv4Private(ip: string) {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Private(ip);
  const v6 = ip.toLowerCase();
  if (v6 === "::1" || v6 === "::") return true;
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]!);
  return /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff");
}

/** Löst den Namen auf und liefert eine öffentliche Adresse, sonst einen Fehler. */
export async function resolvePublic(host: string): Promise<string> {
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error("Rechner nicht gefunden. Ist der Name richtig geschrieben?");
  }
  if (addresses.length === 0) throw new Error("Rechner nicht gefunden.");
  if (addresses.some((a) => isPrivateAddress(a.address))) throw new Error("Dieser Rechner zeigt auf ein internes Netz. Das ist nicht erlaubt.");
  return addresses[0]!.address;
}

function friendly(err: unknown): string {
  const e = err as { code?: string; authenticationFailed?: boolean; responseCode?: number; message?: string };
  if (e?.authenticationFailed || e?.code === "EAUTH" || e?.responseCode === 535) return "Anmeldung abgelehnt: Benutzername oder Passwort stimmt nicht.";
  if (e?.code === "ETIMEDOUT" || e?.code === "ETIMEOUT" || e?.code === "ECONNECTION" || e?.code === "UND_ERR_CONNECT_TIMEOUT") return "Keine Antwort vom Server. Rechnername und Port prüfen.";
  if (e?.code === "ECONNREFUSED") return "Verbindung abgelehnt. Stimmt der Port?";
  if (e?.code === "ENOTFOUND" || e?.code === "EDNS") return "Rechner nicht gefunden.";
  if (e?.code === "ESOCKET" || /certificate|self.signed|TLS|SSL/i.test(e?.message ?? "")) return "Keine sichere Verbindung möglich (Zertifikat oder Verschlüsselung).";
  if (err instanceof Error && /^(Rechner|Dieser Rechner|Keine|Bitte)/.test(err.message)) return err.message;
  return "Verbindung fehlgeschlagen.";
}

async function testImap(db: Db, fieldKey: CryptoKey): Promise<TestResult> {
  const { values, secrets } = await readSection(db, fieldKey, "imap");
  if (!values.host || !values.user || !secrets.password) return { ok: false, message: "Bitte Server, Benutzername und Passwort eintragen." };
  const address = await resolvePublic(values.host);
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: address,
    servername: values.host,
    port: values.port,
    secure: values.port === 993,
    doSTARTTLS: values.port === 993 ? undefined : true,
    auth: { user: values.user, pass: secrets.password },
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    logger: false,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS * 2,
  } as ConstructorParameters<typeof ImapFlow>[0]);
  try {
    await client.connect();
    // Ordnerliste (LIST, nur lesend): hilft, den Ordner „Gesendet“ richtig einzutragen
    const folders = ((await client.list().catch(() => [])) as { path: string; specialUse?: string }[]).filter((f) => typeof f.path === "string");
    const sentGuess = folders.find((f) => f.specialUse === "\\Sent")?.path;
    const names = folders.map((f) => `„${f.path}“`).slice(0, 15).join(", ");
    const parts: string[] = [];
    for (const [label, folder] of [["Posteingang", values.inboxFolder], ["Gesendet", values.sentFolder]] as const) {
      if (!folder) continue;
      try {
        const status = await client.status(folder, { messages: true });
        if (!status) throw new Error("kein Ordner");
        parts.push(`${label} „${folder}“: ${status.messages ?? 0} Mails`);
      } catch {
        return { ok: false, message: `Angemeldet, aber den Ordner „${folder}“ gibt es nicht.${names ? ` Vorhanden: ${names}.` : ""}` };
      }
    }
    const hint = !values.sentFolder ? (sentGuess ? ` Ordner für Gesendet ist nicht eingetragen; auf dem Server heisst er „${sentGuess}“.` : " Ordner für Gesendet ist nicht eingetragen.") : "";
    return { ok: true, message: `Angemeldet. ${parts.join(", ")}.${hint}` };
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function testSmtp(db: Db, fieldKey: CryptoKey): Promise<TestResult> {
  const { values, secrets } = await readSection(db, fieldKey, "smtp");
  if (!values.host || !values.user || !secrets.password) return { ok: false, message: "Bitte Server, Benutzername und Passwort eintragen." };
  const address = await resolvePublic(values.host);
  const nodemailer = await import("nodemailer");
  const transport = nodemailer.createTransport({
    host: address,
    port: values.port,
    secure: values.port === 465,
    requireTLS: values.port !== 465,
    auth: { user: values.user, pass: secrets.password },
    tls: { servername: values.host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS * 2,
  });
  try {
    await transport.verify();
    return { ok: true, message: "Anmeldung am Mailserver erfolgreich." };
  } finally {
    transport.close();
  }
}

async function testCalendly(db: Db, fieldKey: CryptoKey): Promise<TestResult> {
  const { secrets } = await readSection(db, fieldKey, "calendly");
  if (!secrets.token) return { ok: false, message: "Bitte den Zugangsschlüssel (Personal Access Token) eintragen." };
  const res = await getJson<{ resource?: { name?: string } }>("https://api.calendly.com/users/me", secrets.token, TIMEOUT_MS);
  const missing = (res.error as { required_scopes?: string[] } | undefined)?.required_scopes;
  if (res.status === 403 && missing?.length) return { ok: false, message: `Dem Zugangsschlüssel fehlt die Berechtigung ${missing.join(", ")}. In Calendly einen neuen Token mit users:read, scheduled_events:read und event_types:read erstellen.` };
  if (res.status === 401 || res.status === 403) return { ok: false, message: "Calendly lehnt den Zugangsschlüssel ab (ungültig oder widerrufen)." };
  if (!res.data) return { ok: false, message: `Calendly antwortet mit Fehler ${res.status}.` };
  return { ok: true, message: `Verbunden mit dem Calendly-Konto „${res.data.resource?.name ?? "unbekannt"}“.` };
}

async function testBexio(db: Db, fieldKey: CryptoKey): Promise<TestResult> {
  const { values, secrets } = await readSection(db, fieldKey, "bexio");
  if (!values.clientId || !secrets.clientSecret) return { ok: false, message: "Bitte Client-ID und Client Secret eintragen." };
  try {
    const res = await bexioGet<{ name?: string }[]>(db, fieldKey, "/2.0/company_profile");
    if (res.status === 401 || res.status === 403) return { ok: false, message: "Bexio verweigert den Zugriff. Bitte neu verbinden." };
    if (!res.data) return { ok: false, message: `Bexio antwortet mit Fehler ${res.status}.` };
    return { ok: true, message: `Verbunden mit der Bexio-Firma „${res.data[0]?.name ?? "unbekannt"}“.` };
  } catch (err) {
    if (err instanceof OAuthError) return { ok: false, message: err.message };
    throw err;
  }
}

async function testZoom(db: Db, fieldKey: CryptoKey): Promise<TestResult> {
  const { values, secrets } = await readSection(db, fieldKey, "zoom");
  if (!values.accountId || !values.clientId || !secrets.clientSecret) return { ok: false, message: "Bitte Account-ID, Client-ID und Client Secret eintragen." };
  try {
    const r = await zoomCheck(db, fieldKey);
    return { ok: true, message: r };
  } catch (err) {
    if (err instanceof OAuthError || err instanceof ZoomError) return { ok: false, message: err.message };
    throw err;
  }
}

export async function testConnection(db: Db, fieldKey: CryptoKey, section: Section): Promise<TestResult> {
  try {
    if (section === "imap") return await testImap(db, fieldKey);
    if (section === "smtp") return await testSmtp(db, fieldKey);
    if (section === "calendly") return await testCalendly(db, fieldKey);
    if (section === "bexio") return await testBexio(db, fieldKey);
    if (section === "zoom") return await testZoom(db, fieldKey);
    return { ok: false, message: "Für diesen Abschnitt gibt es keinen Verbindungstest." };
  } catch (err) {
    return { ok: false, message: friendly(err) };
  }
}
