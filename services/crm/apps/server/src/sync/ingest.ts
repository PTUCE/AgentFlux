/**
 * Eine Mail verarbeiten und vermerken: gemeinsam für das Lese-Postfach und die
 * einmalige Übernahme aus Thunderbird, damit beide genau gleich einsortieren.
 */
import { schema } from "@crm/db";
import { classify, senderTrusted, type MailInput, type Parsed } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { applyMail, type MailOutcome } from "./signals.ts";
import { catchUpDeadlines, encJson, toInbox } from "./rules.ts";
import { readValues } from "../settings/store.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export interface IngestMeta {
  /** Ordner im Lese-Postfach oder „thunderbird-inbox“ / „thunderbird-sent“. */
  folder: string;
  uid: number | null;
  direction: "ein" | "aus";
  calendlyApiActive: boolean;
  /** false: Fristen nicht nachholen (Neuaufbau und Vergleichslauf holen sie vor jedem Schritt selbst nach). */
  catchUp?: boolean;
}

export interface IngestResult {
  outcome: MailOutcome | null;
  kind: string;
  senderCheck: string | null;
}

/** Ergebnis der Absenderprüfung für die Spalte emails.sender_check, z. B. „eigen:cyon“; null ohne Prüfung. */
export function senderCheckOf(mail: MailInput): string | null {
  const { group, trusted } = senderTrusted(mail);
  if (!group) return null;
  return `${group}:${trusted ? mail.auth!.via : "ungeprueft"}`;
}

/**
 * Karte bewegen und Mail vermerken in einem Schritt: nie das eine ohne das andere. parsed: schon erkannter Typ
 * (Übernahme), ein Fehler aus der Erkennung, oder null (wird hier erkannt).
 * Lässt sich eine Mail nicht verarbeiten, kommt sie in den Eingangskorb („nicht_lesbar“), und es geht mit der
 * nächsten weiter.
 */
export async function ingestMail(s: S, mail: MailInput, parsed: Parsed | Error | null, meta: IngestMeta): Promise<IngestResult> {
  const senderCheck = senderCheckOf(mail);
  const row = async (id: string, kind: string, status: "verarbeitet" | "eingangskorb" | "ignoriert", dealId: string | null) => ({
    id,
    messageId: mail.messageId,
    folder: meta.folder,
    uid: meta.uid,
    direction: meta.direction,
    receivedAt: mail.date,
    kind,
    status,
    dealId,
    senderCheck,
    dataEnc: await encJson(s, { subject: mail.subject, from: mail.from, fromName: mail.fromName ?? null }, `email:${id}`),
  });
  try {
    return await s.db.transaction(async (tx) => {
      // Zeitpunkt für Karte und Verlauf: Datum der Mail (nicht der Moment der Verarbeitung)
      const ts = { ...s, db: tx as unknown as typeof s.db, at: mail.date };
      if (parsed instanceof Error) throw parsed;
      const p = parsed ?? classify(mail);
      if (meta.catchUp !== false && p.kind !== "ignoriert") await catchUpDeadlines(ts, mail.date, await readValues(tx as unknown as typeof s.db, "general"));
      const outcome = await applyMail(ts, mail, p, { calendlyApiActive: meta.calendlyApiActive });
      await tx.insert(schema.emails).values(await row(crypto.randomUUID(), p.kind, outcome.status, outcome.dealId)).onConflictDoNothing();
      return { outcome, kind: p.kind, senderCheck };
    });
  } catch (err) {
    await toInbox(s, "email", mail.messageId, "nicht_lesbar", { subject: mail.subject, from: mail.from, date: mail.date.toISOString(), snippet: mail.text.slice(0, 400) });
    await s.db.insert(schema.emails).values(await row(crypto.randomUUID(), "fehler", "eingangskorb", null)).onConflictDoNothing();
    console.warn(`Postfach: Mail nicht verarbeitet (${err instanceof Error ? err.name : "Fehler"}), im Eingangskorb`);
    return { outcome: null, kind: "fehler", senderCheck };
  }
}
