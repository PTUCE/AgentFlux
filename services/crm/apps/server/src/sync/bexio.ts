import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { schema } from "@crm/db";
import { nameKey, normEmail, programFromText } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { readSection, readInternalSecret } from "../settings/store.ts";
import { bexioGet } from "../integrations/bexio.ts";
import { contactByEmail, dealById, decJson, encJson, FLAG_STORNO, latestDeal, moveDeal, openDeal, STAGE, toInbox, upgradeName, when, type DealRef } from "./rules.ts";
import { isFullName, nameKeyOf } from "./names.ts";
import type { LeaseRenewer } from "./state.ts";

/**
 * tokenDb: wohin erneuerte Bexio-Tokens geschrieben werden. Im Probelauf ist db eine Transaktion, die am Ende
 * zurückgerollt wird; ein dort erneuertes Token ginge verloren und die Verbindung bräche ab.
 */
type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { tokenDb?: Services["db"] | undefined; lease?: LeaseRenewer | undefined; at?: Date | undefined };

interface BexioInvoice {
  id: number;
  document_nr: string;
  title?: string | null;
  contact_id?: number | null;
  kb_item_status_id?: number;
  total?: string | number;
  currency_id?: number;
  is_valid_from?: string;
  updated_at?: string;
  /** Summe der erhaltenen Zahlungen; steht schon in der Rechnungsliste. */
  total_received_payments?: string | number;
  positions?: { text?: string | null }[];
}

interface BexioContact {
  name_1?: string | null;
  name_2?: string | null;
  mail?: string | null;
  mail_second?: string | null;
}

interface BexioPayment {
  date?: string | null;
  value?: string | number;
}

const STATUS: Record<number, string> = { 7: "entwurf", 8: "offen", 9: "bezahlt", 16: "teilweise_bezahlt", 19: "storniert", 31: "abgeschrieben" };
const PAGE = 200;
export const NAME_WINDOW_DAYS = 10;

/** Ziffern der Rechnungsnummer ohne führende Nullen („RE-00634“ → „634“). */
export function numberKey(documentNr: string): string {
  const digits = documentNr.replace(/\D/g, "").replace(/^0+/, "");
  return digits || documentNr.trim().toLowerCase();
}

/** Voller Name als Schlüssel (siehe names.ts); bleibt unter diesem Namen für bestehende Aufrufe. */
export const fullNameKey = nameKeyOf;

class BexioSyncError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Fehler, bei denen jeder weitere Abruf auch scheitert (Anmeldung, Berechtigung, zu viele Anfragen): Lauf abbrechen. */
const FATAL_STATUS = new Set([401, 403, 429]);
/** So viele Rechnungen in Folge nicht abrufbar: Lauf abbrechen (z. B. Bexio nicht erreichbar). */
const MAX_FAILURES_IN_ROW = 5;

async function get<T>(s: S, path: string): Promise<T> {
  const r = await bexioGet<T>(s.tokenDb ?? s.db, s.fieldKey, path);
  if (r.data === null) throw new BexioSyncError(`Bexio antwortet bei ${path.split("?")[0]} mit Fehler ${r.status}`, r.status);
  return r.data;
}

const fmtMoney = (n: number, currency: string) => `${n.toLocaleString("de-CH", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ${currency}`;

type MatchVia = "rechnungsnummer" | "bexio_kontakt" | "email" | "name_datum" | "name_eindeutig";

