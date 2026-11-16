import { isOutgoing, isWebsite } from "./domains.ts";
/** Hilfsfunktionen für Mailtexte: HTML zu Text, Adressen, Telefonnummern, Schweizer Zeit. */

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", quot: '"', lt: "<", gt: ">", apos: "'", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bdquo: "„", hellip: "…" };

/** Zeichen aus einer Zahl; ungültige Werte (zu gross, keine Zahl, Ersatzzeichen) werfen nicht, sondern bleiben stehen. */
function codePoint(n: number, original: string): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : original;
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]{1,8}|[a-zA-Z]{1,10});/g, (m, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) return codePoint(parseInt(code.slice(2), 16), m);
    if (code.startsWith("#")) return codePoint(/^#\d+$/.test(code) ? parseInt(code.slice(1), 10) : Number.NaN, m);
    return ENTITIES[code] ?? m;
  });
}

/** Entfernt style-, head-, script- und title-Blöcke in einem Durchgang (linear, auch bei offenen Tags). */
function stripBlocks(html: string): string {
  const lower = html.toLowerCase();
  const open = /<(style|head|script|title)\b[^<>]*>/gi;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(html))) {
    out += html.slice(pos, m.index);
    const close = lower.indexOf(`</${m[1]!.toLowerCase()}`, open.lastIndex);
    if (close < 0) {
      pos = html.length;
      break;
    }
    const end = lower.indexOf(">", close);
    pos = end < 0 ? html.length : end + 1;
    open.lastIndex = pos;
  }
  return out + html.slice(pos);
}

export function htmlToText(html: string): string {
  // Alle Muster laufen linear: ein „<“ ohne „>“ stoppt beim nächsten „<“ (Schutz gegen sehr langsame Mails).
  let t = stripBlocks(html);
  t = t.replace(/<br[ \t\/]*>/gi, "\n").replace(/<\/(p|div|tr|td|th|li|h[1-6]|table|blockquote)>/gi, "\n");
  t = t.replace(/<[^<>]*>/g, "");
  t = decodeEntities(t);
  return t
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/;
export const EMAIL_RE_G = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;

export function normEmail(e: string | null | undefined): string | null {
  if (!e) return null;
  const m = e.match(EMAIL_RE);
  return m ? m[0].trim().toLowerCase() : null;
}

/** Telefonnummer ins internationale Format; Schweizer Nummern ohne Vorwahl erhalten +41. */
export function normPhone(p: string | null | undefined): string | null {
  if (!p) return null;
  let d = p.replace(/[^\d+]/g, "");
  if (d.startsWith("00")) d = `+${d.slice(2)}`;
  if (d.startsWith("0") && d.length >= 10) d = `+41${d.slice(1)}`;
  if (!d.startsWith("+") && d.length >= 9) d = `+${d}`;
  return d.replace(/\D/g, "").length >= 9 ? d : null;
}

const EMAIL_FULL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;

/**
 * Adresse und Anzeigename aus „Name <adresse>“ oder einer blossen Adresse. Anders als normEmail nimmt sie
 * nie die erste adressähnliche Stelle irgendwo im Text: Bei „"a@x.ch" <b@y.ch>“ zählt b@y.ch.
 */
export function parseAddress(raw: string | null | undefined): { email: string | null; name: string | null } {
  const s = (raw ?? "").trim();
  if (!s) return { email: null, name: null };
  const lt = s.lastIndexOf("<");
  if (s.endsWith(">") && lt >= 0) {
    const inner = s.slice(lt + 1, -1).trim();
    const name = s
      .slice(0, lt)
      .trim()
      .replace(/^"([\s\S]*)"$/, "$1")
      .replace(/\\(.)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    return { email: EMAIL_FULL_RE.test(inner) ? inner.toLowerCase() : null, name: name || null };
  }
  return { email: EMAIL_FULL_RE.test(s) ? s.toLowerCase() : null, name: null };
}

export const PHONE_LINE_RE = /^\+?[\d\s()/.\-]{7,}$/;


export function isOwnAddress(addr: string): boolean {
  return isOutgoing(addr) || isWebsite(addr);
}

const MONTHS: Record<string, number> = {
  januar: 1, jan: 1, februar: 2, feb: 2, märz: 3, maerz: 3, mär: 3, mrz: 3, april: 4, apr: 4, mai: 5, juni: 6, jun: 6, juli: 7, jul: 7,
  august: 8, aug: 8, september: 9, sep: 9, sept: 9, oktober: 10, okt: 10, november: 11, nov: 11, dezember: 12, dez: 12,
};

/** Umrechnung einer Zürcher Ortszeit in UTC (berücksichtigt Sommerzeit). */
export function zurichToUtc(y: number, mo: number, d: number, h: number, mi: number): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asZurich = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return new Date(guess - (asZurich - guess));
}

/** Liest „10:00 - Montag, 3. März 2026 (Mitteleuropäische Zeit)“ (Calendly) als Zeitpunkt. */
export function parseCalendlyDate(s: string | null): Date | null {
  if (!s) return null;
  const m = s.match(/(\d{1,2}):(\d{2})\s*[-–]\s*(?:[A-Za-zÄÖÜäöü]+,?\s*)?(\d{1,2})\.\s*([A-Za-zÄÖÜäöü]+)\.?\s+(\d{4})/);
  if (!m) return null;
  const month = MONTHS[m[4]!.toLowerCase()];
  if (!month) return null;
  return zurichToUtc(Number(m[5]), month, Number(m[3]), Number(m[1]), Number(m[2]));
}

/** Eigener Text einer Antwort, ohne den zitierten Verlauf darunter. */
export function ownText(text: string): string {
  const cut = text.search(/\n[ \t]*(Am .{3,80}schrieb|On .{3,80}wrote|-{3,}[ \t]*(Ursprüngliche|Original|Weitergeleitete|Forwarded)|Von:\s|From:\s|>\s)/i);
  return cut >= 0 ? text.slice(0, cut) : text;
}

/** Betreff ohne „Re:“, „AW:“, „Fwd:“ usw. */
export function stripReplyPrefix(subject: string): string {
  return subject.replace(/^\s*((re|aw|wg|fwd?|antw)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim();
}
