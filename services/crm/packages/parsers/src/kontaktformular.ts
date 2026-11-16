import type { MailInput, Origin, Parsed } from "./types.ts";
import { EMAIL_RE, normEmail, PHONE_LINE_RE } from "./text.ts";

import { isFormSender } from "./domains.ts";
const SUBJECT_RE = /New message from|Neue Nachricht von/i;
const MESSAGE_LABELS = /^(Deine Nachricht an mich|Zusätzliche Kommentare|Nachricht|grund)\s*:/im;

/** Felder in der Form „schlüssel: wert“ am Zeilenanfang. */
const KV_RE = /^(utm_source|utm_medium|utm_term|utm_campagin|utm_campaign|utm_content|gclid|gad_source|gbraid|wbraid|fbclid|keyword|network|creative|userlocation|adposition|adtype|quiz_[a-z_]+|grund|Zusätzliche Kommentare|Page URL|Date|Time|User Agent|Remote IP|Powered by)\s*:[ \t]*(.*)$/gim;
const TRAILER_START = /^(utm_[a-z]+|gclid|gad_source|gbraid|wbraid|fbclid|keyword|network|creative|userlocation|adposition|adtype|quiz_[a-z_]+|grund|Zusätzliche Kommentare|Page URL|Date|Time|User Agent|Remote IP|Powered by)\s*:|^-{3,}\s*$/im;

export function isKontaktformular(mail: MailInput): boolean {
  return isFormSender(mail.from) && SUBJECT_RE.test(mail.subject) && !/^\s*(re|aw|fwd?|wg)\s*:/i.test(mail.subject);
}

function kv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(KV_RE)) {
    const key = m[1]!.toLowerCase();
    if (!(key in out)) out[key] = m[2]!.trim();
  }
  return out;
}

function origin(f: Record<string, string>): Origin {
  const src = f.utm_source?.toLowerCase() || null;
  const gclid = f.gclid && f.gclid.toLowerCase() !== "organic" ? f.gclid : "";
  let channel: Origin["channel"] = null;
  if (gclid || f.gbraid || f.wbraid || f.gad_source) channel = "google";
  else if (f.fbclid || (src && /^(ig|fb|facebook|instagram|meta)$/.test(src))) channel = "meta";
  else if (src === "organic" || src === "google" || src === null) channel = src === null ? null : src === "organic" ? "organisch" : "google";
  return { channel, utmSource: src, utmMedium: f.utm_medium?.toLowerCase() || null };
}

/** Text nach einer Beschriftung bis zum Beginn der Herkunftsfelder. */
function blockAfter(text: string, label: RegExp): string | null {
  const m = text.match(label);
  if (!m || m.index === undefined) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(TRAILER_START);
  const block = (end >= 0 ? rest.slice(0, end) : rest).trim();
  return block || null;
}

export function parseKontaktformular(mail: MailInput): Parsed {
  const text = mail.text.replace(/\r/g, "");
  if (!MESSAGE_LABELS.test(text)) {
    // Download- und Newsletter-Anmeldung
    const email = normEmail(text.match(/(?:Deine E-Mail Adresse|E-Mail)\s*:\s*(\S+)/i)?.[1] ?? text.match(EMAIL_RE)?.[0]);
    const name = text.match(/(?:Dein Name|Name)\s*:\s*(.+)/i)?.[1]?.trim() ?? null;
    return { kind: "anmeldung", name, email };
  }

  const fields = kv(text);
  const quiz = Object.fromEntries(Object.entries(fields).filter(([k, v]) => k.startsWith("quiz_") && v));
  const page = fields["page url"] || null;

  // beschriftetes Format (2022–2023)
  const labeledEmail = text.match(/^E-Mail\s*:\s*(\S+)/im)?.[1];
  const labeledName = text.match(/^(?:Name|Vorname)\s*:\s*(.+)$/im)?.[1]?.trim();
  if (labeledEmail && labeledName) {
    const interest = text.match(/^Was interessiert dich\s*:\s*(.+)$/im)?.[1]?.trim();
    const message = blockAfter(text, /^Nachricht\s*:/im);
    const concern = [interest ? `Interesse: ${interest}` : null, message].filter(Boolean).join("\n\n") || null;
    return {
      kind: "anfrage",
      format: "beschriftet",
      name: labeledName,
      email: normEmail(labeledEmail) ?? "",
      phone: text.match(/^Telefon\s*:\s*(.+)$/im)?.[1]?.trim() ?? null,
      concern,
      budgetRaw: fields.quiz_budget || null,
      quiz,
      origin: origin(fields),
      page,
    };
  }

  // unbeschriftete Formate: Kopf vor dem ersten Nachrichten- oder Herkunftsfeld
  const headEnd = text.search(/^(Deine Nachricht an mich|Zusätzliche Kommentare|grund|utm_source)\s*:/im);
  const head = (headEnd >= 0 ? text.slice(0, headEnd) : text).split("\n").map((l) => l.trim()).filter(Boolean);
  const emails = head.map((l) => l.match(EMAIL_RE)?.[0]).filter((e): e is string => Boolean(e));
  const phones = head.filter((l) => PHONE_LINE_RE.test(l) && !EMAIL_RE.test(l));
  const names = head.filter((l) => !EMAIL_RE.test(l) && !PHONE_LINE_RE.test(l));

  const message = blockAfter(text, /^Deine Nachricht an mich\s*:/im);
  const comments = fields["zusätzliche kommentare"] || null;
  const grund = fields.grund || null;
  const concern = [message, comments, grund ? `Grund: ${grund}` : null].filter(Boolean).join("\n\n") || null;

  return {
    kind: "anfrage",
    format: /^Zusätzliche Kommentare\s*:/im.test(text) ? "kommentare" : "unbeschriftet",
    name: names.slice(0, 2).join(" ").trim(),
    email: normEmail(emails[0]) ?? "",
    phone: phones[0] ?? null,
    concern,
    budgetRaw: fields.quiz_budget || null,
    quiz,
    origin: origin(fields),
    page,
  };
}
