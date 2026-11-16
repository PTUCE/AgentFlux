/**
 * Namen von Personen aus den Quellen (Formular, Calendly, Bexio, Empfänger von Mails): einheitlich schreiben,
 * als Schlüssel vergleichen und aus einer Adresse ableiten, wenn sonst nichts da ist.
 */

/** Voller Name als Schlüssel: Kleinschrift, ohne Akzente, ß = ss, Reihenfolge der Wörter egal. */
export function nameKeyOf(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .sort()
    .join(" ");
}

/** Anzahl Wörter des Namens (ohne Ziffern und Satzzeichen). */
export function nameWords(name: string): number {
  return name.split(/[^\p{L}]+/u).filter((w) => w.length > 0).length;
}

/** Vorname und Nachname: mindestens zwei Wörter. */
export const isFullName = (name: string | null | undefined): name is string => Boolean(name) && nameWords(name!) >= 2;

const PARTICLES = new Set(["von", "van", "vom", "de", "der", "den", "da", "di", "du", "del", "della", "le", "la", "zu", "zur", "ten", "ter", "y"]);

function capitalize(word: string): string {
  // Bindestriche und Apostrophe: „anna-lena“ → „Anna-Lena“
  return word.replace(/(^|[-'’])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

/**
 * Einheitlich geschriebener Name: Leerzeichen bereinigt, Punkte zwischen Buchstaben als Leerzeichen
 * („Anna.R.Stoffel“), Ziffern am Wortende weg („winzenried35“), Wörter nur in Klein- oder nur in Grossbuchstaben
 * mit grossem Anfangsbuchstaben (Namenszusätze wie „von“ bleiben klein). Gemischte Schreibweisen bleiben, wie sie sind.
 */
export function prettyName(raw: string | null | undefined): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // „Anna.R.Stoffel“ → „Anna R. Stoffel“: nach einem Wort ein Leerzeichen, nach einer Initiale Punkt und Leerzeichen
    .replace(/(\p{L}{2,})\.(?=\p{L})/gu, "$1 ")
    .replace(/(^|[^\p{L}])(\p{L})\.(?=\p{L})/gu, "$1$2. ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const words = cleaned.split(" ").map((w) => w.replace(/(\p{L})\d+$/u, "$1"));
  return words
    .map((w, i) => {
      const letters = w.replace(/[^\p{L}]/gu, "");
      if (!letters) return w;
      const lower = w.toLowerCase();
      if (i > 0 && PARTICLES.has(lower)) return lower;
      if (w === lower || (w === w.toUpperCase() && letters.length > 1)) return capitalize(lower);
      return w;
    })
    .join(" ")
    .trim();
}

/** Adressen ohne Personennamen vorne (info@, kontakt@ …): der Name kommt dann aus der Anrede oder der Domain. */
const GENERIC_LOCAL = /^(info|infos|kontakt|contact|mail|email|e-mail|hello|hallo|hi|office|team|admin|praxis|moderation|post|service|support|buero|büro|sekretariat|anfrage|anfragen|booking|termine|termin|kunden|verwaltung|empfang|rezeption|mailbox|noreply|no-reply)$/i;

/** Vorname aus der Anrede am Anfang einer Mail („Liebe Mia,“ / „Hallo Kai“). */
export function greetingName(text: string | null | undefined): string | null {
  if (!text) return null;
  const head = text.slice(0, 400);
  const m = head.match(/(?:^|\n)[ \t]*(?:liebe|lieber|hallo|hoi|hi|guten tag|grüezi|grüss dich|sali)[ \t]+(?:frau[ \t]+|herr[ \t]+)?([^\s,!.:;]+)/iu);
  const name = m?.[1] ?? "";
  // Der Name selbst: gross geschrieben, nur Buchstaben (sonst z. B. „Hallo zusammen“)
  return /^\p{Lu}[\p{L}'’-]{1,30}$/u.test(name) ? name : null;
}

/**
 * Name aus der Adresse, wenn kein Anzeigename da ist: „anna.muster@…“ → „Anna Muster“. Bei Adressen wie info@
 * der Vorname aus der Anrede der Mail, sonst der Name der Domain („info@praxis-muster.test“ → „Praxis Muster“).
 */
export function nameFromAddress(email: string, text?: string | null): string {
  const [local = email, domain = ""] = email.split("@");
  if (GENERIC_LOCAL.test(local)) {
    const greeting = greetingName(text);
    if (greeting) return greeting;
    const label = domain.split(".")[0] ?? "";
    const words = label.split(/[-_]+/).filter((w) => w && !/^\d+$/.test(w));
    return words.length ? prettyName(words.join(" ")) : email;
  }
  const words = local.split(/[._+-]+/).map((w) => w.replace(/\d+/g, "")).filter((w) => w.length > 0);
  return words.length ? prettyName(words.join(" ")) : email;
}