async function matchDeal(s: S, inv: { id: string; numberKey: string; bexioContactId: number | null; contactEmail: string | null; nameKey: string | null; issuedAt: string | null }): Promise<{ deal: DealRef; via: MatchVia } | null> {
  const [byNr] = await s.db.select({ dealId: schema.dealInvoiceRefs.dealId }).from(schema.dealInvoiceRefs).where(eq(schema.dealInvoiceRefs.refKey, `nr:${inv.numberKey}`)).limit(1);
  if (byNr) {
    const d = await dealById(s, byNr.dealId);
    if (d) return { deal: d, via: "rechnungsnummer" };
  }
  // Derselbe Bexio-Kontakt hat schon eine zugeordnete Rechnung (gleich auf welchem Weg, auch von Hand): dieselbe
  // Person, ihre offene oder neueste Karte. Zeigen die Rechnungen auf verschiedene Personen, nicht.
  if (inv.bexioContactId) {
    const linked = await s.db
      .selectDistinct({ contactId: schema.deals.contactId })
      .from(schema.invoices)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.invoices.dealId))
      .where(and(eq(schema.invoices.bexioContactId, inv.bexioContactId), ne(schema.invoices.id, inv.id)));
    if (linked.length === 1) {
      const d = (await openDeal(s, linked[0]!.contactId)) ?? (await latestDeal(s, linked[0]!.contactId));
      if (d) return { deal: d, via: "bexio_kontakt" };
    }
  }
  if (inv.contactEmail) {
    const contactId = await contactByEmail(s, inv.contactEmail);
    if (contactId) {
      const d = (await openDeal(s, contactId)) ?? (await latestDeal(s, contactId));
      if (d) return { deal: d, via: "email" };
    }
  }
  if (inv.nameKey && inv.issuedAt) {
    const refs = await s.db.select().from(schema.dealInvoiceRefs).where(eq(schema.dealInvoiceRefs.refKey, `name:${inv.nameKey}`));
    const issued = new Date(inv.issuedAt).getTime();
    const close = refs.filter((r) => Math.abs(new Date(r.mailDate).getTime() - issued) <= NAME_WINDOW_DAYS * 86_400_000);
    const dealIds = [...new Set(close.map((r) => r.dealId))];
    if (dealIds.length === 1) {
      const d = await dealById(s, dealIds[0]!);
      if (d) return { deal: d, via: "name_datum" };
    }
  }
  return null;
}

/**
 * Letzter Weg (Bexio-Kontakte haben meist keine E-Mail-Adresse): genau eine Person im ganzen Tool trägt
 * denselben vollen Namen; ihre neueste Karte steht mindestens bei „Kennenlerngespräch geführt“ (oder ist
 * automatisch abgeschlossen, „ohne Rückmeldung“). Gibt es den Namen mehrfach, wird nicht zugeordnet
 * (Vorschlag im Eingangskorb).
 */
/** Anreden und Titel, die in Bexio vor dem Namen stehen können; zählen beim Vergleich nicht. */
const SALUTATIONS = new Set(["frau", "herr", "fr", "hr", "dr", "prof", "med", "familie", "fam", "mme", "mrs", "mr", "ms"]);
const nameTokens = (key: string) => key.split(" ").filter((w) => w && !SALUTATIONS.has(w));

/**
 * Personen, deren Name im Bexio-Namen steckt oder umgekehrt (mindestens Vor- und Nachname): Doppelname
 * („Carin Muster“ ↔ „Carin Muster-Zweitname“), Anrede oder Firmenzusatz („Bella Demo“ ↔ „Frau Bella Demo
 * Studio“). Höchstens zwei Treffer (mehr als einer heisst: nicht eindeutig).
 */
async function peopleByNameParts(s: S, contactName: string): Promise<{ id: string }[]> {
  const bx = nameTokens(nameKeyOf(contactName));
  if (bx.length < 2) return [];
  const all = await s.db.select({ id: schema.contacts.id, nameKey: schema.contacts.nameKey }).from(schema.contacts).where(isNotNull(schema.contacts.nameKey));
  const hits: { id: string }[] = [];
  for (const c of all) {
    const t = nameTokens(c.nameKey ?? "");
    if (t.length < 2) continue;
    if (t.every((w) => bx.includes(w)) || bx.every((w) => t.includes(w))) hits.push({ id: c.id });
    if (hits.length > 1) break;
  }
  return hits;
}

async function matchByUniqueName(s: S, contactName: string): Promise<{ deal: DealRef; via: "name_eindeutig" } | null> {
  if (!isFullName(contactName)) return null;
  let people = await s.db.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.nameKey, nameKeyOf(contactName))).limit(2);
  if (!people.length) people = await peopleByNameParts(s, contactName);
  if (people.length !== 1) return null;
  const d = (await openDeal(s, people[0]!.id)) ?? (await latestDeal(s, people[0]!.id));
  if (!d) return null;
  if (d.stagePos !== 0 && (d.stagePos < STAGE.gefuehrt || d.stagePos > STAGE.bezahlt)) return null;
  return { deal: d, via: "name_eindeutig" };
}

/** Gültige Rechnungen (nicht storniert, nicht abgeschrieben, kein Entwurf). */
const ACTIVE_STATUS = ["offen", "bezahlt", "teilweise_bezahlt"];
/** Eine offene Rechnung gehört zur Karte, wenn sie frühestens so viele Tage vor der Karte ausgestellt ist. */
const INVOICE_BEFORE_DEAL_DAYS = 14;

