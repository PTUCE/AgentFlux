import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { generateKeyBetween } from "fractional-indexing";
import { schema } from "@crm/db";
import { normPhone, senderGroup } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { encryptField, encryptOptional, decryptField } from "../fieldCrypto.ts";
import { isFullName, nameKeyOf, nameWords, prettyName } from "./names.ts";

/**
 * Spalten nach Position (Startdaten in 0001_init.sql, „Nachfassen“ seit 0009_nachfassen.sql, „Nicht erschienen“ und
 * „Nachgefasst“ seit 0016_spalten_nachgefasst_nicht_erschienen.sql).
 */
export const STAGE = { anfrage: 1, gebucht: 2, nicht_erschienen: 3, gefuehrt: 4, angebot: 5, nachfassen: 6, nachgefasst: 7, gewonnen: 8, bezahlt: 9, verloren: 10 } as const;
export type StageKey = keyof typeof STAGE;
/** Schlüssel einer Spalte nach Position (für das Board). */
export const STAGE_KEY_BY_POS: ReadonlyMap<number, StageKey> = new Map(Object.entries(STAGE).map(([k, v]) => [v, k as StageKey]));

export type Actor = "postfach" | "calendly" | "bexio" | "zoom" | "abgleich" | "erinnerung";

/** Markierung für Karten, die nach langer Zeit ohne Aktivität automatisch nach „Verloren“ gingen. */
export const FLAG_STALE = "ohne Rückmeldung";
/** Die Person hat das Kennenlerngespräch selbst abgesagt (nicht verschoben): „Verloren“, bis sie wieder bucht. */
export const FLAG_CANCELED = "Termin abgesagt";
/** Wir haben das Kennenlerngespräch abgesagt: „Nachfassen“, ein neuer Termin muss her. */
export const FLAG_RESCHEDULE = "Termin neu ansetzen";
/** Einladung oder Mail an eine Person in „Neue Anfrage“ oder „Nachfassen“ verschickt. */
export const FLAG_FOLLOWED = "nachgefasst";
/** Nicht zum Kennenlerngespräch erschienen (Zoom, Calendly oder von Hand). */
export const FLAG_NOSHOW = "nicht erschienen";
export const FLAG_STORNO = "Rechnung storniert";
/** Ein geführtes Gespräch oder mehr: „nicht erschienen“ ist überholt. */
const PAST_MEETING_POS: ReadonlySet<number> = new Set<number>([STAGE.gefuehrt, STAGE.angebot, STAGE.gewonnen, STAGE.bezahlt]);
/** Markierungen, die eine Karte in „Verloren“ wieder aufleben lassen, sobald sich etwas tut. */
export const REVIVE_FLAGS: readonly string[] = [FLAG_STALE, FLAG_CANCELED, FLAG_STORNO];
/** Davon: nur ein Schritt vorwärts holt die Karte zurück, keine blosse Antwort (Rechnung storniert). */
export const NO_REPLY_REVIVE_FLAGS: readonly string[] = [FLAG_STORNO];
/** Laufende Kundin: Aktivität auf ihrer Karte in „Gewonnen“ oder „Bezahlt“ innerhalb so vieler Tage. */
export const ACTIVE_CUSTOMER_DAYS = 90;
/**
 * Nebenspalten ausserhalb des Ablaufs: „Nicht erschienen“, „Nachfassen“, „Nachgefasst“. Karten dort zählen für
 * automatische Bewegungen als Stufe 0: Jedes Ereignis, das vorwärts bewegt (Anfrage, Termin, Angebot, Zusage,
 * Zahlung), holt sie in den Ablauf zurück.
 */
export const SIDE_POS: ReadonlySet<number> = new Set<number>([STAGE.nicht_erschienen, STAGE.nachfassen, STAGE.nachgefasst]);
/** Spalten des Nachfassens: Eine Mail von uns (oder eine Erinnerung) zählt hier als Nachfassen. */
export const FOLLOW_UP_POS: ReadonlySet<number> = new Set<number>([STAGE.nachfassen, STAGE.nachgefasst]);
/** Höchstens so oft nachfassen, wenn in den Einstellungen nichts steht. */
export const DEFAULT_MAX_FOLLOW_UPS = 3;
/** Spalten, in denen eine Karte als abgeschlossen gilt (closed_at gesetzt): Bezahlt, Verloren. */
export const CLOSED_POS: ReadonlySet<number> = new Set<number>([STAGE.bezahlt, STAGE.verloren]);
/** Fortschritt im Ablauf: Markierungen aus früheren Schritten (nachgefasst, neu ansetzen) fallen weg. */
const PROGRESS_POS: ReadonlySet<number> = new Set<number>([STAGE.gebucht, STAGE.gefuehrt, STAGE.angebot, STAGE.gewonnen, STAGE.bezahlt]);
const DAY_MS = 86_400_000;

