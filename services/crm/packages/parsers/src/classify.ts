import { isWebsite } from "./domains.ts";
import type { MailInput, MeetingNote, Parsed } from "./types.ts";
import { isOwnAddress, normEmail, ownText } from "./text.ts";
import { isKontaktformular, parseKontaktformular } from "./kontaktformular.ts";
import { isCalendly, parseCalendly } from "./calendly.ts";
import { parseGesendet } from "./gesendet.ts";

const IGNORE_SENDERS: [RegExp, string][] = [
  [/copecart|ablefy|elopage|digistore|paypal/i, "online_produkte"],
  [/facebookmail|@meta\.com|instagram|linkedin|google\.com|youtube|tiktok/i, "plattform"],
  [/mailer-daemon|postmaster|no-?reply|noreply|donotreply|notification/i, "automatisch"],
];

export function parseZoom(mail: MailInput): Parsed {
  if (!/beigetreten|joined/i.test(mail.subject)) return { kind: "ignoriert", reason: "zoom_system" };
  const m = mail.text.match(/Meeting-ID[ \t]*:?\s{0,12}(\d[\d ]{8,20}\d)/i) ?? mail.text.match(/(\d{3} \d{3,4} \d{4})/);
  return { kind: "zoom_beitritt", meetingId: m ? m[1]!.replace(/\s/g, "") : null };
}

const SIGNED_TEXT =
  /\b(unterschrieben\w*|unterzeichnet\w*|signiert\w*)\b|\b(anbei|im anhang|beiliegend)\b[^.\n]{0,60}\b(vertrag|coaching-?vertrag|anmeldung|anmeldeformular|bestätigung|vereinbarung)\b|\b(vertrag|anmeldung|anmeldeformular|vereinbarung)\b[^.\n]{0,40}\b(anbei|im anhang|zurück|retour)\b/i;
const SIGNED_FILE = /vertrag|anmeld|bestätig|bestaetig|unterschr|unterzeichn|signed|contract|vereinbarung/i;

export function isSignedConfirmation(mail: Pick<MailInput, "text" | "attachments">): boolean {
  if (!mail.attachments.length) return false;
  return SIGNED_TEXT.test(ownText(mail.text).slice(0, 3000)) || mail.attachments.some((a) => SIGNED_FILE.test(a));
}

/**
 * Was eine Kundin über einen Termin schreibt (eigener Text ohne zitierten Verlauf und ohne Calendly-Fusszeile
 * „Verschieben / Absagen“). Gebraucht, damit eine Absage per Mail nie als „nicht erschienen“ zählt und ein Problem
 * mit Zoom (z. B. „komme nicht ins Meeting“, „bitte anrufen“) nicht als Nichterscheinen gewertet wird.
 * Reihenfolge: Zoom-Problem vor Verschieben vor Absage.
 */
const MEETING_TECH =
  /\b(zoom|link|meeting|einwahl|webkonferenz|video)\b[^.\n]{0,60}\b(nicht|kein)\b[^.\n]{0,40}(funktion|rein\b|hinein|einsteig|verbind|geklappt|hin\b|öffnen|beitreten)|\b(nicht|kein)\b[^.\n]{0,60}\b(zoom|webkonferenz|meeting)\w*[^.\n]{0,30}(einsteig|rein\b|beitreten|einwähl)|\bkomme[^.\n]{0,20}\bnicht (ins|in das|rein|hinein)|\b(nicht|kein)\b[^.\n]{0,20}(einwählen|einsteigen|beitreten|reinkommen)|\bmich\b[^.\n]{0,40}\banrufen|\bbitte[^.\n]{0,30}(anrufen|telefonisch)|\b(per|lieber|einfacher)[^.\n]{0,15}telefon|\bkönnen wir[^.\n]{0,20}telefonieren|\bhandy ?(nummer|nr)|\bruf mich/i;