/**
 * Zahlungsstand einer Karte über alle zugeordneten Rechnungen: Zahlung → „Bezahlt“; nur offene Rechnungen →
 * „Gewonnen“, wenn eine davon zu dieser Karte gehört (nicht eine alte Rechnung eines früheren Kaufs).
 */
export async function updatePaymentState(s: S, deal: DealRef) {
  const rows = await s.db.select().from(schema.invoices).where(and(eq(schema.invoices.dealId, deal.id), inArray(schema.invoices.status, ACTIVE_STATUS)));
  if (!rows.length) return;
  const currency = rows[0]!.currency ?? "";
  const total = rows.reduce((a, r) => a + Number(r.total ?? 0), 0);
  const paid = rows.reduce((a, r) => a + Number(r.paid ?? 0), 0);
  const text = paid >= total && total > 0 ? `bezahlt (${fmtMoney(total, currency)})` : `${fmtMoney(paid, currency)} von ${fmtMoney(total, currency)}`;
  await s.db.update(schema.deals).set({ paymentState: text, updatedAt: new Date() }).where(eq(schema.deals.id, deal.id));
  if (paid > 0) {
    await moveDeal(s, deal, STAGE.bezahlt, "bexio", { removeFlags: ["Unterlagen eingegangen"], signal: "zahlung" });
    return;
  }
  if (deal.stagePos < STAGE.gewonnen) {
    const [d] = await s.db.select({ createdAt: schema.deals.createdAt }).from(schema.deals).where(eq(schema.deals.id, deal.id));
    const since = (d?.createdAt.getTime() ?? 0) - INVOICE_BEFORE_DEAL_DAYS * 86_400_000;
    const belongs = rows.some((r) => r.issuedAt && new Date(`${r.issuedAt}T12:00:00Z`).getTime() >= since);
    if (belongs) {
      await moveDeal(s, deal, STAGE.gewonnen, "bexio", { removeFlags: ["Unterlagen eingegangen"], signal: "rechnung" });
      return;
    }
  }
  await s.broadcaster.publish({ type: "deal.changed", dealId: deal.id });
}

async function cancelIfOnlyInvoiceStorniert(s: S, deal: DealRef, at: Date): Promise<void> {
  if (deal.actualPos !== STAGE.gewonnen) return;
  const [active] = await s.db.select({ id: schema.invoices.id }).from(schema.invoices).where(and(eq(schema.invoices.dealId, deal.id), inArray(schema.invoices.status, ACTIVE_STATUS))).limit(1);
  if (active) return;
  const [coaching] = await s.db
    .select({ id: schema.bookings.id })
    .from(schema.bookings)
    .where(and(eq(schema.bookings.dealId, deal.id), eq(schema.bookings.kind, "coaching"), ne(schema.bookings.status, "abgesagt")))
    .limit(1);
  if (coaching) return;
  await moveDeal({ ...s, at }, deal, STAGE.verloren, "bexio", { addFlags: [FLAG_STORNO], removeFlags: ["Unterlagen eingegangen"], signal: "rechnung_storniert" });
}

/** Eintrag „Rechnung ohne Karte“ im Eingangskorb erledigt, sobald die Rechnung zugeordnet ist (von selbst, ohne Person). */
async function resolveInvoiceInbox(s: S, bexioId: number, dealId: string): Promise<void> {
  const done = await s.db
    .update(schema.inboxItems)
    .set({ status: "erledigt", dealId, resolvedAt: when(s) })
    .where(and(eq(schema.inboxItems.source, "bexio"), eq(schema.inboxItems.ref, String(bexioId)), eq(schema.inboxItems.status, "offen")))
    .returning({ id: schema.inboxItems.id });
  if (done.length) await s.broadcaster.publish({ type: "board.changed" });
}

type InvoiceRow = typeof schema.invoices.$inferSelect;

/**
 * Zuordnung und Zahlungsstand einer gespeicherten Rechnung: neu zuordnen, falls noch ohne Karte (sonst
 * Eingangskorb, wenn neu), Programm und vollen Namen übernehmen und Zahlungsstand der Karte nachführen.
 * Stornierte Rechnungen werden ebenfalls zugeordnet (ohne Eingangskorb), damit eine hinfällige Zusage erkannt wird.
 * updatedAt: zuletzt in Bexio geändert (Zeitpunkt einer Stornierung im laufenden Abgleich).
 */
