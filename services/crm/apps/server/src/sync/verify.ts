/**
 * Vergleichslauf (sync:verify, nur Probelauf): Liegen alle Karten allein durch die Regeln dort, wo sie liegen?
 * Spielt alle Ereignisse seit dem Stichtag noch einmal durch die heutigen Regeln, in der Reihenfolge, in der sie
 * geschehen sind: alle Mails aus allen Ordnern ausser Entwürfen, Spam und Papierkorb (direkt aus dem Postfach, nur lesend), alle Termine aus
 * Calendly (Schritt für Schritt: gebucht, abgesagt, nicht erschienen, vorbei), alle Rechnungen aus Bexio (offen,
 * bezahlt, storniert, je an ihrem Tag); dazu die Entscheide von Zoom (wer nicht erschienen ist), wie sie heute in
 * der Datenbank stehen, weil Zoom alte Meetings nicht mehr liefert, und die verschickten Erinnerungen (sie liegen nicht
 * im Ordner „Gesendet“). Was der Betrieb zwischen den Ereignissen tut (Fristen und verpasste Termine vor jedem
 * Ereignis, Rechnungen ohne Karte erneut zuordnen an jedem Tag), läuft mit (dayRules).
 * Danach vergleicht er Karte für Karte mit dem Board und verwirft alles (eine Transaktion, die zurückgerollt wird).
 * Abweichungen zeigen, wo eine Karte nicht durch die Regeln liegt (von Hand verschoben, einmalig korrigiert, oder
 * eine Regel fehlt bzw. hat sich geändert).
 */
import { sql } from "drizzle-orm";
import type { Services } from "../ops/types.ts";
import type { Db } from "../db.ts";
import { readValues } from "../settings/store.ts";
import { ingestMail } from "./ingest.ts";
import { applyCalendlyStep, calendlySteps, fetchCalendlyAll, type CalendlyAction, type CalendlyItem } from "./calendly.ts";
import { applyFetchedInvoice, fetchBexioAll, invoiceSteps, type FetchedInvoice } from "./bexio.ts";
import { readMailboxAll } from "./mail.ts";
import { dayRules, wipe } from "./rebuild.ts";
import { contactByEmail, followUpCounts, openDeal } from "./rules.ts";
import { applyReminderToBoard } from "./reminders.ts";
import { acquireLeases, renewAll } from "./state.ts";
import type { MailInput } from "@crm/parsers";

type Base = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export interface DealSnap {
  name: string;
  stage: string;
  position: number;
  flags: string[];
  createdAt: number;
  emails: string[];
  nameKey: string;
  /** Letzte Bewegung in eine Spalte: von wem (Person oder Quelle), Auslöser, wann. */
  lastMove: string;
  /** Wie oft seit der letzten Spalte im Ablauf nachgefasst wurde (rules.followUpCounts). */
  followUps: number;
}

const rowsOf = (res: unknown) => (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];

/** Alle Karten mit Person, Adressen, Spalte, Markierungen, Nachfass-Runden und letzter Bewegung. */
export async function snapshot(db: Db): Promise<DealSnap[]> {
  const counts = await followUpCounts({ db } as Parameters<typeof followUpCounts>[0]);
  const rows = rowsOf(
    await db.execute(sql`
      SELECT d.id, c.name, c.name_key, c.email_norm, s.name AS stage, s.position, d.flags, d.created_at,
        (SELECT array_agg(ce.email_norm) FROM contact_emails ce WHERE ce.contact_id = c.id) AS extra,
        (SELECT concat(coalesce(u.name, e.actor_system), ' · ', coalesce(e.details->>'signal', e.kind), ' · ', to_char(e.created_at, 'DD.MM.YYYY'))
           FROM events e LEFT JOIN users u ON u.id = e.actor_user
           WHERE e.deal_id = d.id AND e.to_stage IS NOT NULL ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS last_move
      FROM deals d JOIN contacts c ON c.id = d.contact_id JOIN stages s ON s.id = d.stage_id`),
  );
  return rows.map((r) => ({
    followUps: counts.get(String(r.id)) ?? 0,
    name: String(r.name ?? ""),
    stage: String(r.stage),
    position: Number(r.position),
    flags: (r.flags as string[]) ?? [],
    createdAt: (r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at))).getTime(),
    emails: [r.email_norm, ...((r.extra as string[] | null) ?? [])].filter((x): x is string => typeof x === "string" && x.length > 0),
    nameKey: String(r.name_key ?? ""),
    lastMove: String(r.last_move ?? ""),
  }));
}

export interface Difference {
  name: string;
  /** Spalte, sonst Markierungen, sonst Zahl der Nachfass-Runden. */
  what: "spalte" | "markierungen" | "nachfassen";
  board: string | null;
  rules: string | null;
  lastMove: string;
}

