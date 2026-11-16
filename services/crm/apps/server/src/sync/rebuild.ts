import { isOutgoing } from "@crm/parsers";
/**
 * Neuaufbau des Boards (sync:rebuild): alle Ereignisse aus Postfach (Übernahme aus Thunderbird über die
 * Standardeingabe, dazu das Lese-Postfach), Calendly und Bexio auf EINER Zeitachse, in der Reihenfolge, in der sie
 * geschehen sind, mit ihrem echten Datum. So entsteht derselbe Stand, wie wenn das CRM seit dem Stichtag laufend
 * abgeglichen hätte: Wer im März bezahlt hat und im Oktober erneut anfragt, bekommt eine neue Karte; Karten ohne
 * Aktivität gehen nach der eingestellten Frist nach „Verloren“ (Stand am jeweiligen Tag).
 *
 * Ablauf:
 *  1. Sperren aller drei Quellen (der Abgleich im Server wartet so lange);
 *  2. Mails aus der Standardeingabe lesen und prüfen, Calendly-Termine und Bexio-Rechnungen abrufen (nur lesend),
 *     alles noch ausserhalb der Transaktion;
 *  3. in EINER Transaktion: abgeleitete Daten löschen (Karten, Personen, Verlauf, Mails, Termine, Rechnungen,
 *     Eingangskorb), alles auf der Zeitachse einspielen, das Lese-Postfach neu einlesen;
 *  4. Probelauf (--probe): am Ende zurückrollen; sonst speichern.
 * Bricht ab, ohne etwas zu ändern, wenn es Daten von Hand gibt (Notizen, Änderungen, Karten oder Personen von
 * Hand, erledigte Einträge im Eingangskorb): Die würde der Neuaufbau löschen.
 * Der Verlauf der Karten (events) ist ein Protokoll und nur ergänzbar; gelöscht wird er hier über die vorgesehene
 * Ausnahme (SET LOCAL crm.retention), und der Neuaufbau steht mit allen Zählungen im Sicherheitsprotokoll
 * (board.neuaufbau), in derselben Transaktion. Das Zugriffsprotokoll bleibt unverändert.
 * Ausgegeben werden nur Zählungen, nie Inhalte.
 */