export const SYNC_SINCE = new Date("2026-01-01T00:00:00+01:00");
export const SYNC_SINCE_DAY = "2026-01-01";

export interface DealRef {
  id: string;
  contactId: string;
  /** Position für automatische Bewegungen: 0 bei „Nachfassen“ und wieder belebbaren Karten in „Verloren“. */
  stagePos: number;
  /** Tatsächliche Position der Spalte. */
  actualPos: number;
  stageId: number;
  flags: string[];
  version: number;
}

/** at: Zeitpunkt des Ereignisses, das gerade verarbeitet wird (fehlt: jetzt). */
type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { at?: Date | undefined };

/** Zeitpunkt des Ereignisses; nie in der Zukunft (falsche Uhr beim Absender). */
export function when(s: { at?: Date | undefined }): Date {
  const now = Date.now();
  return s.at && Number.isFinite(s.at.getTime()) && s.at.getTime() < now ? s.at : new Date(now);
}

const tsParam = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export async function encJson(s: Pick<Services, "fieldKey">, value: unknown, context: string) {
  return encryptField(s.fieldKey, JSON.stringify(value), context);
}

export async function decJson<T>(s: Pick<Services, "fieldKey">, data: Uint8Array | null, context: string): Promise<T | null> {
  return data ? (JSON.parse(await decryptField(s.fieldKey, data, context)) as T) : null;
}

async function stages(s: S) {
  const rows = await s.db.select().from(schema.stages).orderBy(asc(schema.stages.position));
  const byPos = new Map(rows.map((r) => [r.position, r]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return { byPos, byId };
}

/** Person zu einer E-Mail-Adresse (Haupt- oder weitere Adresse). */
export async function contactByEmail(s: S, emailNorm: string | null): Promise<string | null> {
  if (!emailNorm) return null;
  const [main] = await s.db.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.emailNorm, emailNorm)).limit(1);
  if (main) return main.id;
  const [extra] = await s.db.select({ id: schema.contactEmails.contactId }).from(schema.contactEmails).where(eq(schema.contactEmails.emailNorm, emailNorm)).limit(1);
  return extra?.id ?? null;
}

/**
 * Person über den vollen Namen: nur wenn genau eine Person im Tool denselben Namen (mindestens Vor- und Nachname,
 * Schreibweise und Reihenfolge egal) trägt. Sonst null – lieber eine Karte zu viel als zwei Personen vermischt.
 */
export async function contactByName(s: S, name: string | null | undefined): Promise<string | null> {
  if (!isFullName(name)) return null;
  const key = nameKeyOf(name);
  const rows = await s.db.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.nameKey, key)).limit(2);
  return rows.length === 1 ? rows[0]!.id : null;
}

/**
 * Person zu Adresse und Name: zuerst über die Adresse, sonst über den eindeutigen vollen Namen. Im zweiten Fall
 * wird die Adresse der Person als weitere Adresse zugeordnet (z. B. Formular mit privater, Calendly mit
 * geschäftlicher Adresse).
 */
export async function findContact(s: S, emailNorm: string | null, name: string | null | undefined): Promise<string | null> {
  const byEmail = await contactByEmail(s, emailNorm);
  if (byEmail) return byEmail;
  const byName = await contactByName(s, name);
  if (byName && emailNorm) await addContactEmail(s, byName, emailNorm);
  return byName;
}

/**
 * Ersetzt einen unvollständigen Namen (nur ein Wort, z. B. „Celia“ aus dem Formular oder „Info“ aus der Adresse)
 * durch einen vollständigeren aus einer späteren Quelle (Calendly, Bexio, Anzeigename). Nie, wenn der Name von
 * Hand gesetzt wurde. Trägt genau eine andere Person schon diesen vollen Namen, ist es dieselbe Person: Sie werden
 * zusammengeführt (mergeContacts). Gibt die Kennung der Person zurück, die danach gilt.
 */
export async function upgradeName(s: S, contactId: string, candidate: string | null | undefined): Promise<string> {
  const name = prettyName(candidate);
  if (!isFullName(name)) return contactId;
  const [c] = await s.db.select({ name: schema.contacts.name, nameAuto: schema.contacts.nameAuto }).from(schema.contacts).where(eq(schema.contacts.id, contactId));
  if (!c || !c.nameAuto || nameWords(c.name) >= 2) return contactId;
  const key = nameKeyOf(name);
  const others = await s.db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(and(eq(schema.contacts.nameKey, key), sql`${schema.contacts.id} <> ${contactId}`))
    .limit(2);
  if (others.length === 1) {
    await mergeContacts(s, others[0]!.id, contactId);
    return others[0]!.id;
  }
  await s.db.update(schema.contacts).set({ name, nameKey: key }).where(eq(schema.contacts.id, contactId));
  return contactId;
}

