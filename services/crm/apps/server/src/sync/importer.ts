import { isOutgoing } from "@crm/parsers";
/**
 * Einmalige Übernahme der bisherigen Mails aus Thunderbird. Die Mails kommen als JSON Lines
 * über die Standardeingabe (keine Datei auf dem Server), eine Mail je Zeile. Ablauf:
 *  1. Zeilen einzeln lesen (begrenzter Speicher je Zeile), streng prüfen, Mails vor dem Stichtag und doppelte
 *     Message-IDs übergehen, Typ und Absender sofort bestimmen und nur das Nötige behalten;
 *  2. nach Datum sortieren und in Portionen genau wie das Lese-Postfach einsortieren (ingestMail);
 *     schon bekannte Message-IDs (Tabelle emails) werden übergangen.
 * Ausgegeben werden nur Zählungen, nie Inhalte.
 */
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { schema } from "@crm/db";
import { classify, normEmail, parseAddress, sentFolderAuth, verifySender, type AuthHeaders, type MailInput, type Parsed } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { ingestMail } from "./ingest.ts";
import { SYNC_SINCE } from "./rules.ts";
import type { LeaseRenewer } from "./state.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { lease?: LeaseRenewer | undefined };

/** Grösste erlaubte Zeile (Text bis 50 000 Zeichen, in JSON maskiert, dazu bis zu 500 Kopfzeilen je Art). */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** Höchstens so viele Mails je Aufruf (Speicher); mehr bitte in Teilen einspielen. */
export const MAX_MAILS = 50_000;
const BATCH = 100;

const text = (max: number) => z.string().max(max);
const list = (items: number, max: number) => z.array(z.string().max(max)).max(items);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

export const ImportLine = z
  .object({
    messageId: z.string().trim().min(1).max(1000),
    folder: z.enum(["inbox", "sent"]),
    date: z
      .string()
      .max(40)
      .refine((d) => ISO_DATE.test(d) && !Number.isNaN(Date.parse(d)), "Datum im ISO-Format mit Zeitzone"),
    from: text(998),
    fromName: text(998).nullish(),
    to: list(500, 998),
    cc: list(500, 998),
    subject: text(2000),
    text: text(50_000),
    attachments: list(500, 500),
    inReplyTo: text(1000).nullish(),
    bulk: z.boolean().nullish(),
    autoReply: z.boolean().nullish(),
    headers: z
      .object({
        received: list(500, 4000).nullish(),
        xSpamStatus: list(500, 20_000).nullish(),
        xHamReport: list(500, 20_000).nullish(),
        xGetMessageSenderVia: list(500, 2000).nullish(),
        xAuthenticatedSender: list(500, 2000).nullish(),
      })
      .strict()
      .nullish(),
  })
  .strict();

export type ImportLineInput = z.infer<typeof ImportLine>;

export interface ImportStats {
  lines: number;
  invalid: number;
  /** Erste ungültige Zeilen mit Grund (nur Zeilennummer und Feldnamen, keine Inhalte). */
  invalidDetails: string[];
  beforeCutoff: number;
  duplicates: number;
  /** Gesendet, aber Absender nicht aus einer eigenen Domain: übergangen. */
  sentForeign: number;
  known: number;
  processed: number;
  byFolder: Record<"inbox" | "sent", number>;
  errors: number;
  untrustedOwn: number;
}

export const emptyStats = (): ImportStats => ({ lines: 0, invalid: 0, invalidDetails: [], beforeCutoff: 0, duplicates: 0, sentForeign: 0, known: 0, processed: 0, byFolder: { inbox: 0, sent: 0 }, errors: 0, untrustedOwn: 0 });

/** Zeilen aus einem Datenstrom; jede Zeile höchstens maxBytes, längere werden verworfen (ohne sie zu sammeln). */
export async function* readLines(input: AsyncIterable<Buffer | string>, maxBytes = MAX_LINE_BYTES): AsyncGenerator<{ line: number; text: string | null; error?: "zu_lang" | "kein_utf8" }> {
  let parts: Buffer[] = [];
  let size = 0;
  let tooLong = false;
  let line = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const emit = () => {
    line++;
    if (tooLong) return { line, text: null, error: "zu_lang" as const };
    try {
      return { line, text: decoder.decode(Buffer.concat(parts, size)).replace(/\r$/, "") };
    } catch {
      return { line, text: null, error: "kein_utf8" as const };
    }
  };
  for await (const chunk of input) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      const end = nl < 0 ? buf.length : nl;
      if (!tooLong && end > start) {
        if (size + (end - start) > maxBytes) {
          tooLong = true;
          parts = [];
          size = 0;
        } else {
          parts.push(Buffer.from(buf.subarray(start, end)));
          size += end - start;
        }
      }
      if (nl < 0) break;
      yield emit();
      parts = [];
      size = 0;
      tooLong = false;
      start = nl + 1;
    }
  }
  if (size > 0 || tooLong) yield emit();
}

