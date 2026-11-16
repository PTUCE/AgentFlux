/**
 * Automatische Erinnerung an eine Interessentin. Empfänger ist immer die Adresse der Karte,
 * Betreff und Text kommen aus den Einstellungen (Platzhalter {vorname}, {name}, {link}, {termin}). Über diese
 * Funktion lässt sich keine beliebige Mail an beliebige Adressen schicken; aufgerufen wird sie nur vom Versand der
 * Erinnerungen (sync/reminders.ts). Versand über den Mailversand (Einstellungen → Mailversand), mail/smtp.ts.
 */
import { z } from "zod";
import type { Db } from "../db.ts";
import { MailError, readReminderAccount, sendTextMail } from "./smtp.ts";

export { MailError };

export interface TemplateValues {
  vorname: string;
  name: string;
  link: string;
  termin: string;
}

/** Ersetzt die bekannten Platzhalter; andere geschweifte Klammern bleiben, wie sie sind. */
export function fillTemplate(template: string, values: TemplateValues): string {
  return template.replace(/\{(vorname|name|link|termin)\}/g, (_, key: keyof TemplateValues) => values[key]);
}

/** Vorname aus dem Namen der Karte: das erste Wort, ausser der Name ist eine Adresse oder leer. */
export function firstName(name: string | null | undefined): string {
  const n = (name ?? "").trim();
  if (!n || n.includes("@")) return "";
  return n.split(/\s+/)[0]!;
}

/**
 * Name für die Platzhalter, nur wenn er wie ein Name aussieht: Buchstaben, Leerzeichen, Bindestrich, Apostroph, Punkt,
 * höchstens 60 Zeichen. Der Name stammt aus dem Kontaktformular; so lässt sich über ein gefälschtes Formular kein
 * Link oder Werbetext in eine Erinnerung schmuggeln.
 */
export function safeName(name: string | null | undefined): string {
  const n = (name ?? "").trim().replace(/\s+/g, " ");
  return n.length <= 60 && /^[\p{L}][\p{L}\p{M} .'’-]*$/u.test(n) && !/\.\S/.test(n) ? n : "";
}

/** Die Werte für die Platzhalter einer Karte. */
export function templateValues(input: { name: string | null; termin: string | null; link: string }): TemplateValues {
  const name = safeName(input.name);
  return { vorname: firstName(name), name, link: input.link, termin: input.termin ?? "vereinbarten Termin" };
}

const address = z.string().email().max(200);

/** Schickt eine Erinnerung an die Adresse der Karte. Wirft MailError (ohne Zugangsdaten im Text). */
export async function sendReminderMail(
  db: Db,
  fieldKey: CryptoKey,
  input: { to: string; name: string | null; termin: string | null; link: string; subject: string; text: string; test?: boolean },
): Promise<void> {
  if (!address.safeParse(input.to).success || /[\s,;<>"]/.test(input.to)) throw new MailError(input.test ? "Die Adresse für Testmails ist ungültig." : "Die Adresse der Karte ist ungültig.");
  // test: an die Testadresse aus den Einstellungen, auch bei ausgeschalteten Erinnerungen (sync/reminders.sendTestReminder)
  const account = await readReminderAccount(db, fieldKey, { test: input.test === true });
  const values = templateValues(input);
  const subject = fillTemplate(input.subject, values).replace(/[\r\n]+/g, " ").slice(0, 200);
  // Wie von Hand geschrieben: nur Betreff und Text aus den Einstellungen
  await sendTextMail(account, { to: input.to, subject, text: fillTemplate(input.text, values) });
}