/**
 * Markierungen, die vom Zeitpunkt der Verarbeitung abhängen statt von den Ereignissen („Absender nicht bestätigt“
 * nur bei Anfragen der letzten 14 Tage): Der Vergleich übergeht sie.
 */
const NOW_DEPENDENT_FLAGS = new Set(["Absender nicht bestätigt"]);
const flagsOf = (d: DealSnap) => d.flags.filter((f) => !NOW_DEPENDENT_FLAGS.has(f)).sort((a, b) => a.localeCompare(b, "de"));
const withFlags = (d: DealSnap) => `${d.stage}${flagsOf(d).length ? ` [${flagsOf(d).join(", ")}]` : ""}`;

/**
 * Vergleicht zwei Stände je Person (gemeinsame Adresse, sonst gleicher Namensschlüssel). Die Karten einer Person
 * werden nach dem Anlegedatum gepaart. Gleich ist eine Karte nur mit derselben Spalte, denselben Markierungen und
 * derselben Zahl an Nachfass-Runden.
 */
export function compare(board: DealSnap[], rules: DealSnap[]): { same: number; differences: Difference[] } {
  const groups = new Map<number, { board: DealSnap[]; rules: DealSnap[] }>();
  const byEmail = new Map<string, number>();
  const byName = new Map<string, number>();
  let next = 0;
  const groupOf = (d: DealSnap, create: boolean): number | null => {
    for (const e of d.emails) if (byEmail.has(e)) return byEmail.get(e)!;
    if (d.nameKey && byName.has(d.nameKey)) return byName.get(d.nameKey)!;
    if (!create) return null;
    const id = next++;
    groups.set(id, { board: [], rules: [] });
    return id;
  };
  const index = (d: DealSnap, id: number) => {
    for (const e of d.emails) if (!byEmail.has(e)) byEmail.set(e, id);
    if (d.nameKey && !byName.has(d.nameKey)) byName.set(d.nameKey, id);
  };
  for (const d of board) {
    const id = groupOf(d, true)!;
    groups.get(id)!.board.push(d);
    index(d, id);
  }
  for (const d of rules) {
    const id = groupOf(d, true)!;
    groups.get(id)!.rules.push(d);
    index(d, id);
  }
  let same = 0;
  const differences: Difference[] = [];
  for (const g of groups.values()) {
    const a = [...g.board].sort((x, y) => x.createdAt - y.createdAt);
    const b = [...g.rules].sort((x, y) => x.createdAt - y.createdAt);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i];
      const y = b[i];
      if (!x || !y || x.position !== y.position) {
        differences.push({ name: (x ?? y)!.name, what: "spalte", board: x?.stage ?? null, rules: y?.stage ?? null, lastMove: x?.lastMove ?? "" });
      } else if (flagsOf(x).join("|") !== flagsOf(y).join("|")) {
        differences.push({ name: x.name, what: "markierungen", board: withFlags(x), rules: withFlags(y), lastMove: x.lastMove });
      } else if (x.followUps !== y.followUps) {
        differences.push({ name: x.name, what: "nachfassen", board: `${x.stage}, ${x.followUps}× nachgefasst`, rules: `${y.stage}, ${y.followUps}× nachgefasst`, lastMove: x.lastMove });
      } else same++;
    }
  }
  return { same, differences: differences.sort((p, q) => p.name.localeCompare(q.name, "de")) };
}

type Step =
  | { order: number; seq: number; kind: "mail"; mail: { mail: MailInput; failed: Error | null; folder: string; direction: "ein" | "aus" } }
  | { order: number; seq: number; kind: "termin"; item: CalendlyItem; step: { at: Date; action: CalendlyAction } }
  | { order: number; seq: number; kind: "rechnung"; inv: FetchedInvoice; at: Date }
  | { order: number; seq: number; kind: "erinnerung"; rem: { art: "nicht_erschienen" | "kein_termin"; days: number; email: string } };

class Verwerfen extends Error {}

