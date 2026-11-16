import type { MailInput, Parsed } from "./types.ts";
import { isOwnAddress, normEmail, ownText, parseAddress, stripReplyPrefix } from "./text.ts";

export const OFFER_ATT = /angebote?\s*\d*\.pdf|programme\.pdf|coaching-angebote/i;
export const OFFER_SUBJ = /Coaching-Programm(e)?\b|Coachingprogramm|meine (Coaching-)?Angebote|mein Angebot|Zusammenfassung & Angebot|Möglichkeiten im Coaching|Coaching-Angebote|meine Programme/i;
export const WIN_SUBJ = /gebuchte[sn]? Coaching|Einzahlungsschein|Coaching(?:-?Programm)?[-–— :]+(neue )?Terminvorschl|Ihr Coaching beginnt|\bRechnung\b|\bVertrag und\b|Vertragsunterlagen|Buchungslink für (Ihre|deine) Coaching/i;
export const WIN_TEXT = /(im Anhang|anbei|beiliegend)[^.]{0,80}Einzahlungsschein|Einzahlungsschein[^.]{0,60}(im Anhang|anbei|beiliegend)|(Ihr|dein) gebuchtes Coaching/i;
export const WIN_ATT = /fragebogen|einzahlungsschein|^re-?\d+\.pdf$/i;
export const INVITE_SUBJ = /\b(Ihre|Deine|Ihr|Dein) (Kontakt)?anfrage\b|Einladung zum (unverbindlichen )?Kennenlerngespräch|Erstgespräch schon gebucht/i;

/**
 * Einzahlungsschein für eine weitere Rate einer Person (nicht die erste): „nächste Teilzahlung“, „zweite Rate“,
 * „Offene Ratenzahlung“, „Teilzahlungsbeträge“. Die erste Rate („Einzahlungsschein für die erste Rate“) gehört zum Kauf.
 */
export const INSTALLMENT =
  /\b(?:zweite|dritte|vierte|fünfte|sechste|nächste|weitere|letzte|offene|ausstehende)[nrs]?\s+(?:Teilzahlung|Rate|Ratenzahlung|Einzahlungsschein)|\bTeilzahlungsbeträge\b|\bRest(?:zahlung|betrag)\b|\b[2-6]\.\s*(?:Teilzahlung|Rate)\b/i;

/** Rechnungsnummer aus dem Dateinamen eines Einzahlungsscheins. */
export function invoiceNumberFromFilename(name: string): string | null {
  const n = name.trim();
  if (/fragebogen|angebot|programme/i.test(n) || !/\.pdf$/i.test(n)) return null;
  // „634 A. Muster.pdf“: Nummer, Initiale mit Punkt, Nachname (nicht „10 Tipps.pdf“)
  const m = n.match(/^(\d{2,8})\s+[A-ZÄÖÜ][a-zäöü]?\.(?:-[A-ZÄÖÜ]\.)?\s*[A-Za-zÄÖÜäöüßé]/) ?? n.match(/^re-?(\d{2,8})\.pdf$/i) ?? n.match(/rechnung[\s_-]*(?:nr\.?\s*)?(?:re-?)?(\d{2,8})/i);
  return m ? m[1]!.replace(/^0+/, "") : null;
}

/** Vereinheitlichter Namensschlüssel „a|muster“ aus Initiale und Nachname (ohne Akzente, klein). */
export function nameKey(initial: string, surname: string): string {
  const clean = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z\- ]/g, " ").replace(/\s+/g, " ").trim();
  return `${clean(initial).slice(0, 1)}|${clean(surname)}`;
}

/** Initiale und Nachname aus dem Dateinamen eines Einzahlungsscheins („A. Muster.pdf“, „A. von Muster 2.pdf“). */
export function slipNameFromFilename(name: string): string | null {
  const n = name.trim();
  if (/fragebogen|angebot|programme|rechnung|einzahlungsschein/i.test(n) || !/\.pdf$/i.test(n)) return null;
  const m = n.match(/^(?:\d+\s+)?([A-ZÄÖÜ])[a-zäöü]?\.?(?:-[A-ZÄÖÜ]\.)?\s+([A-Za-zÄÖÜäöüßé][A-Za-zÄÖÜäöüßé\- ]*?)(?:\s+\d+)?\.pdf$/);
  return m ? nameKey(m[1]!, m[2]!) : null;
}

const PROGRAMS: [RegExp, string][] = [
  [/Standard[- ]Mentoring[- ]Intensiv/i, "Standard-Mentoring Intensiv"],
  [/Standard[- ]Mentoring/i, "Standard-Mentoring"],
  [/Premium[- ]Coaching/i, "Premium Coaching"],
  [/Einzelsitzung/i, "Einzelsitzung"],
];

export function programFromText(text: string): string | null {
  for (const [re, name] of PROGRAMS) if (re.test(text)) return name;
  return null;
}

/** Empfängeradresse aus „Name <adresse>“ oder einer blossen Adresse (nie eine Adresse aus dem Anzeigenamen). */
function recipientAddress(raw: string): string | null {
  return parseAddress(raw).email ?? (raw.includes("<") ? null : normEmail(raw));
}

export function recipients(mail: MailInput): string[] {
  return [...new Set([...mail.to, ...mail.cc].map(recipientAddress).filter((a): a is string => Boolean(a) && !isOwnAddress(a!)))];
}

export function parseGesendet(mail: MailInput): Parsed {
  const to = recipients(mail);
  const subj = stripReplyPrefix(mail.subject);
  const own = ownText(mail.text);
  const att = mail.attachments;
  if (att.some((a) => OFFER_ATT.test(a))) return { kind: "angebot", to, via: "anhang" };
  const invoiceNumbers = [...new Set(att.map(invoiceNumberFromFilename).filter((n): n is string => Boolean(n)))];
  const program = programFromText(own);
  const isWin = (via: "betreff" | "anhang" | "text") => {
    const slipNames = [...new Set(att.map(slipNameFromFilename).filter((n): n is string => Boolean(n)))];
    return { kind: "zusage" as const, to, via, invoiceNumbers, slipNames, program, installment: INSTALLMENT.test(`${subj} ${own.replace(/\s+/g, " ")}`) };
  };
  // Eine Antwort („AW: Frage zur Rechnung“) zählt nur mit Anhang oder Text als Zusage, nicht allein über den Betreff.
  const reply = /^\s*(re|aw|antw)\s*:/i.test(mail.subject);
  // Terminvorschläge für das Coaching-Programm sind kein Angebot
  const offerSubj = OFFER_SUBJ.test(subj) && !/Terminvorschl/i.test(subj);
  if (WIN_SUBJ.test(subj) && !offerSubj && !reply) return isWin("betreff");
  if (att.some((a) => WIN_ATT.test(a)) || invoiceNumbers.length > 0) return isWin("anhang");
  if (WIN_TEXT.test(own)) return isWin("text");
  if (offerSubj && !/^\s*(re|aw)\s*:/i.test(mail.subject)) return { kind: "angebot", to, via: "betreff" };
  if (INVITE_SUBJ.test(subj)) return { kind: "einladung", to };
  return { kind: "gesendet", to };
}