import { like, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import type { Db } from "../db.ts";
import { readValues } from "../settings/store.ts";
import { ingestMail } from "./ingest.ts";
import { importReport, readImport, type PreparedMail } from "./importer.ts";
import { applyCalendlyStep, calendlySteps, fetchCalendlyAll, type CalendlyAction, type CalendlyItem } from "./calendly.ts";
import { applyFetchedInvoice, fetchBexioAll, invoiceSteps, retryUnassignedInvoices, type FetchedInvoice } from "./bexio.ts";
import { syncMailbox } from "./mail.ts";
import { catchUpDeadlines } from "./rules.ts";
import { summary } from "./probe.ts";
import { SecurityLog } from "../security/securityLog.ts";
import { acquireLeases, renewAll, setState } from "./state.ts";

type Base = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export interface RebuildOptions {
  input: AsyncIterable<Buffer | string>;
  owner: string;
  log: (line: string) => void;
  /** true: am Ende alles verwerfen. */
  probe: boolean;
  /** Wohin erneuerte Bexio-Tokens geschrieben werden (ausserhalb der Transaktion). */
  tokenDb?: Db | undefined;
  /** Nur für Tests: vorbereitete Quellen statt Abruf bei Calendly und Bexio. */
  fetched?: { calendly: { user: string; items: CalendlyItem[] }; bexio: { invoices: FetchedInvoice[]; currencies: Map<number, string> } };
  now?: number;
}

type Step =
  | { order: number; seq: number; kind: "mail"; mail: PreparedMail }
  | { order: number; seq: number; kind: "termin"; item: CalendlyItem; step: { at: Date; action: CalendlyAction } }
  | { order: number; seq: number; kind: "rechnung"; inv: FetchedInvoice; at: Date };

class Verwerfen extends Error {}

const MAX_MAILBOX_ROUNDS = 100;

async function count(db: Db, query: string): Promise<number> {
  const res = (await db.execute(sql.raw(query))) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
  return Number(Object.values(rows[0] ?? {})[0] ?? 0);
}

/** Daten von Hand, die der Neuaufbau löschen würde. */
export async function manualData(db: Db): Promise<string[]> {
  const checks: [string, string][] = [
    ["Notizen", "select count(*) from deal_notes"],
    ["Kurznotizen auf Karten", "select count(*) from deals where card_note_enc is not null"],
    ["Achtung-Markierungen auf Karten", "select count(*) from deals where attention_at is not null"],
    ["Änderungen von Hand im Verlauf", "select count(*) from events where actor_user is not null"],
    ["Karten von Hand", "select count(*) from deals where source = 'hand'"],
    ["Personen ohne Karte (Kundenkartei)", "select count(*) from contacts c where not exists (select 1 from deals d where d.contact_id = c.id)"],
    // von einer Person erledigt (von selbst erledigte, z. B. später zugeordnete Rechnungen, zählen nicht)
    ["erledigte Einträge im Eingangskorb", "select count(*) from inbox_items where status <> 'offen' and resolved_by is not null"],
    ["verschickte Erinnerungen", "select count(*) from reminders where status <> 'fehler'"],
  ];
  const found: string[] = [];
  for (const [label, q] of checks) {
    const n = await count(db, q);
    if (n > 0) found.push(`${n} ${label}`);
  }
  return found;
}

const DERIVED_TABLES = ["events", "deal_notes", "deal_invoice_refs", "inbox_items", "reminders", "emails", "bookings", "invoices", "deals", "contact_emails", "contacts"] as const;

/**
 * Was der laufende Betrieb zwischen den Ereignissen tut, auf der Zeitachse von Neuaufbau und Vergleichslauf vor jedem
 * Ereignis: verpasster Termin ohne neuen Termin → „Nicht erschienen“ und die Fristen Nachfassen und Verloren (im Betrieb
 * stündlich und vor jeder Mail und Buchung, rules.catchUpDeadlines); am Beginn jedes Tages (newDay) zuerst Rechnungen
 * ohne Karte erneut zuordnen (im Betrieb bei jedem Bexio-Lauf). Gibt die Zahl der automatischen Bewegungen zurück
 * (ohne Zahlungen).
 */
export async function dayRules(
  s: Pick<Services, "db" | "fieldKey" | "broadcaster"> & { tokenDb?: Db | undefined },
  asOf: Date,
  g: { autoCloseDays: number; followUpDays: number; maxFollowUps: number },
  newDay = true,
): Promise<number> {
  if (newDay) await retryUnassignedInvoices({ ...s, at: asOf });
  return catchUpDeadlines(s, asOf, g);
}

/** Löscht alles, was aus den Quellen abgeleitet ist (in der laufenden Transaktion); gibt die Zählungen zurück. */
export async function wipe(db: Db): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of DERIVED_TABLES) counts[table] = await count(db, `select count(*) from ${table}`);
  // Verlauf der Karten: nur ergänzbares Protokoll, Löschen nur mit dieser Ausnahme (gilt bis zum Ende der Transaktion)
  await db.execute(sql`SET LOCAL crm.retention = 'on'`);
  for (const table of DERIVED_TABLES) await db.execute(sql.raw(`DELETE FROM ${table}`));
  await db.execute(sql`SET LOCAL crm.retention = 'off'`);
  return counts;
}