/** Eine Mail, wie sie bis zum Einsortieren im Speicher bleibt: Text nur so weit, wie der Eingangskorb ihn zeigt. */
export interface PreparedMail {
  mail: MailInput;
  parsed: Parsed | Error;
  folder: "inbox" | "sent";
  order: number;
}

/** Kopfzeilen der Zeile (fehlende Listen als leer). */
function authHeadersOf(h: ImportLineInput["headers"]): AuthHeaders {
  return {
    received: h?.received ?? [],
    xSpamStatus: h?.xSpamStatus ?? [],
    xHamReport: h?.xHamReport ?? [],
    xGetMessageSenderVia: h?.xGetMessageSenderVia ?? [],
    xAuthenticatedSender: h?.xAuthenticatedSender ?? [],
  };
}

const recipientAddress = (raw: string) => parseAddress(raw).email ?? (raw.includes("<") ? null : normEmail(raw));

/** Baut aus einer geprüften Zeile die Mail für die Erkennung; Typ und Absender werden gleich bestimmt. */
export function prepareMail(line: ImportLineInput, order: number): PreparedMail {
  const id = line.messageId.trim();
  const messageId = id.startsWith("<") ? id : `<${id}>`;
  const sender = parseAddress(line.from);
  const tokens = [...line.from.matchAll(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)].map((m) => m[0].toLowerCase());
  const from = sender.email ?? tokens[0] ?? "";
  const recipientNames: Record<string, string> = {};
  const addresses = (items: string[]) =>
    items
      .map((raw) => {
        const email = recipientAddress(raw);
        const name = parseAddress(raw).name;
        if (email && name) recipientNames[email] = name.slice(0, 200);
        return email;
      })
      .filter((e): e is string => Boolean(e));
  const mail: MailInput = {
    messageId,
    date: new Date(line.date),
    from,
    fromName: line.fromName ?? sender.name ?? undefined,
    to: addresses(line.to),
    cc: addresses(line.cc),
    subject: line.subject.slice(0, 500),
    text: line.text,
    attachments: line.attachments,
    inReplyTo: line.inReplyTo ?? undefined,
    bulk: line.bulk ?? false,
    autoReply: line.autoReply ?? false,
    // Gesendet: eigene Mails gelten als bestätigt. Posteingang: Prüfung über die mitgelieferten Kopfzeilen.
    auth: line.folder === "sent" ? sentFolderAuth(from) : verifySender({ from: sender.email ? [sender.email] : tokens.length ? tokens : [from], headers: authHeadersOf(line.headers) }),
    recipientNames,
  };
  let parsed: Parsed | Error;
  try {
    parsed = classify(mail);
  } catch (err) {
    parsed = err instanceof Error ? err : new Error("Erkennung fehlgeschlagen");
  }
  // Für das Einsortieren braucht es nur noch den erkannten Typ; der Text bleibt so weit, wie der Eingangskorb ihn zeigt,
  // Anzeigenamen nur für die erkannten Empfängerinnen (Vorschläge im Eingangskorb).
  const to = !(parsed instanceof Error) && "to" in parsed ? parsed.to : [];
  const names = Object.fromEntries(to.filter((e) => recipientNames[e]).map((e) => [e, recipientNames[e]!]));
  return { mail: { ...mail, text: mail.text.slice(0, 400), to: [], cc: [], attachments: [], recipientNames: names }, parsed, folder: line.folder, order };
}