/**
 * Führt Person `drop` in Person `keep` zusammen: Karten und weitere Adressen gehen über, die Hauptadresse von
 * `drop` wird eine weitere Adresse von `keep`, eine fehlende Telefonnummer wird übernommen; danach wird `drop`
 * gelöscht. Karten selbst bleiben unverändert (der Verlauf ist nur ergänzbar).
 */
export async function mergeContacts(s: S, keep: string, drop: string): Promise<void> {
  if (keep === drop) return;
  const rows = await s.db.select().from(schema.contacts).where(inArray(schema.contacts.id, [keep, drop]));
  const k = rows.find((r) => r.id === keep);
  const d = rows.find((r) => r.id === drop);
  if (!k || !d) return;
  await s.db.transaction(async (tx) => {
    await tx.update(schema.deals).set({ contactId: keep, version: sql`${schema.deals.version} + 1`, updatedAt: new Date() }).where(eq(schema.deals.contactId, drop));
    const extra = await tx.select({ email: schema.contactEmails.emailNorm }).from(schema.contactEmails).where(eq(schema.contactEmails.contactId, drop));
    await tx.delete(schema.contactEmails).where(eq(schema.contactEmails.contactId, drop));
    const emails = new Set([...extra.map((e) => e.email), ...(d.emailNorm ? [d.emailNorm] : [])]);
    for (const email of emails) if (email !== k.emailNorm) await tx.insert(schema.contactEmails).values({ contactId: keep, emailNorm: email }).onConflictDoNothing();
    if (!k.phoneEnc && d.phoneEnc) {
      const phone = await decryptField(s.fieldKey, d.phoneEnc, `contact:${drop}:phone`);
      await tx.update(schema.contacts).set({ phoneEnc: await encryptField(s.fieldKey, phone, `contact:${keep}:phone`) }).where(eq(schema.contacts.id, keep));
    }
    if (d.firstSeenAt < k.firstSeenAt) await tx.update(schema.contacts).set({ firstSeenAt: d.firstSeenAt }).where(eq(schema.contacts.id, keep));
    await tx.delete(schema.contacts).where(eq(schema.contacts.id, drop));
  });
  await s.broadcaster.publish({ type: "board.changed" });
}

