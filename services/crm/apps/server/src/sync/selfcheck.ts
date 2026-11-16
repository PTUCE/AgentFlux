import { createHash } from "node:crypto";
import { and, eq, inArray, ne, notInArray } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import { decJson, encJson, STAGE } from "./rules.ts";
import { acquireLease, getState, markRun, setState } from "./state.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export const SELFCHECK = "pruefung";
/** Grund im Eingangskorb: Karte vor „Gewonnen“, laut Daten aber vermutlich bereits gekauft. */
export const REASON_CUSTOMER = "kundin_vor_gewonnen";
/** Ab dieser Stunde (Zürich) läuft die Selbstkontrolle einmal am Tag. */
export const SELFCHECK_HOUR = 6;

const CUSTOMER_SUBJECT =
  /fragebogen|vertrag|projektplan|einzahlung|buchungslink|terminvorschl(?:ä|ae)ge|\btermine\b|terminabsage|terminbest(?:ä|ae)tigung|anmeldung|willkommen|zoom-?link|sitzung|r(?:ü|ue)ckerstattung|rechnung|zahlung/i;
/** Alles rund ums Kennenlerngespräch spricht nicht für eine Kundin (z. B. „Zoomlink für Kennenlerngespräch“). */
const INTRO_SUBJECT = /kennenlern/i;

/** Betreff einer Person? Gibt das gefundene Wort zurück, sonst null. */
export function customerSubject(subject: string | null | undefined): string | null {
  if (!subject || INTRO_SUBJECT.test(subject)) return null;
  return subject.match(CUSTOMER_SUBJECT)?.[0] ?? null;
}

export interface Finding {
  dealId: string;
  name: string;
  stage: string;
  /** Fakten zum Anzeigen, nach Datum. */
  facts: string[];
  /** Weitere Karten derselben Person in „Gewonnen“ oder „Bezahlt“ (zur Einordnung). */
  wonElsewhere: string[];
  /** Fingerabdruck aller Fakten: ändert sich, sobald einer dazukommt oder wegfällt. */
  fingerprint: string;
}