async function settleInvoice(s: S, inv: InvoiceRow, contactName: string, inboxSince: string, updatedAt?: string | null): Promise<void> {
  let dealId = inv.dealId;
  let match: { deal: DealRef; via: MatchVia } | null = null;
  const storniert = inv.status === "storniert";
  if (!dealId) {
    match = (await matchDeal(s, { id: inv.id, numberKey: inv.numberKey, bexioContactId: inv.bexioContactId, contactEmail: inv.contactEmailNorm, nameKey: inv.nameKey, issuedAt: inv.issuedAt })) ?? (contactName ? await matchByUniqueName(s, contactName) : null);
    if (match) {
      dealId = match.deal.id;
      await s.db.update(schema.invoices).set({ dealId, matchVia: match.via }).where(eq(schema.invoices.id, inv.id));
      await resolveInvoiceInbox(s, inv.bexioId, dealId);
      // Bexio führt Vor- und Nachname: ersetzt einen unvollständigen Namen auf der Karte
      if (contactName && !storniert) await upgradeName(s, match.deal.contactId, contactName);
    } else if (!storniert && (inv.issuedAt ?? "") >= inboxSince) {
      await toInbox(s, "bexio", String(inv.bexioId), "rechnung_ohne_karte", {
        documentNr: inv.documentNr,
        contactName,
        total: Number(inv.total ?? 0),
        currency: inv.currency,
        issuedAt: inv.issuedAt,
        status: inv.status,
        program: inv.program,
      });
    }
  }
  if (!dealId) return;
  const deal = match?.deal ?? (await dealById(s, dealId));
  if (!deal) return;
  if (storniert) {
    const stornoAt = s.at ?? (updatedAt && !Number.isNaN(new Date(updatedAt).getTime()) ? new Date(updatedAt) : undefined);
    await cancelIfOnlyInvoiceStorniert(s, deal, when({ at: stornoAt }));
    return;
  }
  if (inv.program) {
    const [d] = await s.db.select({ program: schema.deals.program }).from(schema.deals).where(eq(schema.deals.id, deal.id));
    if (!d?.program) await s.db.update(schema.deals).set({ program: inv.program }).where(eq(schema.deals.id, deal.id));
  }
  await updatePaymentState(s, deal);
}

/** Abgerufene Angaben einer Rechnung, bevor sie gespeichert und zugeordnet wird. */
export interface FetchedInvoice {
  raw: BexioInvoice;
  status: string;
  paid: number;
  program: string | null;
  contact: BexioContact;
  /** Datum der ersten Zahlung (nur beim Neuaufbau abgerufen). */
  paidAt: string | null;
}

/** Unzugeordnete Rechnungen kommen nur in den Eingangskorb, wenn sie neu sind (60 Tage); ältere werden nur gespeichert. */
const inboxSinceDay = () => new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);

/** Rechnung speichern (neu oder geändert) und zuordnen. */
async function storeAndSettle(s: S, f: FetchedInvoice, currencies: Map<number, string>, existing: InvoiceRow | undefined, inboxSince: string): Promise<void> {
  const { raw, contact } = f;
  const contactEmail = normEmail(contact.mail) ?? normEmail(contact.mail_second);
  const nk = contact.name_1 && contact.name_2 ? nameKey(contact.name_2, contact.name_1) : null;
  const contactName = [contact.name_2, contact.name_1].filter(Boolean).join(" ");
  const id = existing?.id ?? crypto.randomUUID();
  const dataEnc = await encJson(s, { updatedAt: raw.updated_at, contactName, title: raw.title ?? null }, `invoice:${id}`);
  const row = {
    documentNr: raw.document_nr,
    numberKey: numberKey(raw.document_nr),
    contactEmailNorm: contactEmail,
    bexioContactId: raw.contact_id ?? null,
    nameKey: nk,
    status: f.status,
    currency: (raw.currency_id && currencies.get(raw.currency_id)) || null,
    total: String(Number(raw.total ?? 0)),
    paid: String(f.paid),
    program: f.program,
    issuedAt: raw.is_valid_from ?? null,
    dataEnc,
    updatedAt: new Date(),
  };
  if (existing) await s.db.update(schema.invoices).set(row).where(eq(schema.invoices.id, id));
  else await s.db.insert(schema.invoices).values({ id, bexioId: raw.id, ...row });
  const [stored] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.id, id));
  if (stored) await settleInvoice(s, stored, contactName, inboxSince, raw.updated_at ?? null);
}