export async function rebuild(base: Base, opts: RebuildOptions): Promise<void> {
  const { leases, busy } = await acquireLeases(base.db, ["postfach", "calendly", "bexio"], opts.owner);
  if (busy) throw new Error(`${busy} läuft gerade in einem anderen Prozess; bitte später erneut versuchen`);
  const lease = renewAll(leases);
  try {
    const manual = await manualData(base.db);
    if (manual.length) throw new Error(`Neuaufbau abgebrochen, es gibt Daten von Hand: ${manual.join(", ")}. Nichts geändert.`);
    const now = opts.now ?? Date.now();

    // Quellen lesen, bevor die Transaktion beginnt
    const t0 = Date.now();
    const prepared = await readImport(opts.input);
    for (const l of importReport(prepared.stats).slice(1, 3)) opts.log(l);
    opts.log(`Mails aus der Übernahme: ${prepared.mails.length}`);
    const calendly = opts.fetched?.calendly ?? (await fetchCalendlyAll({ ...base, lease }, () => lease.renew()));
    opts.log(`Calendly: ${calendly.items.length} Termine abgerufen`);
    const bexio = opts.fetched?.bexio ?? (await fetchBexioAll({ ...base, tokenDb: opts.tokenDb ?? base.db, lease }, () => lease.renew()));
    opts.log(`Bexio: ${bexio.invoices.length} Rechnungen abgerufen (${Math.round((Date.now() - t0) / 1000)} s)`);

    const steps: Step[] = [];
    let seq = 0;
    for (const m of prepared.mails) steps.push({ order: m.mail.date.getTime(), seq: seq++, kind: "mail", mail: m });
    for (const item of calendly.items) for (const step of calendlySteps(item, now)) steps.push({ order: step.at.getTime(), seq: seq++, kind: "termin", item, step });
    for (const f of bexio.invoices) for (const t of invoiceSteps(f, now)) steps.push({ order: t.at.getTime(), seq: seq++, kind: "rechnung", inv: t.inv, at: t.at });
    steps.sort((a, b) => a.order - b.order || a.seq - b.seq);
    const { autoCloseDays, followUpDays, maxFollowUps } = await readValues(base.db, "general");

    await base.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      const s = { ...base, db, tokenDb: opts.tokenDb, lease };
      // Erneut prüfen, jetzt in der Transaktion (zwischendurch könnte jemand etwas von Hand geändert haben)
      const manualNow = await manualData(db);
      if (manualNow.length) throw new Error(`Neuaufbau abgebrochen, es gibt Daten von Hand: ${manualNow.join(", ")}. Nichts geändert.`);
      const deleted = await wipe(db);
      const t1 = Date.now();
      const dealIds = new Map<string, string | null>();
      let day = "";
      let closed = 0;
      let errors = 0;
      let n = 0;
      for (const st of steps) {
        // Was der Betrieb zwischen den Ereignissen tut (Fristen, verpasste Termine; am Tagesbeginn Rechnungen)
        const d = new Date(st.order).toISOString().slice(0, 10);
        closed += await dayRules(s, new Date(st.order), { autoCloseDays, followUpDays, maxFollowUps }, d !== day);
        day = d;
        if (++n % 100 === 0) await lease.renew();
        if (st.kind === "mail") {
          const r = await ingestMail(s, st.mail.mail, st.mail.parsed, {
            folder: `thunderbird-${st.mail.folder}`,
            uid: null,
            direction: st.mail.folder === "sent" || isOutgoing(st.mail.mail.from) ? "aus" : "ein",
            calendlyApiActive: true,
            catchUp: false,
          });
          if (r.kind === "fehler") errors++;
        } else if (st.kind === "termin") {
          await applyCalendlyStep(s, st.item, st.step, dealIds);
        } else {
          await applyFetchedInvoice({ ...s, at: st.at }, st.inv, bexio.currencies);
        }
      }
      closed += await dayRules(s, new Date(now), { autoCloseDays, followUpDays, maxFollowUps });
      opts.log(`Zeitachse: ${steps.length} Schritte in ${Math.round((Date.now() - t1) / 1000)} s; ${closed} automatische Bewegungen (Nachfassen nach ${followUpDays}, Verloren nach ${autoCloseDays} Tagen ohne Aktivität); ${errors} Mails nicht auswertbar`);

      // Lese-Postfach neu einlesen (Stellen zurückgesetzt); schon Übernommenes wird an der Message-ID erkannt.
      await db.delete(schema.sourceState).where(like(schema.sourceState.source, "imap:%"));
      let imap = 0;
      for (let round = 1; round <= MAX_MAILBOX_ROUNDS; round++) {
        const r = await syncMailbox(s, { force: true, calendlyApiActive: true });
        imap += r.processed;
        if (!r.more) break;
      }
      opts.log(`Lese-Postfach: ${imap} Mails neu eingelesen`);
      await setState(s, "calendly", { userUri: calendly.user, initialDone: true, lastRunAt: now });

      for (const l of await summary(db)) opts.log(l);
      if (opts.probe) throw new Verwerfen();
      // Zuletzt (die Sperre des Sicherheitsprotokolls nur kurz halten): Neuaufbau mit Zählungen vermerken
      const created: Record<string, number> = {};
      for (const table of ["deals", "contacts", "events", "emails", "bookings", "invoices", "inbox_items"]) created[table] = await count(db, `select count(*) from ${table}`);
      await new SecurityLog(db).record({ kind: "board.neuaufbau", severity: "info", details: { geloescht: deleted, neu: created, schritte: steps.length, autoCloseDays, followUpDays } });
    });
    opts.log("Neuaufbau gespeichert.");
  } catch (err) {
    if (!(err instanceof Verwerfen)) throw err;
    opts.log("Probelauf: alles verworfen, es wurden keine Daten gespeichert.");
  } finally {
    await Promise.all(leases.map((l) => l.release().catch(() => {})));
  }
}
