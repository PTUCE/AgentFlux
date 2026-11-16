/**
 * Automatische Erinnerungen an Interessierte, über ein eigenes Mailkonto (Einstellungen →
 * Erinnerungen). Zwei Arten, je ein- und ausschaltbar, mit eigenen Zeitabständen und Texten:
 *  - „nicht_erschienen“: Karte in „Nicht erschienen“. Auslöser = seit wann sie dort liegt; Bitte, einen neuen Termin
 *    zu buchen.
 *  - „kein_termin“: Karte in „Neue Anfrage“, „Nachfassen“ oder „Nachgefasst“, für die nie ein Kennenlerngespräch
 *    gebucht war und die nie weiter im Ablauf stand. Auslöser = Eingang der Anfrage; Bitte, einen Termin zu buchen.
 *
 * Regeln:
 *  - Jeder Schritt (Tage nach dem Auslöser) geht einmal hinaus, protokolliert in „reminders“ (eindeutig je Karte, Art,
 *    Auslöser und Tagen; die Tage, nicht die Stelle in der Liste: Wer die Liste ändert, bekommt nichts doppelt).
 *    Ist ein Schritt mehr als GRACE_MS überfällig (z. B. Erinnerungen erst später eingeschaltet), wird er
 *    übersprungen. Sind mehrere Schritte fällig, geht nur der späteste hinaus; frühere als ein schon verschickter nie.
 *  - Keine Erinnerung, wenn sie seit dem Auslöser selbst geschrieben hat, wenn der Absender der Anfrage nicht bestätigt
 *    ist, an Adressen des Teams oder öfter als einmal in MIN_GAP_MS an dieselbe Karte.
 *  - Versand nur Montag bis Freitag, 8 bis 18 Uhr Zürcher Zeit, höchstens MAX_PER_RUN je Lauf und MAX_PER_DAY in
 *    24 Stunden (Schutz, falls jemand über das Kontaktformular viele fremde Adressen einträgt); je Adresse höchstens
 *    eine Erinnerung in MIN_GAP_MS, auch über mehrere Karten derselben Person.
 *  - Auf dem Board wirkt eine Erinnerung wie dieselbe Mail von Hand: aus „Nachfassen“ nach „Nachgefasst“, in „Neue
 *    Anfrage“ die Markierung „eingeladen“; sie zählt als Aktivität. In „Nicht erschienen“ bleibt die Karte, bis sie
 *    neu bucht.
 *  - Lehnt der Server nur die Empfängeradresse ab, folgt beim nächsten Lauf ein neuer Versuch, höchstens
 *    MAX_ATTEMPTS. Ist der Zugang aus, nicht eingerichtet, der Server nicht erreichbar, die Anmeldung, der Absender
 *    oder der Inhalt abgelehnt, bricht der Lauf ab, ohne einen Versuch zu verbrauchen. Antwortet der Server nicht
 *    mehr, nachdem er die Mail vielleicht schon angenommen hatte, oder bricht ein Lauf mitten im Versand ab, gilt der
 *    Schritt als verschickt (lieber eine Erinnerung zu wenig als zwei).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import { readValues, type SectionValues } from "../settings/store.ts";
import { MailError, sendReminderMail } from "../mail/reminders.ts";

export { MailError };
import { fmtAppointment } from "../ops/timeline.ts";
import { dealById, FLAG_CANCELED, FLAG_FOLLOWED, FLAG_NOSHOW, FLAG_RESCHEDULE, FOLLOW_UP_POS, isInternal, logEvent, moveDeal, STAGE, stageIdsByPos } from "./rules.ts";
import { acquireLease, markRun } from "./state.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export const REMINDERS = "erinnerung";
export type ReminderKind = "nicht_erschienen" | "kein_termin";
export const REMINDER_KINDS: readonly ReminderKind[] = ["nicht_erschienen", "kein_termin"];

const DAY_MS = 86_400_000;
/** Ein Schritt, der mehr als so lange überfällig ist, wird übersprungen (deckt ein Wochenende ab). */
export const GRACE_MS = 3 * DAY_MS;
/** Höchstens so viele Erinnerungen je Lauf (stündlich) und in 24 Stunden. */
export const MAX_PER_RUN = 20;
export const MAX_PER_DAY = 40;
export const MAX_ATTEMPTS = 3;
/** Höchstens eine Erinnerung je Karte in dieser Zeit, gleich welcher Art. */
const MIN_GAP_MS = 20 * 3_600_000;
/** Absender der Anfrage nicht bestätigt (möglicherweise gefälschte Anfrage): keine Erinnerung. */
const FLAG_UNVERIFIED = "Absender nicht bestätigt";