/** Teil 1: Datenstrom lesen, prüfen und vorbereiten. */
export async function readImport(input: AsyncIterable<Buffer | string>, stats: ImportStats = emptyStats()): Promise<{ mails: PreparedMail[]; stats: ImportStats }> {
  const byId = new Map<string, PreparedMail>();
  const invalid = (line: number, why: string) => {
    stats.invalid++;
    if (stats.invalidDetails.length < 20) stats.invalidDetails.push(`Zeile ${line}: ${why}`);
  };
  for await (const l of readLines(input)) {
    if (l.text !== null && l.text.trim() === "") continue;
    stats.lines++;
    if (l.text === null) {
      invalid(l.line, l.error === "zu_lang" ? "zu lang" : "kein UTF-8");
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(l.text);
    } catch {
      // Die Meldung von JSON.parse kann Teile der Zeile enthalten: nicht ausgeben.
      invalid(l.line, "kein gültiges JSON");
      continue;
    }
    const r = ImportLine.safeParse(json);
    if (!r.success) {
      // Nur Feldnamen, nie Werte; unbekannte Feldnamen nur, wenn sie wie ein Feldname aussehen.
      const fieldName = (k: string) => (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) ? k : "unbekanntes Feld");
      const fields = [
        ...new Set(
          r.error.issues.flatMap((i) => {
            const path = i.path.filter((p): p is string => typeof p === "string").join(".");
            if (i.code === "unrecognized_keys") return i.keys.map((k) => (path ? `${path}.` : "") + fieldName(k));
            return [path || "(Zeile)"];
          }),
        ),
      ].slice(0, 5);
      invalid(l.line, `ungültig (${fields.join(", ")})`);
      continue;
    }
    if (new Date(r.data.date) < SYNC_SINCE) {
      stats.beforeCutoff++;
      continue;
    }
    const prepared = prepareMail(r.data, l.line);
    if (prepared.folder === "sent" && !prepared.mail.auth?.trusted) {
      stats.sentForeign++;
      continue;
    }
    const seen = byId.get(prepared.mail.messageId);
    if (seen) {
      stats.duplicates++;
      // Dieselbe Mail im Posteingang und in Gesendet: die gesendete gilt (eigene Mail).
      if (seen.folder === "inbox" && prepared.folder === "sent") byId.set(prepared.mail.messageId, { ...prepared, order: seen.order });
      continue;
    }
    if (byId.size >= MAX_MAILS) throw new Error(`Mehr als ${MAX_MAILS} Mails: bitte in Teilen einspielen`);
    byId.set(prepared.mail.messageId, prepared);
  }
  const mails = [...byId.values()].sort((a, b) => a.mail.date.getTime() - b.mail.date.getTime() || a.order - b.order);
  return { mails, stats };
}

/**
 * Teil 2: einsortieren, in Portionen. Jede Mail in einem eigenen Schritt (wie im Lese-Postfach); ausserhalb
 * eines Probelaufs wird jede Portion für sich gespeichert. Ein erneuter Aufruf überspringt schon Übernommenes.
 */
export async function applyImport(s: S, mails: PreparedMail[], stats: ImportStats, opts: { calendlyApiActive: boolean }): Promise<ImportStats> {
  for (let i = 0; i < mails.length; i += BATCH) {
    const batch = mails.slice(i, i + BATCH);
    await s.lease?.renew();
    await s.db.transaction(async (tx) => {
      const ts = { ...s, db: tx as unknown as typeof s.db };
      const known = new Set(
        (await tx.select({ id: schema.emails.messageId }).from(schema.emails).where(inArray(schema.emails.messageId, batch.map((m) => m.mail.messageId)))).map((r) => r.id),
      );
      for (const m of batch) {
        if (known.has(m.mail.messageId)) {
          stats.known++;
          continue;
        }
        const r = await ingestMail(ts, m.mail, m.parsed, {
          folder: `thunderbird-${m.folder}`,
          uid: null,
          direction: m.folder === "sent" || isOutgoing(m.mail.from) ? "aus" : "ein",
          calendlyApiActive: opts.calendlyApiActive,
        });
        stats.processed++;
        stats.byFolder[m.folder]++;
        if (r.kind === "fehler") stats.errors++;
        if (r.senderCheck === "eigen:ungeprueft") stats.untrustedOwn++;
      }
    });
  }
  return stats;
}

/** Zählungen der Übernahme als Textzeilen (ohne Inhalte). */
export function importReport(stats: ImportStats): string[] {
  return [
    `Übernahme: ${stats.lines} Zeilen gelesen, ${stats.processed} eingespielt (Posteingang ${stats.byFolder.inbox}, Gesendet ${stats.byFolder.sent})`,
    `Übergangen: ${stats.beforeCutoff} vor dem Stichtag, ${stats.duplicates} doppelt in der Eingabe, ${stats.known} schon bekannt, ${stats.sentForeign} gesendet mit fremdem Absender`,
    `Ungültig: ${stats.invalid}${stats.invalidDetails.length ? ` – ${stats.invalidDetails.join("; ")}` : ""}`,
    `Nicht auswertbar (Eingangskorb): ${stats.errors}; eigene Absender nicht bestätigt: ${stats.untrustedOwn}`,
  ];
}