async function currencyNames(s: S): Promise<Map<number, string>> {
  const currencies = new Map<number, string>();
  const cur = await bexioGet<{ id: number; name: string }[]>(s.tokenDb ?? s.db, s.fieldKey, "/3.0/currencies").catch(() => null);
  for (const c of cur?.data ?? []) currencies.set(c.id, c.name);
  return currencies;
}

/** Details, Zahlungsbetrag und Kontakt einer Rechnung abrufen. withPaymentDate: auch das Datum der ersten Zahlung. */
async function fetchInvoice(s: S, raw: BexioInvoice, status: string, contacts: Map<number, BexioContact>, withPaymentDate: boolean): Promise<FetchedInvoice> {
  const detail = await get<BexioInvoice>(s, `/2.0/kb_invoice/${raw.id}`);
  // Bezahlter Betrag aus der Liste; nur wenn er dort fehlt (oder das Datum gebraucht wird), die Zahlungen einzeln.
  const listed = raw.total_received_payments !== undefined && raw.total_received_payments !== null ? Number(raw.total_received_payments) : Number.NaN;
  let paid = status === "storniert" ? 0 : Number.isFinite(listed) ? listed : Number.NaN;
  let paidAt: string | null = null;
  if (status !== "storniert" && (Number.isNaN(paid) || (withPaymentDate && paid > 0))) {
    const payments = await get<BexioPayment[]>(s, `/2.0/kb_invoice/${raw.id}/payment`);
    if (Number.isNaN(paid)) paid = payments.reduce((a, p) => a + Number(p.value ?? 0), 0);
    const dates = payments
      .filter((p) => Number(p.value ?? 0) > 0 && typeof p.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(p.date))
      .map((p) => p.date!.slice(0, 10))
      .sort();
    paidAt = dates[0] ?? null;
  }
  let contact: BexioContact = {};
  if (raw.contact_id) {
    contact = contacts.get(raw.contact_id) ?? (await get<BexioContact>(s, `/2.0/contact/${raw.contact_id}`));
    contacts.set(raw.contact_id, contact);
  }
  const program = programFromText([detail.title ?? "", ...(detail.positions ?? []).map((p) => p.text ?? "")].join("\n"));
  return { raw: { ...raw, title: detail.title ?? raw.title ?? null }, status, paid: Number.isFinite(paid) ? paid : 0, program, contact, paidAt };
}

/**
 * Alle Rechnungen, neueste zuerst; f für jede Rechnung (ohne Entwürfe). Auch die vor dem Stichtag: Wer damals
 * gekauft hat und sich später meldet, ist Kundin, keine neue Anfrage.
 */
async function eachInvoice(s: S, f: (raw: BexioInvoice, status: string) => Promise<void>): Promise<void> {
  for (let offset = 0; ; offset += PAGE) {
    const page = await get<BexioInvoice[]>(s, `/2.0/kb_invoice?order_by=id_desc&limit=${PAGE}&offset=${offset}`);
    if (!page.length) break;
    for (const raw of page) {
      const status = STATUS[raw.kb_item_status_id ?? 0] ?? `status_${raw.kb_item_status_id}`;
      if (status === "entwurf") continue;
      await f(raw, status);
    }
    if (page.length < PAGE) break;
  }
}

// ---------------------------------------------------------------- Neuaufbau

/** Alle Rechnungen ab dem Stichtag mit Kontakt und Datum der ersten Zahlung, nur lesend. Für den Neuaufbau. */
export async function fetchBexioAll(s: S, onProgress?: () => Promise<void>): Promise<{ invoices: FetchedInvoice[]; currencies: Map<number, string> }> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "bexio");
  if (!values.clientId || !secrets.clientSecret || !(await readInternalSecret(s.tokenDb ?? s.db, s.fieldKey, "bexio.refreshToken"))) throw new BexioSyncError("Bexio ist nicht verbunden", 0);
  const currencies = await currencyNames(s);
  const contacts = new Map<number, BexioContact>();
  const invoices: FetchedInvoice[] = [];
  await eachInvoice(s, async (raw, status) => {
    await onProgress?.();
    invoices.push(await fetchInvoice(s, raw, status, contacts, true));
  });
  return { invoices, currencies };
}