/** „3, 10“ → [3, 10] (sortiert, ohne Doppel). */
export function parseDays(v: string): number[] {
  return [...new Set(v.split(/[,;\s]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 120))].sort((a, b) => a - b).slice(0, 5);
}

const ZRH = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", weekday: "short", hour: "2-digit", hourCycle: "h23" });

/** Versand nur Montag bis Freitag, 8 bis 18 Uhr Zürcher Zeit. */
export function inSendWindow(now: Date): boolean {
  const p = Object.fromEntries(ZRH.formatToParts(now).map((x) => [x.type, x.value]));
  const hour = Number(p.hour);
  return !["Sat", "Sun"].includes(p.weekday ?? "") && hour >= 8 && hour < 18;
}

/** Auslöser auf die Sekunde gekürzt: derselbe Zeitpunkt ergibt immer dieselbe Kennung. */
const second = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000);

export interface Candidate {
  dealId: string;
  kind: ReminderKind;
  triggerAt: Date;
  /** Die wievielte Erinnerung nach der aktuellen Liste (nur zur Anzeige). */
  step: number;
  /** Tage nach dem Auslöser. */
  days: number;
  dueAt: Date;
  name: string;
  email: string;
  stagePos: number;
  /** Verpasster Termin (nur „nicht_erschienen“), z. B. „Do 28.11., 10:00“. */
  termin: string | null;
}

interface Row {
  id: string;
  trigger: Date;
  name: string;
  email: string | null;
  flags: string[];
  position: number;
}

const rowsOf = (res: unknown) => (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
const toDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));