export async function verifyBoard(base: Base, opts: { owner: string; log: (line: string) => void; tokenDb?: Db; now?: number }): Promise<{ same: number; differences: Difference[] }> {
  const { leases, busy } = await acquireLeases(base.db, ["postfach", "calendly", "bexio", "zoom"], opts.owner);
  if (busy) throw new Error(`${busy} läuft gerade in einem anderen Prozess; bitte später erneut versuchen`);
  const lease = renewAll(leases);
  let result: { same: number; differences: Difference[] } = { same: 0, differences: [] };
  try {
    const now = opts.now ?? Date.now();
    const board = await snapshot(base.db);
    // Zoom-Entscheide „nicht erschienen“ von heute (Zoom liefert alte Meetings nicht mehr): nur die von Zoom selbst
    const zoomNoShows = new Set(
      rowsOf(
        await base.db.execute(sql`
          SELECT b.calendly_uri FROM bookings b
          WHERE b.kind = 'kennenlernen' AND b.attendance = 'nicht_erschienen' AND b.status <> 'nicht_erschienen'
            AND EXISTS (SELECT 1 FROM events e WHERE e.deal_id = b.deal_id AND e.actor_system = 'zoom' AND e.details->>'signal' = 'nicht_erschienen')`),
      ).map((r) => String(r.calendly_uri)),
    );
    // Verschickte Erinnerungen (gehen über SMTP und liegen darum nicht im Ordner „Gesendet“): an wen und wann
    const reminders = rowsOf(
      await base.db.execute(sql`
        SELECT r.kind, r.step, r.sent_at, c.email_norm FROM reminders r
        JOIN deals d ON d.id = r.deal_id JOIN contacts c ON c.id = d.contact_id
        WHERE r.status = 'gesendet' AND r.sent_at IS NOT NULL AND c.email_norm IS NOT NULL`),
    );
    const t0 = Date.now();
    const mails = await readMailboxAll({ ...base, lease }, { log: opts.log });
    opts.log(`Postfach: ${mails.length} Mails gelesen (${Math.round((Date.now() - t0) / 1000)} s)`);
    const calendly = await fetchCalendlyAll({ ...base, lease }, () => lease.renew());
    const bexio = await fetchBexioAll({ ...base, tokenDb: opts.tokenDb ?? base.db, lease }, () => lease.renew());
    opts.log(`Calendly: ${calendly.items.length} Termine, Bexio: ${bexio.invoices.length} Rechnungen, Zoom: ${zoomNoShows.size} Entscheide „nicht erschienen“, Erinnerungen: ${reminders.length}`);

    const steps: Step[] = [];
    let seq = 0;
    for (const m of mails) steps.push({ order: m.mail.date.getTime(), seq: seq++, kind: "mail", mail: m });
    for (const item of calendly.items) {
      for (const step of calendlySteps(item, now)) {
        // Zoom hat damals entschieden: nicht erschienen statt „vorbei“
        const s2 = step.action === "vorbei" && zoomNoShows.has(item.ev.uri) ? { ...step, action: "nicht_erschienen" as CalendlyAction } : step;
        steps.push({ order: s2.at.getTime(), seq: seq++, kind: "termin", item, step: s2 });
      }
    }
    for (const f of bexio.invoices) for (const t of invoiceSteps(f, now)) steps.push({ order: t.at.getTime(), seq: seq++, kind: "rechnung", inv: t.inv, at: t.at });
    for (const r of reminders) {
      const at = r.sent_at instanceof Date ? r.sent_at : new Date(String(r.sent_at));
      steps.push({ order: at.getTime(), seq: seq++, kind: "erinnerung", rem: { art: r.kind as "nicht_erschienen" | "kein_termin", days: Number(r.step), email: String(r.email_norm) } });
    }
    steps.sort((a, b) => a.order - b.order || a.seq - b.seq);
    const { autoCloseDays, followUpDays, maxFollowUps } = await readValues(base.db, "general");

    await base.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      const s = { ...base, db, tokenDb: opts.tokenDb, lease };
      await wipe(db);
      const dealIds = new Map<string, string | null>();
      let day = "";
      let n = 0;
      for (const st of steps) {
        // Was der Betrieb zwischen den Ereignissen tut: Fristen und verpasste Termine vor jedem Ereignis, Rechnungen am Tagesbeginn
        const d = new Date(st.order).toISOString().slice(0, 10);
        await dayRules(s, new Date(st.order), { autoCloseDays, followUpDays, maxFollowUps }, d !== day);
        day = d;
        if (++n % 100 === 0) await lease.renew();
        if (st.kind === "mail") {
          await ingestMail(s, st.mail.mail, st.mail.failed, { folder: st.mail.folder, uid: null, direction: st.mail.direction, calendlyApiActive: true, catchUp: false });
        } else if (st.kind === "termin") {
          await applyCalendlyStep(s, st.item, st.step, dealIds);
        } else if (st.kind === "rechnung") {
          await applyFetchedInvoice({ ...s, at: st.at }, st.inv, bexio.currencies);
        } else {
          const contactId = await contactByEmail(s, st.rem.email);
          const deal = contactId ? await openDeal(s, contactId) : null;
          if (deal) await applyReminderToBoard(s, { dealId: deal.id, kind: st.rem.art, step: 0, days: st.rem.days }, new Date(st.order));
        }
      }
      await dayRules(s, new Date(now), { autoCloseDays, followUpDays, maxFollowUps });
      result = compare(board, await snapshot(db));
      throw new Verwerfen();
    });
  } catch (err) {
    if (!(err instanceof Verwerfen)) throw err;
  } finally {
    await Promise.all(leases.map((l) => l.release().catch(() => {})));
  }
  opts.log(`Gleich: ${result.same} Karten. Abweichungen: ${result.differences.length}. Alles verworfen, nichts gespeichert.`);
  return result;
}