/** Adressen des Teams: eigene Domains und die Adressen der Konten im CRM. Sie stehen nie für eine Kundin. */
export async function isInternal(s: S, emailNorm: string | null | undefined): Promise<boolean> {
  if (!emailNorm) return false;
  if (senderGroup(emailNorm) === "eigen") return true;
  const [u] = await s.db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.email}) = ${emailNorm.toLowerCase()}`).limit(1);
  return Boolean(u);
}

type DealRow = typeof schema.deals.$inferSelect;

/** Karte in „Verloren“, die von selbst zurückkommt (ohne Rückmeldung, selbst abgesagt), nicht von Hand verloren. */
const revivableLost = (pos: number, flags: string[]) => pos === STAGE.verloren && flags.some((f) => REVIVE_FLAGS.includes(f));

/** Position für automatische Bewegungen: 0 in den Nebenspalten und bei wieder belebbaren Karten in „Verloren“. */
const autoPos = (pos: number, flags: string[]) => (SIDE_POS.has(pos) || revivableLost(pos, flags) ? 0 : pos);

/**
 * Verweis auf eine Karte. Karten in den Nebenspalten und wieder belebbare Karten in „Verloren“ zählen als Stufe 0:
 * Jedes Ereignis, das vorwärts bewegt (Anfrage, Termin, Angebot, Zusage, Zahlung), holt sie in den Ablauf zurück.
 */
function refOf(d: DealRow, pos: number): DealRef {
  return { id: d.id, contactId: d.contactId, stagePos: autoPos(pos, d.flags), actualPos: pos, stageId: d.stageId, flags: d.flags, version: d.version };
}

/**
 * Offener Vorgang einer Person: der neueste, der weder bezahlt noch verloren ist. Gibt es keinen und ist die
 * neueste Karte automatisch abgeschlossen („ohne Rückmeldung“), dann diese (lebt beim nächsten Schritt wieder auf).
 */
export async function openDeal(s: S, contactId: string): Promise<DealRef | null> {
  const { byId } = await stages(s);
  const rows = await s.db.select().from(schema.deals).where(eq(schema.deals.contactId, contactId)).orderBy(desc(schema.deals.createdAt));
  for (const d of rows) {
    const pos = byId.get(d.stageId)?.position ?? 0;
    if (pos < STAGE.bezahlt) return refOf(d, pos);
  }
  const newest = rows[0];
  if (newest && revivableLost(byId.get(newest.stageId)?.position ?? 0, newest.flags)) return refOf(newest, STAGE.verloren);
  return null;
}

/**
 * Kundin ohne offene Karte: ihre neueste Karte steht in „Bezahlt“. active: mit Aktivität (Mail, Termin, Zahlung) in
 * den letzten ACTIVE_CUSTOMER_DAYS Tagen vor at, also eine Person mit laufendem Auftrag (Coaching, Raten). Sonst null.
 */
export async function customerDeal(s: S, contactId: string, at: Date): Promise<{ deal: DealRef; active: boolean } | null> {
  const { byId } = await stages(s);
  const [d] = await s.db.select().from(schema.deals).where(eq(schema.deals.contactId, contactId)).orderBy(desc(schema.deals.createdAt)).limit(1);
  if (!d || byId.get(d.stageId)?.position !== STAGE.bezahlt) return null;
  return { deal: refOf(d, STAGE.bezahlt), active: d.lastActivityAt.getTime() >= at.getTime() - ACTIVE_CUSTOMER_DAYS * DAY_MS };
}

/** Aktivität auf der Karte innerhalb der letzten ACTIVE_CUSTOMER_DAYS Tage vor at. */
export async function recentlyActive(s: S, dealId: string, at: Date): Promise<boolean> {
  const [d] = await s.db.select({ last: schema.deals.lastActivityAt }).from(schema.deals).where(eq(schema.deals.id, dealId));
  return Boolean(d && d.last.getTime() >= at.getTime() - ACTIVE_CUSTOMER_DAYS * DAY_MS);
}

/** Neueste Karte einer Person, gleich in welcher Spalte. */
export async function latestDeal(s: S, contactId: string): Promise<DealRef | null> {
  const { byId } = await stages(s);
  const [d] = await s.db.select().from(schema.deals).where(eq(schema.deals.contactId, contactId)).orderBy(desc(schema.deals.createdAt)).limit(1);
  return d ? refOf(d, byId.get(d.stageId)?.position ?? 0) : null;
}

export async function dealById(s: S, id: string): Promise<DealRef | null> {
  const { byId } = await stages(s);
  const [d] = await s.db.select().from(schema.deals).where(eq(schema.deals.id, id));
  if (!d) return null;
  return refOf(d, byId.get(d.stageId)?.position ?? 0);
}

/** Position ganz oben in einer Spalte: Neues und zuletzt Bewegtes steht zuoberst. */
async function topOfStage(s: S, stageId: number) {
  const [first] = await s.db.select({ p: schema.deals.position }).from(schema.deals).where(eq(schema.deals.stageId, stageId)).orderBy(asc(schema.deals.position)).limit(1);
  return generateKeyBetween(null, first?.p ?? null);
}

/** Letzte Aktivität einer Karte nachführen (nur vorwärts in der Zeit). */
async function touch(s: S, dealId: string, at: Date) {
  await s.db
    .update(schema.deals)
    .set({ lastActivityAt: sql`GREATEST(${schema.deals.lastActivityAt}, ${tsParam(at)})` })
    .where(eq(schema.deals.id, dealId));
}

/**
 * Eintrag im Verlauf zum Zeitpunkt des Ereignisses. activity: zählt als Aktivität der Person (Mail, Termin,
 * Zahlung) und hält die Karte offen; false für Schritte des Systems selbst (z. B. automatisch abgeschlossen).
 */
export async function logEvent(s: S, dealId: string | null, kind: string, actor: Actor, details: Record<string, unknown> = {}, from?: number, to?: number, activity = true) {
  const at = when(s);
  await s.db.insert(schema.events).values({ dealId, kind, actorSystem: actor, details, fromStage: from ?? null, toStage: to ?? null, createdAt: at });
  if (dealId && activity) await touch(s, dealId, at);
}

/** Legt Person (falls neu) und Karte an. */
export async function createDeal(
  s: S,
  input: { name: string; email: string | null; phone?: string | null; concern?: string | null; budgetRaw?: string | null; budgetNorm?: string | null; stagePos: number; source: "formular" | "email" | "calendly" | "bexio"; flags?: string[]; contactId?: string | null },
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<DealRef> {
  const { byPos } = await stages(s);
  const stage = byPos.get(input.stagePos)!;
  let contactId = input.contactId ?? crypto.randomUUID();
  const dealId = crypto.randomUUID();
  const position = await topOfStage(s, stage.id);
  const at = when(s);
  await s.db.transaction(async (tx) => {
    if (!input.contactId) {
      const name = prettyName(input.name) || input.email || "Unbekannt";
      await tx.insert(schema.contacts).values({
        id: contactId,
        name,
        nameKey: nameKeyOf(name),
        email: input.email,
        emailNorm: input.email?.toLowerCase() ?? null,
        phoneEnc: await encryptOptional(s.fieldKey, input.phone ? normPhone(input.phone) ?? input.phone : null, `contact:${contactId}:phone`),
        firstSeenAt: at,
      });
    } else if (input.name) {
      contactId = await upgradeName({ ...s, db: tx as unknown as typeof s.db }, contactId, input.name);
    }
    await tx.insert(schema.deals).values({
      id: dealId,
      contactId,
      stageId: stage.id,
      position,
      budgetRaw: input.budgetRaw ?? null,
      budgetNorm: input.budgetNorm ?? null,
      concernEnc: await encryptOptional(s.fieldKey, input.concern ?? null, `deal:${dealId}:concern`),
      source: input.source,
      flags: input.flags ?? [],
      createdAt: at,
      stageSince: at,
      lastActivityAt: at,
      closedAt: CLOSED_POS.has(input.stagePos) ? at : null,
    });
    await tx.insert(schema.events).values({ dealId, kind: "angelegt", toStage: stage.id, actorSystem: actor, details, createdAt: at });
  });
  await s.broadcaster.publish({ type: "deal.changed", dealId });
  const flags = input.flags ?? [];
  return { id: dealId, contactId, stagePos: autoPos(input.stagePos, flags), actualPos: input.stagePos, stageId: stage.id, flags, version: 1 };
}

/**
 * Ergänzt fehlende Angaben einer bestehenden Karte (z. B. erst Termin gebucht, danach das Formular geschickt):
 * Anliegen, Budget und Telefon nur, wenn sie noch leer sind. Überschreibt nie etwas.
 */
export async function enrichDeal(
  s: S,
  dealId: string,
  input: { concern?: string | null; budgetRaw?: string | null; budgetNorm?: string | null; phone?: string | null },
  actor: Actor,
): Promise<boolean> {
  const [row] = await s.db
    .select({ concernEnc: schema.deals.concernEnc, budgetRaw: schema.deals.budgetRaw, contactId: schema.deals.contactId, phoneEnc: schema.contacts.phoneEnc })
    .from(schema.deals)
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .where(eq(schema.deals.id, dealId));
  if (!row) return false;
  const dealSet: Partial<typeof schema.deals.$inferInsert> = {};
  if (!row.concernEnc && input.concern) dealSet.concernEnc = await encryptOptional(s.fieldKey, input.concern, `deal:${dealId}:concern`);
  if (!row.budgetRaw && input.budgetRaw) Object.assign(dealSet, { budgetRaw: input.budgetRaw, budgetNorm: input.budgetNorm ?? null });
  const phone = !row.phoneEnc && input.phone ? normPhone(input.phone) ?? input.phone : null;
  if (!Object.keys(dealSet).length && !phone) return false;
  const at = when(s);
  await s.db.transaction(async (tx) => {
    if (Object.keys(dealSet).length) await tx.update(schema.deals).set({ ...dealSet, version: sql`${schema.deals.version} + 1`, updatedAt: new Date() }).where(eq(schema.deals.id, dealId));
    if (phone) await tx.update(schema.contacts).set({ phoneEnc: await encryptOptional(s.fieldKey, phone, `contact:${row.contactId}:phone`) }).where(eq(schema.contacts.id, row.contactId));
    await tx.insert(schema.events).values({ dealId, kind: "bearbeitet", actorSystem: actor, details: { felder: [...Object.keys(dealSet), ...(phone ? ["phone"] : [])], signal: "anfrage" }, createdAt: at });
  });
  await s.broadcaster.publish({ type: "deal.changed", dealId });
  return true;
}

/**
 * Verschiebt eine Karte, standardmässig nur vorwärts. Setzt und entfernt Markierungen.
 * Gibt zurück, ob sich etwas geändert hat.
 *
 * Geschützt über die Versionsnummer der Karte: Hat sie inzwischen jemand anders geändert (z. B. von Hand auf
 * dem Board), wird sie neu geladen und die Entscheidung einmal neu getroffen – vorwärts nur, wenn die Karte
 * dann noch weiter hinten liegt. Eine Bewegung rückwärts (allowBack) entfällt, wenn die Karte inzwischen in
 * einer anderen Spalte liegt als bei der Entscheidung.
 */
export async function moveDeal(
  s: S,
  deal: DealRef,
  targetPos: number | null,
  actor: Actor,
  opts: { allowBack?: boolean; addFlags?: string[]; removeFlags?: string[]; signal: string; details?: Record<string, unknown>; activity?: boolean },
): Promise<boolean> {
  const { byPos } = await stages(s);
  const decidedAt = deal.stagePos;
  const at = when(s);
  const activity = opts.activity !== false;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0 && opts.allowBack === true && deal.stagePos !== decidedAt) return false;
    const move = targetPos !== null && (targetPos > deal.stagePos || (opts.allowBack === true && targetPos !== deal.stagePos));
    const flags = new Set(deal.flags);
    for (const f of opts.removeFlags ?? []) flags.delete(f);
    // Wer aus „Verloren“ oder „Nachfassen“ zurückkommt, ist nicht mehr „ohne Rückmeldung“, „abgesagt“ usw.
    if (move && targetPos !== STAGE.verloren) for (const f of REVIVE_FLAGS) flags.delete(f);
    if (move && PROGRESS_POS.has(targetPos!)) {
      flags.delete(FLAG_RESCHEDULE);
      flags.delete(FLAG_FOLLOWED);
    }
    if (move && PAST_MEETING_POS.has(targetPos!)) flags.delete(FLAG_NOSHOW);
    for (const f of opts.addFlags ?? []) flags.add(f);
    const newFlags = [...flags];
    const flagsChanged = newFlags.length !== deal.flags.length || newFlags.some((f) => !deal.flags.includes(f));
    if (!move && !flagsChanged) return false;
    const target = move ? byPos.get(targetPos!)! : null;
    const updated = await s.db
      .update(schema.deals)
      .set({
        flags: newFlags,
        version: deal.version + 1,
        updatedAt: new Date(),
        ...(activity ? { lastActivityAt: sql`GREATEST(${schema.deals.lastActivityAt}, ${tsParam(at)})` } : {}),
        ...(target
          ? {
              stageId: target.id,
              stageSince: sql`GREATEST(${schema.deals.stageSince}, ${tsParam(at)})`,
              position: await topOfStage(s, target.id),
              closedAt: CLOSED_POS.has(targetPos!) ? at : null,
            }
          : {}),
      })
      .where(and(eq(schema.deals.id, deal.id), eq(schema.deals.version, deal.version)))
      .returning({ id: schema.deals.id });
    if (updated.length) {
      if (target) await logEvent(s, deal.id, "verschoben", actor, { signal: opts.signal, ...(opts.details ?? {}) }, deal.stageId, target.id, activity);
      else await logEvent(s, deal.id, "markiert", actor, { signal: opts.signal, flags: newFlags }, undefined, undefined, activity);
      Object.assign(deal, { flags: newFlags, version: deal.version + 1, ...(target ? { stagePos: autoPos(targetPos!, newFlags), actualPos: targetPos!, stageId: target.id } : {}) });
      await s.broadcaster.publish({ type: "deal.changed", dealId: deal.id });
      return true;
    }
    // Gleichzeitig geändert: neu laden und einmal neu entscheiden
    const fresh = await dealById(s, deal.id);
    if (!fresh) return false;
    Object.assign(deal, fresh);
  }
  console.warn(`Abgleich: Karte gleichzeitig geändert, Bewegung „${opts.signal}“ übersprungen`);
  return false;
}

/** Karten in den Spalten `positions` ohne Aktivität seit `days` Tagen (Stand asOf), ohne gebuchten Termin in der Frist. */
async function idleDeals(s: S, positions: number[], asOf: Date, days: number) {
  const { byPos } = await stages(s);
  const ids = positions.map((p) => byPos.get(p)?.id).filter((x): x is number => x !== undefined);
  const limit = new Date(asOf.getTime() - days * DAY_MS);
  return s.db
    .select({ id: schema.deals.id, lastActivityAt: schema.deals.lastActivityAt })
    .from(schema.deals)
    .where(
      and(
        inArray(schema.deals.stageId, ids),
        lt(schema.deals.lastActivityAt, limit),
        sql`NOT EXISTS (SELECT 1 FROM bookings b WHERE b.deal_id = ${schema.deals.id} AND b.status = 'gebucht' AND b.start_at >= ${tsParam(limit)})`,
      ),
    );
}

const OPEN_FLOW = [STAGE.anfrage, STAGE.gebucht, STAGE.gefuehrt, STAGE.angebot];

/**
 * Wie oft nachgefasst wurde, je Karte: Ereignisse mit details.nachfassen = true (Mail oder Einladung von uns bzw.
 * Erinnerung, während die Karte in „Nachfassen“ oder „Nachgefasst“ lag), gezählt seit die Karte zuletzt im Ablauf
 * stand (jede Bewegung in eine andere Spalte als „Nachfassen“, „Nachgefasst“ oder „Verloren“ beginnt neu).
 */
export async function followUpCounts(s: S, dealIds?: string[]): Promise<Map<string, number>> {
  const keep = await stageIdsByPos(s, [STAGE.nachfassen, STAGE.nachgefasst, STAGE.verloren]);
  const only = dealIds ? (dealIds.length ? sql`AND e.deal_id IN (${sql.join(dealIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`AND false`) : sql``;
  const res = (await s.db.execute(sql`
    SELECT e.deal_id, count(*)::int AS n
    FROM events e
    WHERE e.details->>'nachfassen' = 'true' ${only}
      AND e.created_at >= COALESCE(
        (SELECT max(r.created_at) FROM events r WHERE r.deal_id = e.deal_id AND r.to_stage IS NOT NULL AND r.to_stage NOT IN (${sql.join(keep.map((i) => sql`${i}`), sql`, `)})),
        '-infinity'::timestamptz)
    GROUP BY e.deal_id`)) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
  return new Map(rows.map((r) => [String(r.deal_id), Number(r.n)]));
}

const STALE_CLEARS: string[] = [FLAG_FOLLOWED, FLAG_RESCHEDULE];

export async function closeStale(s: S, asOf: Date, days: number, followUpDays = 0, maxFollowUps = DEFAULT_MAX_FOLLOW_UPS): Promise<number> {
  let moved = 0;
  if (followUpDays >= 1 && (!days || followUpDays < days)) {
    for (const r of await idleDeals(s, OPEN_FLOW, asOf, followUpDays)) {
      const deal = await dealById(s, r.id);
      if (!deal) continue;
      const at = new Date(Math.min(asOf.getTime(), r.lastActivityAt.getTime() + followUpDays * DAY_MS));
      if (await moveDeal({ ...s, at }, deal, STAGE.nachfassen, "abgleich", { signal: "nachfassen", details: { tage: followUpDays }, activity: false })) moved++;
    }
    // Nachgefasst, aber keine Reaktion: nächste Runde Nachfassen, nach der letzten Runde „Verloren“
    const idle = await idleDeals(s, [STAGE.nachgefasst], asOf, followUpDays);
    const counts = await followUpCounts(s, idle.map((r) => r.id));
    for (const r of idle) {
      const deal = await dealById(s, r.id);
      if (!deal || deal.actualPos !== STAGE.nachgefasst) continue;
      const at = new Date(Math.min(asOf.getTime(), r.lastActivityAt.getTime() + followUpDays * DAY_MS));
      const rounds = Math.max(1, counts.get(r.id) ?? 0);
      const done = await (rounds < maxFollowUps
        ? moveDeal({ ...s, at }, deal, STAGE.nachfassen, "abgleich", { allowBack: true, signal: "nachfassen_erneut", details: { tage: followUpDays, nachgefasst: rounds }, activity: false })
        : moveDeal({ ...s, at }, deal, STAGE.verloren, "abgleich", { addFlags: [FLAG_STALE], removeFlags: STALE_CLEARS, signal: "ohne_rueckmeldung", details: { tage: followUpDays, nachgefasst: rounds }, activity: false }));
      if (done) moved++;
    }
  }
  if (days >= 1) {
    for (const r of await idleDeals(s, [...OPEN_FLOW, ...SIDE_POS], asOf, days)) {
      const deal = await dealById(s, r.id);
      if (!deal) continue;
      const at = new Date(Math.min(asOf.getTime(), r.lastActivityAt.getTime() + days * DAY_MS));
      if (await moveDeal({ ...s, at }, deal, STAGE.verloren, "abgleich", { addFlags: [FLAG_STALE], removeFlags: STALE_CLEARS, signal: "ohne_rueckmeldung", details: { tage: days }, activity: false })) moved++;
    }
  }
  return moved;
}

/**
 * Fristen nachholen, bevor ein Ereignis wirkt (Stand asOf, nie in der Zukunft): verpasster Termin ohne neuen Termin
 * → „Nicht erschienen“, dann Nachfassen und Verloren (closeStale). Das stündliche Aufräumen tut dasselbe; so wirkt eine
 * Mail oder Buchung kurz nach Ablauf einer Frist immer auf die Karte nach der Frist, gleich ob das Aufräumen schon lief
 * (und der Vergleichslauf, der vor jedem Ereignis aufräumt, kommt zum selben Ergebnis). g: Einstellungen „Allgemein“.
 */
export async function catchUpDeadlines(s: S, asOf: Date, g: { autoCloseDays: number; followUpDays: number; maxFollowUps: number }): Promise<number> {
  const at = new Date(Math.min(asOf.getTime(), Date.now()));
  return (await noShowStillBooked(s, at)) + (await closeStale(s, at, g.autoCloseDays, g.followUpDays, g.maxFollowUps));
}

export async function noShowStillBooked(s: S, asOf: Date): Promise<number> {
  const [gebucht] = await stageIdsByPos(s, [STAGE.gebucht]);
  if (gebucht === undefined) return 0;
  const res = (await s.db.execute(sql`
    SELECT d.id FROM deals d
    JOIN LATERAL (
      SELECT b.status, b.attendance, b.start_at FROM bookings b
      WHERE b.deal_id = d.id AND b.kind = 'kennenlernen' AND b.status <> 'abgesagt'
      ORDER BY b.start_at DESC LIMIT 1
    ) last ON true
    WHERE d.stage_id = ${gebucht}
      AND (last.attendance = 'nicht_erschienen' OR last.status = 'nicht_erschienen')
      AND last.start_at < ${tsParam(asOf)}
      AND NOT EXISTS (SELECT 1 FROM bookings x WHERE x.deal_id = d.id AND x.status = 'gebucht' AND x.start_at >= ${tsParam(asOf)})`)) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as { id: string }[];
  let moved = 0;
  for (const r of rows) {
    const deal = await dealById(s, String(r.id));
    if (deal && deal.actualPos === STAGE.gebucht && (await moveDeal({ ...s, at: asOf }, deal, STAGE.nicht_erschienen, "abgleich", { addFlags: [FLAG_NOSHOW], signal: "nicht_erschienen_nachgetragen", activity: false }))) moved++;
  }
  return moved;
}

export async function stageFromBookings(s: S, dealId: string, at: Date): Promise<number> {
  const res = (await s.db.execute(sql`
    SELECT b.status, b.attendance, b.start_at FROM bookings b
    WHERE b.deal_id = ${dealId}::uuid AND b.kind = 'kennenlernen' AND b.status <> 'abgesagt'
    ORDER BY b.start_at DESC LIMIT 2`)) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as { status: string; attendance: string | null; start_at: unknown }[];
  const time = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).getTime();
  if (rows.some((r) => r.status === "gebucht" && time(r.start_at) >= at.getTime())) return STAGE.gebucht;
  const last = rows.find((r) => time(r.start_at) < at.getTime());
  if (!last || last.attendance === "abgesagt") return STAGE.anfrage;
  if (last.attendance === "nicht_erschienen" || last.status === "nicht_erschienen") return STAGE.nicht_erschienen;
  return STAGE.gefuehrt;
}