const DAY = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const day = (d: Date | string | null) => (d ? DAY.format(typeof d === "string" ? new Date(d) : d) : "ohne Datum");
const ZRH_PARTS = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
/** Datum (JJJJ-MM-TT) und Stunde in Zürich. */
export function zurich(d: Date): { date: string; hour: number } {
  const p = Object.fromEntries(ZRH_PARTS.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
const INVOICE_STATUS: Record<string, string> = { offen: "offen", bezahlt: "bezahlt", teilweise_bezahlt: "teilweise bezahlt" };
const MAX_MAILS_SHOWN = 5;

/** Alle Karten vor „Gewonnen“, deren Daten für eine Kundin sprechen. Nur lesend. */
export async function findContradictions(s: S): Promise<Finding[]> {
  const { deals, contacts, stages, bookings, invoices, emails } = schema;
  const open = await s.db
    .select({ id: deals.id, contactId: deals.contactId, name: contacts.name, stage: stages.name })
    .from(deals)
    .innerJoin(contacts, eq(contacts.id, deals.contactId))
    .innerJoin(stages, eq(stages.id, deals.stageId))
    .where(notInArray(stages.position, [STAGE.gewonnen, STAGE.bezahlt]));
  if (!open.length) return [];
  const ids = open.map((d) => d.id);
  type Fact = { key: string; at: number; text: string; mail?: boolean };
  const facts = new Map<string, Fact[]>();
  const add = (dealId: string | null, f: Fact) => {
    if (!dealId) return;
    const list = facts.get(dealId) ?? [];
    list.push(f);
    facts.set(dealId, list);
  };

  const bks = await s.db
    .select({ id: bookings.id, dealId: bookings.dealId, startAt: bookings.startAt })
    .from(bookings)
    .where(and(inArray(bookings.dealId, ids), eq(bookings.kind, "coaching"), ne(bookings.status, "abgesagt")));
  for (const b of bks) add(b.dealId, { key: `b:${b.id}`, at: b.startAt.getTime(), text: `${day(b.startAt)} · Coaching-Termin in Calendly` });

  const invs = await s.db
    .select({ id: invoices.id, dealId: invoices.dealId, documentNr: invoices.documentNr, status: invoices.status, issuedAt: invoices.issuedAt })
    .from(invoices)
    .where(and(inArray(invoices.dealId, ids), inArray(invoices.status, ["offen", "bezahlt", "teilweise_bezahlt"])));
  for (const i of invs) add(i.dealId, { key: `i:${i.id}`, at: i.issuedAt ? Date.parse(i.issuedAt) : 0, text: `${day(i.issuedAt)} · Bexio-Rechnung ${i.documentNr} (${INVOICE_STATUS[i.status] ?? i.status})` });

  const mails = await s.db.select({ id: emails.id, dealId: emails.dealId, direction: emails.direction, receivedAt: emails.receivedAt, dataEnc: emails.dataEnc }).from(emails).where(inArray(emails.dealId, ids));
  for (const m of mails) {
    const subject = (await decJson<{ subject?: string }>(s, m.dataEnc, `email:${m.id}`).catch(() => null))?.subject;
    if (!customerSubject(subject)) continue;
    add(m.dealId, { key: `e:${m.id}`, at: m.receivedAt.getTime(), mail: true, text: `${day(m.receivedAt)} · Mail ${m.direction === "ein" ? "eingegangen" : "verschickt"}: „${subject!.trim().slice(0, 120)}“` });
  }
  if (!facts.size) return [];

  // Weitere Karten derselben Person in „Gewonnen“/„Bezahlt“: nur zur Einordnung (z. B. frühere Kundin mit neuer Anfrage)
  const hit = open.filter((d) => facts.has(d.id));
  const won = await s.db
    .select({ contactId: deals.contactId, stage: stages.name })
    .from(deals)
    .innerJoin(stages, eq(stages.id, deals.stageId))
    .where(and(inArray(deals.contactId, [...new Set(hit.map((d) => d.contactId))]), inArray(stages.position, [STAGE.gewonnen, STAGE.bezahlt])));

  return hit.map((d) => {
    const list = facts.get(d.id)!.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
    const others = list.filter((f) => !f.mail);
    const mailFacts = list.filter((f) => f.mail);
    const shown = [...others, ...mailFacts.slice(0, MAX_MAILS_SHOWN)].sort((a, b) => a.at - b.at).map((f) => f.text);
    if (mailFacts.length > MAX_MAILS_SHOWN) shown.push(`… und ${mailFacts.length - MAX_MAILS_SHOWN} weitere solche Mails`);
    const fingerprint = createHash("sha256").update(list.map((f) => f.key).sort().join("|")).digest("hex").slice(0, 16);
    return { dealId: d.id, name: d.name, stage: d.stage, facts: shown, wonElsewhere: won.filter((w) => w.contactId === d.contactId).map((w) => w.stage), fingerprint };
  });
}

export interface SelfCheckResult {
  found: number;
  added: number;
  updated: number;
  closed: number;
  findings: Finding[];
}

/**
 * Ein Lauf: Funde in den Eingangskorb (neu oder nachgeführt), erledigte Widersprüche schliessen.
 * probe: nur ermitteln, nichts schreiben.
 */
export async function runSelfCheck(s: S, opts: { probe?: boolean } = {}): Promise<SelfCheckResult> {
  const findings = await findContradictions(s);
  const result: SelfCheckResult = { found: findings.length, added: 0, updated: 0, closed: 0, findings };
  if (opts.probe) return result;
  const { inboxItems } = schema;
  const items = await s.db.select({ id: inboxItems.id, ref: inboxItems.ref, status: inboxItems.status, dealId: inboxItems.dealId }).from(inboxItems).where(eq(inboxItems.source, SELFCHECK));
  const byRef = new Map(items.map((i) => [i.ref, i]));
  const openByDeal = new Map(items.filter((i) => i.status === "offen" && i.dealId).map((i) => [i.dealId!, i]));
  const now = new Date();

  for (const f of findings) {
    const ref = `${f.dealId}:${f.fingerprint}`;
    const open = openByDeal.get(f.dealId);
    openByDeal.delete(f.dealId);
    // Dieselben Fakten schon gemeldet (offen, abgehakt oder ignoriert): nichts tun.
    if (byRef.has(ref)) continue;
    const data = { name: f.name, stage: f.stage, facts: f.facts, wonElsewhere: f.wonElsewhere };
    if (open) {
      // Neue Fakten zu einem offenen Eintrag: nachführen statt einen zweiten anzulegen.
      await s.db.update(inboxItems).set({ ref, dataEnc: await encJson(s, data, `inbox:${open.id}`) }).where(and(eq(inboxItems.id, open.id), eq(inboxItems.status, "offen")));
      result.updated++;
    } else {
      const id = crypto.randomUUID();
      const inserted = await s.db
        .insert(inboxItems)
        .values({ id, source: SELFCHECK, ref, reason: REASON_CUSTOMER, dealId: f.dealId, dataEnc: await encJson(s, data, `inbox:${id}`) })
        .onConflictDoNothing()
        .returning({ id: inboxItems.id });
      result.added += inserted.length;
    }
  }
  // Offene Einträge ohne Fund mehr (Karte verschoben oder Fakten weg): von selbst erledigt.
  for (const item of openByDeal.values()) {
    await s.db.update(inboxItems).set({ status: "erledigt", resolvedAt: now }).where(and(eq(inboxItems.id, item.id), eq(inboxItems.status, "offen")));
    result.closed++;
  }
  if (result.added || result.updated || result.closed) await s.broadcaster.publish({ type: "board.changed" });
  return result;
}

/**
 * Einmal am Tag ab SELFCHECK_HOUR (Zürich), unter der Sperre „pruefung“ (nie zwei Läufe gleichzeitig, auch nicht mit
 * der Kommandozeile). Merkt sich den Tag des letzten gelungenen Laufs; schlägt ein Lauf fehl (wirft), folgt der
 * nächste Versuch beim nächsten stündlichen Aufruf. null: heute schon gelaufen, zu früh oder Sperre belegt.
 */
export async function dailySelfCheck(s: S, owner: string, now = new Date()): Promise<SelfCheckResult | null> {
  const { date, hour } = zurich(now);
  if (hour < SELFCHECK_HOUR) return null;
  if ((await getState(s, SELFCHECK)).lastDay === date) return null;
  const lease = await acquireLease(s.db, SELFCHECK, owner);
  if (!lease) return null;
  try {
    if ((await getState(s, SELFCHECK)).lastDay === date) return null;
    const r = await runSelfCheck(s);
    await setState(s, SELFCHECK, { lastDay: date });
    await markRun(s, SELFCHECK, { ok: true });
    return r;
  } finally {
    await lease.release().catch(() => {});
  }
}