const MEETING_MOVE = /\bverschieb\w*|\bneuen termin|\banderen termin|\bspäteren termin|\btermin\b[^.\n]{0,30}\b(ändern|tauschen|umlegen)\b/i;
/** „habe den Termin verschoben“: schon erledigt (meist neu gebucht), kein Wunsch mehr. */
const MEETING_MOVED = /\b(habe|hab|hatte)\b[^.\n]{0,30}\bverschoben\b/i;
const MEETING_CANCEL = /\babsag\w*|\babgesagt\b|\bsage\b[^.\n]{0,30}\bab\b|\bnicht (wahrnehmen|einhalten|teilnehmen|dabei sein)\b|\bschaffe (es|das) (leider )?nicht\b|\bkann\b[^.\n]{0,30}\bnicht (kommen|teilnehmen|dabei sein|wahrnehmen)\b|\b(bin|sind)\b[^.\n]{0,30}\bverhindert\b/i;

export function meetingNote(mail: Pick<MailInput, "text" | "subject">): MeetingNote {
  // Betreff mit (z. B. „Zoom Termin hat nicht funktioniert“), ohne „Re:/AW:“ und ohne Calendly-Erinnerungen
  const subject = /^(re|aw|antw|fwd?|wg):?\s*erinnerung:/i.test(mail.subject) ? "" : mail.subject.replace(/^((re|aw|antw|fwd?|wg):\s*)+/i, "");
  const own = `${subject}\n${ownText(mail.text)}`
    .split("\n")
    .filter((l) => !/änderungen an diesem ereignis|verschieben\s+absagen|calendly-seite|registrieren sie sich/i.test(l))
    .join("\n")
    .slice(0, 3000);
  if (MEETING_TECH.test(own)) return "technik";
  if (MEETING_MOVE.test(own) && !MEETING_MOVED.test(own)) return "verschieben";
  if (MEETING_CANCEL.test(own)) return "absage";
  return null;
}

/** Betreff einer automatischen Antwort (Abwesenheit, Ferien). */
const AUTO_REPLY_SUBJECT = /abwesen|out of (the )?office|automatische antwort|auto(matic)?[- ]?reply|autoreply|ferienabwesenheit|nicht im büro|i am (currently )?(out|away)/i;

/** Automatische Antwort (Abwesenheit, Ferien): an den Kopfzeilen (MailInput.autoReply) oder am Betreff. Keine echte Rückmeldung. */
export function isAutoReply(mail: Pick<MailInput, "subject" | "autoReply">): boolean {
  return Boolean(mail.autoReply) || AUTO_REPLY_SUBJECT.test(mail.subject);
}

/** Kopfzeilen einer automatischen Antwort (RFC 3834 Auto-Submitted, dazu verbreitete Kennzeichen). */
export function autoReplyHeaders(fields: Map<string, string[]>): boolean {
  return (
    (fields.get("auto-submitted") ?? []).some((v) => v.trim() !== "" && !/^no\b/i.test(v.trim())) ||
    fields.has("x-autoreply") ||
    fields.has("x-autorespond") ||
    (fields.get("precedence") ?? []).some((v) => /auto[_-]?reply/i.test(v))
  );
}

export function classify(mail: MailInput): Parsed {
  const from = normEmail(mail.from) ?? mail.from.trim().toLowerCase();
  if (isKontaktformular(mail)) return parseKontaktformular(mail);
  // Website-Adressen: entweder Kontaktformular (oben) oder Systemmails von WordPress
  if (isWebsite(from) || /^(wordpress|wp-mail)@/i.test(from)) return { kind: "ignoriert", reason: "website_system" };
  if (isOwnAddress(from)) return parseGesendet(mail);
  if (isCalendly(mail)) return parseCalendly(mail);
  if (/@zoom\.us$/i.test(from)) return parseZoom(mail);
  for (const [re, reason] of IGNORE_SENDERS) if (re.test(from)) return { kind: "ignoriert", reason };
  if (mail.bulk) return { kind: "ignoriert", reason: "massenmail" };
  return { kind: "eingang", from, hasAttachment: mail.attachments.length > 0, signed: isSignedConfirmation(mail), meeting: meetingNote(mail) };
}
