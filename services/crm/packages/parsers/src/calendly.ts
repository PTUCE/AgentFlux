import type { MailInput, Parsed } from "./types.ts";
import { normEmail, parseCalendlyDate } from "./text.ts";

export function isCalendly(mail: MailInput): boolean {
  return /@calendly\.com$/i.test(mail.from.trim());
}

/** Wert zu einer Beschriftung: Rest der Zeile oder die nächste nicht leere Zeile. */
export function labeled(text: string, label: string): string | null {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line.toLowerCase().startsWith(label.toLowerCase() + ":")) continue;
    const rest = line.slice(label.length + 1).trim();
    if (rest) return rest;
    for (let j = i + 1; j < lines.length && j < i + 4; j++) {
      const v = lines[j]!.trim();
      if (v) return v;
    }
  }
  return null;
}

export function parseCalendly(mail: MailInput): Parsed {
  const s = mail.subject.trim();
  const action = /^(Neues Ereignis|New Event)/i.test(s) ? "neu" : /^(Aktualisiert|Updated)/i.test(s) ? "verschoben" : /^(Abgesagt|Cancell?ed)/i.test(s) ? "abgesagt" : null;
  if (!action) return { kind: "ignoriert", reason: "calendly_system" };
  const event = /Kennenlern|Probecoaching|Erstgespräch/i.test(s) ? "kennenlernen" : /Coaching/i.test(s) ? "coaching" : "andere";
  const t = mail.text;
  const meeting = t.match(/Meeting-ID[ \t]*:?\s{0,12}(\d[\d ]{8,20}\d)/i)?.[1] ?? t.match(/zoom\.us\/j\/(\d{9,})/i)?.[1] ?? null;
  return {
    kind: "calendly",
    action,
    event,
    name: labeled(t, "Eingeladener"),
    email: normEmail(labeled(t, "E-Mail-Adresse des Eingeladenen")),
    start: parseCalendlyDate(labeled(t, "Ereignisdatum/-uhrzeit")),
    meetingId: meeting ? meeting.replace(/\s/g, "") : null,
    cancelledBy: action === "abgesagt" ? labeled(t, "Abgesagt von") : null,
  };
}