/**
 * Letzter Schritt im Ablauf (Neue Anfrage bis Angebot) vor einer Nebenspalte bzw. „Verloren“: dorthin kehrt eine Karte zurück,
 * wenn die Person wieder antwortet. Nach einer eigenen Absage des Termins: „Neue Anfrage“.
 */
export async function flowStageBefore(s: S, deal: DealRef): Promise<number> {
  if (deal.flags.includes(FLAG_CANCELED)) return STAGE.anfrage;
  const { byId } = await stages(s);
  const rows = await s.db
    .select({ from: schema.events.fromStage, to: schema.events.toStage })
    .from(schema.events)
    .where(and(eq(schema.events.dealId, deal.id), sql`${schema.events.toStage} IS NOT NULL`))
    .orderBy(desc(schema.events.createdAt), desc(schema.events.id));
  for (const r of rows) {
    for (const id of [r.from, r.to]) {
      const pos = id !== null ? byId.get(id)?.position : undefined;
      if (pos !== undefined && OPEN_FLOW.includes(pos as (typeof OPEN_FLOW)[number])) return pos;
    }
  }
  return STAGE.anfrage;
}

/** Merkt sich eine weitere E-Mail-Adresse einer Person (z. B. nach Zuordnung aus dem Eingangskorb). */
export async function addContactEmail(s: S, contactId: string, emailNorm: string) {
  await s.db.insert(schema.contactEmails).values({ contactId, emailNorm }).onConflictDoNothing();
}