export function invoiceSteps(f: FetchedInvoice, now = Date.now()): { inv: FetchedInvoice; at: Date }[] {
  const day = (d: string | null | undefined) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? new Date(`${d.slice(0, 10)}T12:00:00Z`) : null);
  const clamp = (d: Date) => new Date(Math.min(now, d.getTime()));
  const issued = day(f.raw.is_valid_from) ?? new Date(now);
  const later = f.status === "storniert" ? day(f.raw.updated_at) : f.paid > 0 ? day(f.paidAt) : null;
  if (!later || later.getTime() <= issued.getTime()) return [{ inv: f, at: clamp(f.paid > 0 && later ? later : issued) }];
  const open: FetchedInvoice = { ...f, status: "offen", paid: 0, paidAt: null };
  return [
    { inv: open, at: clamp(issued) },
    { inv: f, at: clamp(later) },
  ];
}

/**
 * Rechnungen ohne Karte erneut zuordnen, wie es der laufende Abgleich bei jedem Lauf tut: Eine ältere Rechnung kommt
 * zur Person, sobald sie im Tool auftaucht. Für Neuaufbau und Vergleichslauf, die jede Rechnung nur einmal einspielen
 * (Zeitpunkt in s.at).
 */
export async function retryUnassignedInvoices(s: S): Promise<void> {
  const rows = await s.db.select().from(schema.invoices).where(isNull(schema.invoices.dealId));
  const inboxSince = inboxSinceDay();
  for (const inv of rows) {
    const prev = await decJson<{ contactName?: string }>(s, inv.dataEnc, `invoice:${inv.id}`);
    await settleInvoice(s, inv, prev?.contactName ?? "", inboxSince);
  }
}

/** Eine abgerufene Rechnung im Neuaufbau speichern und zuordnen (Zeitpunkt in s.at). */
export async function applyFetchedInvoice(s: S, f: FetchedInvoice, currencies: Map<number, string>): Promise<void> {
  const [existing] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, f.raw.id));
  await storeAndSettle(s, f, currencies, existing, inboxSinceDay());
}

// ---------------------------------------------------------------- Laufender Abgleich

export async function syncBexio(s: S, opts: { force?: boolean } = {}): Promise<{ processed: number; skipped?: string; failed?: number }> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "bexio");
  if (!values.enabled && !opts.force) return { processed: 0, skipped: "ausgeschaltet" };
  if (!values.clientId || !secrets.clientSecret || !(await readInternalSecret(s.db, s.fieldKey, "bexio.refreshToken"))) return { processed: 0, skipped: "nicht verbunden" };
  const inboxSince = inboxSinceDay();
  const currencies = await currencyNames(s);
  const contacts = new Map<number, BexioContact>();

  let processed = 0;
  let failed = 0;
  let failedInRow = 0;
  await eachInvoice(s, async (raw, status) => {
    await s.lease?.renew();
    const [existing] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, raw.id));
    const prev = existing ? await decJson<{ updatedAt?: string; contactName?: string }>(s, existing.dataEnc, `invoice:${existing.id}`) : null;
    if (existing && prev?.updatedAt === raw.updated_at) {
      // Bexio-Kontakt nachtragen (Rechnungen von vor 0012_invoice_contact.sql), steht schon in der Liste
      if (existing.bexioContactId == null && raw.contact_id) {
        await s.db.update(schema.invoices).set({ bexioContactId: raw.contact_id }).where(eq(schema.invoices.id, existing.id));
        existing.bexioContactId = raw.contact_id;
      }
      // Unverändert: zugeordnet nichts zu tun; sonst aus den gespeicherten Angaben neu zuordnen, ohne Abruf.
      if (!existing.dealId) await settleInvoice(s, existing, prev?.contactName ?? "", inboxSince, prev?.updatedAt ?? null);
      return;
    }
    let fetched: FetchedInvoice;
    try {
      fetched = await fetchInvoice(s, raw, status, contacts, false);
      failedInRow = 0;
    } catch (err) {
      if (err instanceof BexioSyncError && FATAL_STATUS.has(err.status)) throw err;
      failed++;
      failedInRow++;
      const why = err instanceof BexioSyncError ? `Fehler ${err.status}` : err instanceof Error ? err.name : "Fehler";
      console.warn(`Bexio: Rechnung ${raw.id} übersprungen (${why}); der nächste Lauf versucht es erneut`);
      if (failedInRow >= MAX_FAILURES_IN_ROW) throw new BexioSyncError(`Bexio: ${failedInRow} Rechnungen in Folge nicht abrufbar, Lauf abgebrochen`, 0);
      return;
    }
    await storeAndSettle(s, fetched, currencies, existing, inboxSince);
    processed++;
  });
  return { processed, failed };
}