/** Karten, für die eine Art grundsätzlich in Frage kommt (ohne Zeitpunkt der Schritte). */
async function eligible(s: S, kind: ReminderKind): Promise<Row[]> {
  const [ne, anfrage, nachfassen, nachgefasst] = await stageIdsByPos(s, [STAGE.nicht_erschienen, STAGE.anfrage, STAGE.nachfassen, STAGE.nachgefasst]);
  // Stufen, die zeigen, dass schon ein Kennenlerngespräch gebucht war oder es weiterging
  const progress = await stageIdsByPos(s, [STAGE.gebucht, STAGE.nicht_erschienen, STAGE.gefuehrt, STAGE.angebot, STAGE.gewonnen, STAGE.bezahlt]);
  const list = (ids: number[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);
  const res =
    kind === "nicht_erschienen"
      ? await s.db.execute(sql`
          SELECT d.id, d.stage_since AS trigger, c.name, c.email, d.flags, st.position
          FROM deals d JOIN contacts c ON c.id = d.contact_id JOIN stages st ON st.id = d.stage_id
          WHERE d.stage_id = ${ne!}`)
      : await s.db.execute(sql`
          SELECT d.id, d.created_at AS trigger, c.name, c.email, d.flags, st.position
          FROM deals d JOIN contacts c ON c.id = d.contact_id JOIN stages st ON st.id = d.stage_id
          WHERE d.stage_id IN (${list([anfrage!, nachfassen!, nachgefasst!])})
            AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.deal_id = d.id AND b.kind = 'kennenlernen')
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.deal_id = d.id AND e.to_stage IN (${list(progress)}))`);
  const out: Row[] = [];
  for (const r of rowsOf(res)) {
    const row: Row = { id: String(r.id), trigger: second(toDate(r.trigger)), name: String(r.name ?? ""), email: r.email ? String(r.email).trim().toLowerCase() : null, flags: (r.flags as string[]) ?? [], position: Number(r.position) };
    if (!row.email || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(row.email)) continue;
    if (row.flags.includes(FLAG_UNVERIFIED)) continue;
    if (kind === "kein_termin" && [FLAG_NOSHOW, FLAG_CANCELED, FLAG_RESCHEDULE].some((f) => row.flags.includes(f))) continue;
    if (await isInternal(s, row.email)) continue;
    out.push(row);
  }
  if (!out.length) return out;
  // Hat sie seit dem Auslöser selbst geschrieben? Dann führt ein Mensch das Gespräch: keine automatische Erinnerung.
  const wrote = rowsOf(
    await s.db.execute(sql`
      SELECT e.deal_id, max(e.received_at) AS last FROM emails e
      WHERE e.deal_id IN (${sql.join(out.map((r) => sql`${r.id}::uuid`), sql`, `)}) AND e.direction = 'ein' AND e.kind = 'eingang'
      GROUP BY e.deal_id`),
  );
  const lastMail = new Map(wrote.map((r) => [String(r.deal_id), toDate(r.last).getTime()]));
  return out.filter((r) => !((lastMail.get(r.id) ?? 0) > r.trigger.getTime() + 60_000));
}

interface Sent {
  dealId: string;
  kind: string;
  triggerAt: Date;
  step: number;
  status: string;
  attempts: number;
  sentAt: Date | null;
  createdAt: Date;
}

async function history(s: S, dealIds: string[]): Promise<Sent[]> {
  if (!dealIds.length) return [];
  const r = schema.reminders;
  return s.db
    .select({ dealId: r.dealId, kind: r.kind, triggerAt: r.triggerAt, step: r.step, status: r.status, attempts: r.attempts, sentAt: r.sentAt, createdAt: r.createdAt })
    .from(r)
    .where(inArray(r.dealId, dealIds));
}

/** Letzter vergangener Kennenlerntermin einer Karte, für {termin}. */
async function missedAppointment(s: S, dealId: string, now: Date): Promise<string | null> {
  const b = schema.bookings;
  const [row] = await s.db
    .select({ startAt: b.startAt })
    .from(b)
    .where(and(eq(b.dealId, dealId), eq(b.kind, "kennenlernen"), sql`${b.status} <> 'abgesagt'`, sql`${b.startAt} <= ${now.toISOString()}::timestamptz`))
    .orderBy(desc(b.startAt))
    .limit(1);
  return row ? fmtAppointment(row.startAt, now) : null;
}

export interface Planned extends Candidate {
  /** fällig (jetzt) oder später (Vorschau). */
  due: boolean;
}

/**
 * Was je Karte als Nächstes ansteht: der späteste fällige Schritt (höchstens GRACE_MS überfällig) oder, für die
 * Vorschau, der nächste kommende innerhalb von horizonMs. Schon verschickte Schritte, spätere als schon verschickte und
 * Schritte mit MAX_ATTEMPTS Fehlversuchen fallen weg.
 */
export async function plan(s: S, now: Date, kinds: { kind: ReminderKind; days: number[] }[], horizonMs = 0): Promise<Planned[]> {
  const out: Planned[] = [];
  for (const { kind, days } of kinds) {
    if (!days.length) continue;
    const rows = await eligible(s, kind);
    const sent = await history(s, rows.map((r) => r.id));
    for (const r of rows) {
      const mine = sent.filter((x) => x.dealId === r.id && x.kind === kind && Math.abs(x.triggerAt.getTime() - r.trigger.getTime()) < 1000);
      // reminders.step = Tage nach dem Auslöser: verschickt (oder aufgegeben) bis zu so vielen Tagen
      const done = Math.max(0, ...mine.filter((x) => x.status !== "fehler" || x.attempts >= MAX_ATTEMPTS).map((x) => x.step));
      const steps = days.map((d, i) => ({ step: i + 1, days: d, dueAt: new Date(r.trigger.getTime() + d * DAY_MS) })).filter((x) => x.days > done);
      const dueNow = steps.filter((x) => x.dueAt.getTime() <= now.getTime()).at(-1);
      const pick = dueNow && now.getTime() - dueNow.dueAt.getTime() <= GRACE_MS ? { ...dueNow, due: true } : null;
      const next = !pick && horizonMs > 0 ? steps.find((x) => x.dueAt.getTime() > now.getTime() && x.dueAt.getTime() <= now.getTime() + horizonMs) : undefined;
      const chosen = pick ?? (next ? { ...next, due: false } : null);
      if (!chosen) continue;
      out.push({
        dealId: r.id,
        kind,
        triggerAt: r.trigger,
        step: chosen.step,
        days: chosen.days,
        dueAt: chosen.dueAt,
        due: chosen.due,
        name: r.name,
        email: r.email!,
        stagePos: r.position,
        termin: kind === "nicht_erschienen" ? await missedAppointment(s, r.id, now) : null,
      });
    }
  }
  return out.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
}

export type ReminderSettings = SectionValues<"erinnerung">;

/** Eingeschaltete Arten mit ihren Tagen (probe: alle, auch ausgeschaltete). */
export function activeKinds(cfg: ReminderSettings, all = false): { kind: ReminderKind; days: number[] }[] {
  const out: { kind: ReminderKind; days: number[] }[] = [];
  if (all || cfg.noShowEnabled) out.push({ kind: "nicht_erschienen", days: parseDays(cfg.noShowDays) });
  if (all || cfg.noBookingEnabled) out.push({ kind: "kein_termin", days: parseDays(cfg.noBookingDays) });
  return out;
}

export interface ReminderRun {
  skipped?: "aus" | "ausserhalb";
  due: number;
  sent: number;
  failed: number;
  errors: string[];
  planned: Planned[];
}

/** Holt sich einen Schritt (neu oder Wiederholung nach Fehler). null: schon verschickt oder vergeben. */
async function claim(s: S, c: Candidate, now: Date): Promise<string | null> {
  const r = schema.reminders;
  const [inserted] = await s.db
    .insert(r)
    .values({ dealId: c.dealId, kind: c.kind, triggerAt: c.triggerAt, step: c.days, dueAt: c.dueAt, status: "sendet", createdAt: now })
    .onConflictDoNothing()
    .returning({ id: r.id });
  if (inserted) return inserted.id;
  const [retry] = await s.db
    .update(r)
    .set({ status: "sendet", attempts: sql`${r.attempts} + 1`, error: null, createdAt: now })
    .where(and(eq(r.dealId, c.dealId), eq(r.kind, c.kind), eq(r.triggerAt, c.triggerAt), eq(r.step, c.days), eq(r.status, "fehler"), sql`${r.attempts} < ${MAX_ATTEMPTS}`))
    .returning({ id: r.id });
  return retry?.id ?? null;
}

/** Nichts verschickt und der Fehler trifft jede Mail: den Versuch zurückgeben (neu belegt: Zeile weg). */
async function release(s: S, id: string, message: string) {
  const r = schema.reminders;
  const [row] = await s.db.select({ attempts: r.attempts }).from(r).where(eq(r.id, id));
  if (row && row.attempts <= 1) await s.db.delete(r).where(eq(r.id, id));
  else await s.db.update(r).set({ status: "fehler", attempts: sql`${r.attempts} - 1`, error: message.slice(0, 300) }).where(eq(r.id, id));
}

/**
 * Wie dieselbe Mail von Hand: aus „Nachfassen“ nach „Nachgefasst“, in „Neue Anfrage“ die Markierung „eingeladen“.
 * Auch für den Vergleichslauf (verify.ts), der verschickte Erinnerungen nachspielt.
 */
export async function applyReminderToBoard(s: Pick<S, "db" | "fieldKey" | "broadcaster">, c: Pick<Candidate, "dealId" | "kind" | "step" | "days">, at: Date) {
  const t = { ...s, at };
  const deal = await dealById(t, c.dealId);
  // In „Nachfassen“ oder „Nachgefasst“ zählt die Erinnerung als eine Runde Nachfassen (rules.followUpCounts)
  await logEvent(t, c.dealId, "erinnerung", "erinnerung", { art: c.kind, schritt: c.step, tage: c.days, ...(deal && FOLLOW_UP_POS.has(deal.actualPos) ? { nachfassen: true } : {}) });
  if (!deal) return;
  if (deal.actualPos === STAGE.nachfassen) await moveDeal(t, deal, STAGE.nachgefasst, "erinnerung", { signal: "erinnerung" });
  else if (deal.actualPos === STAGE.anfrage) await moveDeal(t, deal, null, "erinnerung", { addFlags: [FLAG_FOLLOWED], signal: "erinnerung" });
  await s.broadcaster.publish({ type: "deal.changed", dealId: c.dealId });
}

/**
 * Ein Lauf: fällige Erinnerungen verschicken. probe: nur zeigen, was fällig wäre (auch ausgeschaltete Arten,
 * ausserhalb der Versandzeit), ohne zu verschicken und ohne etwas zu schreiben.
 */
export async function runReminders(s: S, opts: { now?: Date; probe?: boolean } = {}): Promise<ReminderRun> {
  const now = opts.now ?? new Date();
  const cfg = await readValues(s.db, "erinnerung");
  const result: ReminderRun = { due: 0, sent: 0, failed: 0, errors: [], planned: [] };
  if (!opts.probe && !cfg.enabled) return { ...result, skipped: "aus" };
  if (!opts.probe && !inSendWindow(now)) return { ...result, skipped: "ausserhalb" };
  const planned = (await plan(s, now, activeKinds(cfg, opts.probe))).filter((p) => p.due);
  result.due = planned.length;
  result.planned = planned;
  if (opts.probe) return result;

  // Nie zwei Erinnerungen kurz hintereinander an dieselbe Karte oder Adresse (auch nicht zwei Arten am selben Tag)
  const rm = schema.reminders;
  const since = (ms: number) => sql`${rm.createdAt} > ${new Date(now.getTime() - ms).toISOString()}::timestamptz AND ${rm.status} <> 'fehler'`;
  const recentRows = await s.db
    .select({ dealId: rm.dealId, email: schema.contacts.emailNorm })
    .from(rm)
    .innerJoin(schema.deals, eq(schema.deals.id, rm.dealId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .where(since(MIN_GAP_MS));
  const recent = new Set(recentRows.flatMap((r) => [r.dealId, r.email ?? ""]).filter(Boolean));
  const [{ value: today } = { value: 0 }] = await s.db.select({ value: sql<number>`count(*)::int` }).from(rm).where(since(DAY_MS));
  let budget = MAX_PER_DAY - Number(today);
  for (const c of planned) {
    if (result.sent + result.failed >= MAX_PER_RUN || budget <= 0) break;
    if (recent.has(c.dealId) || recent.has(c.email)) continue;
    const id = await claim(s, c, now);
    if (!id) continue;
    recent.add(c.dealId);
    recent.add(c.email);
    budget--;
    const subject = c.kind === "nicht_erschienen" ? cfg.noShowSubject : cfg.noBookingSubject;
    const text = c.kind === "nicht_erschienen" ? cfg.noShowText : cfg.noBookingText;
    try {
      await sendReminderMail(s.db, s.fieldKey, { to: c.email, name: c.name, termin: c.termin, link: cfg.bookingLink, subject, text });
    } catch (err) {
      const kind = err instanceof MailError ? err.kind : "unclear";
      const message = err instanceof MailError ? err.message : "Unerwarteter Fehler beim Versand.";
      result.failed++;
      if (!result.errors.includes(message)) result.errors.push(message);
      if (kind === "recipient") {
        // Nur diese Adresse abgelehnt: neuer Versuch beim nächsten Lauf (höchstens MAX_ATTEMPTS), weiter mit der nächsten
        await s.db.update(rm).set({ status: "fehler", error: message.slice(0, 300) }).where(eq(rm.id, id));
        continue;
      }
      if (kind === "unclear") {
        // Vielleicht schon angekommen: nicht wiederholen (lieber eine zu wenig als zwei), Lauf beenden
        await s.db.update(rm).set({ status: "fehler", attempts: MAX_ATTEMPTS, error: message.slice(0, 300) }).where(eq(rm.id, id));
        break;
      }
      // Zugang aus, nicht eingerichtet, Server, Anmeldung, Absender oder Inhalt abgelehnt: trifft jede Mail genauso.
      // Nichts verschickt: Versuch zurückgeben und den Lauf beenden.
      await release(s, id, message);
      break;
    }
    const sentAt = opts.now ?? new Date();
    await s.db.update(rm).set({ status: "gesendet", sentAt, error: null }).where(eq(rm.id, id));
    result.sent++;
    await applyReminderToBoard(s, c, sentAt);
  }
  return result;
}

/** Beispiel-Werte für eine Testmail: so sieht die Erinnerung aus. */
export const TEST_SAMPLE = { name: "Anna Beispiel", termin: "Do 3.12., 10:00" } as const;
const testSent: number[] = [];

/**
 * Testmail einer Erinnerung an die Testadresse aus den Einstellungen (nie an eine Karte), mit Beispiel-Werten für die
 * Platzhalter. Geht auch bei ausgeschalteten Erinnerungen, braucht aber einen eingerichteten Mailversand. Höchstens
 * 10 je Stunde. Gibt die Adresse zurück.
 */
export async function sendTestReminder(s: S, kind: ReminderKind): Promise<string> {
  const cfg = await readValues(s.db, "erinnerung");
  if (!cfg.testAddress) throw new MailError("Bitte zuerst die Adresse für Testmails eintragen und speichern.");
  const now = Date.now();
  while (testSent.length && testSent[0]! < now - 3_600_000) testSent.shift();
  if (testSent.length >= 10) throw new MailError("Höchstens 10 Testmails pro Stunde. Bitte später nochmals.");
  testSent.push(now);
  const noShow = kind === "nicht_erschienen";
  await sendReminderMail(s.db, s.fieldKey, {
    to: cfg.testAddress,
    name: TEST_SAMPLE.name,
    termin: noShow ? TEST_SAMPLE.termin : null,
    link: cfg.bookingLink,
    subject: noShow ? cfg.noShowSubject : cfg.noBookingSubject,
    text: noShow ? cfg.noShowText : cfg.noBookingText,
    test: true,
  });
  return cfg.testAddress;
}

/**
 * Stündlicher Aufruf aus dem Abgleich (nur mit SYNC_LIVE=1): unter der Sperre „erinnerung“, nie zwei Läufe
 * gleichzeitig, auch nicht mit der Kommandozeile. Ausgeschaltet oder ausserhalb der Versandzeit: nichts.
 */
export async function reminderTick(s: S, owner: string, now = new Date()): Promise<ReminderRun | null> {
  const lease = await acquireLease(s.db, REMINDERS, owner);
  if (!lease) return null;
  try {
    const r = await runReminders(s, { now });
    if (!r.skipped) await markRun(s, REMINDERS, r.failed && !r.sent ? { ok: false, error: r.errors.join(" ") } : { ok: true });
    return r;
  } finally {
    await lease.release().catch(() => {});
  }
}