/** Eintrag im Eingangskorb (einmal je Quelle und Kennung). */
export async function toInbox(s: S, source: "email" | "calendly" | "bexio", ref: string, reason: string, data: Record<string, unknown>) {
  const id = crypto.randomUUID();
  const inserted = await s.db
    .insert(schema.inboxItems)
    .values({ id, source, ref, reason, dataEnc: await encJson(s, data, `inbox:${id}`) })
    .onConflictDoNothing()
    .returning({ id: schema.inboxItems.id });
  if (inserted.length) await s.broadcaster.publish({ type: "board.changed" });
}

export function normBudget(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/(?:chf|eur|fr\.|€)(?:\s*\/\s*(?:chf|eur))?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const N = String.raw`(\d{1,3}(?:['’.]\d{3})+|\d{3,6})`;
  const num = (t: string) => Number(t.replace(/['’.]/g, ""));
  const fmt = (n: number) => n.toLocaleString("de-CH");
  let m = s.match(new RegExp(String.raw`^${N} ?(?:_|-|–|bis) ?${N}$`));
  if (m) return `${fmt(num(m[1]!))}–${fmt(num(m[2]!))}`;
  m = s.match(new RegExp(String.raw`^(?:unter|under|below|bis|0)[_ ]*${N}$`));
  if (m) return `unter ${fmt(num(m[1]!))}`;
  m = s.match(new RegExp(String.raw`^(?:über|ueber|over|ab|mehr als)[_ ]*${N}$|^${N}[_ ]*(?:plus|\+)$`));
  if (m) return `über ${fmt(num((m[1] ?? m[2])!))}`;
  return null;
}

/**
 * Karten einer Person über mehrere Adressen (z. B. alle Empfänger einer Mail). Adressen des Teams fallen weg;
 * unbekannte Adressen mit vollem Anzeigenamen werden über den eindeutigen Namen zugeordnet.
 */
export async function dealsForRecipients(s: S, emails: string[], names: Record<string, string> = {}) {
  const out: { email: string; deal: DealRef | null; contactId: string | null }[] = [];
  for (const email of emails) {
    if (await isInternal(s, email)) continue;
    const contactId = await findContact(s, email, names[email]);
    out.push({ email, contactId, deal: contactId ? await openDeal(s, contactId) : null });
  }
  return out;
}

export async function stageIdsByPos(s: S, positions: number[]) {
  const { byPos } = await stages(s);
  return positions.map((p) => byPos.get(p)?.id).filter((x): x is number => x !== undefined);
}

export { inArray };
