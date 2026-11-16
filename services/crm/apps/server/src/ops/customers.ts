/**
 * Kundenkartei: alle Personen, durchsuchbar, mit Karten, Terminen, Rechnungen und Mails.
 *
 * - Sortiert wird nach dem Namen ohne Akzente (Ä wie A), Gross-/Kleinschreibung egal, Byte-Reihenfolge (COLLATE "C").
 * - Die Telefonnummer liegt verschlüsselt (Stufe 2). Entschlüsselt wird sie nur für die angezeigten Zeilen und,
 *   bei einer Suche, die wie eine Telefonnummer aussieht, für höchstens PHONE_SCAN_MAX Personen im Arbeitsspeicher
 *   (höchstens 30 solche Suchen pro Minute und Person). Die Klartexte werden weder gespeichert noch protokolliert.
 * - Öffnen einer Person steht im Zugriffsprotokoll wie das Öffnen einer Karte und zählt für die Warnung
 *   bei auffällig vielen geöffneten Datensätzen. Suchen werden ohne Suchbegriff protokolliert.
 */
import { z } from "zod";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, max, ne, or, sql, sum, type SQL } from "drizzle-orm";
import { generateKeyBetween } from "fractional-indexing";
import { schema } from "@crm/db";
import { normPhone } from "@crm/parsers";
import type { Db } from "../db.ts";
import { decryptField, decryptOptional, encryptField, encryptOptional } from "../fieldCrypto.ts";
import { RateLimiter } from "../security/limits.ts";
import { nameKeyOf } from "../sync/names.ts";
import { defineOp, OpError, requireUser, type OpContext, type OpDef } from "./types.ts";
import { buildTimeline } from "./timeline.ts";

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);

const LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "#"] as const;
const FILTERS = ["alle", "offen", "gewonnen", "ohne_karte"] as const;

/** Höchstens so viele Telefonnummern werden pro Suche entschlüsselt (AES-GCM, rund 20 µs je Nummer). */
const PHONE_SCAN_MAX = 5000;
/** Mehr Treffer als das ergibt bei einer Telefonsuche keinen Sinn. */
const PHONE_MATCH_MAX = 500;
/** Suchen werden höchstens einmal pro Minute und Person protokolliert, damit Tippen keine Warnung auslöst. */
const SEARCH_LOG_EVERY_MS = 60_000;
/** Telefonsuchen (Entschlüsseln im Arbeitsspeicher) höchstens 30 pro Minute und Person, gegen Überlastung. */
const phoneScans = new RateLimiter(30, 60_000);

// ---------------------------------------------------------------- Sortierschlüssel und Anfangsbuchstabe

/** Akzente → Grundbuchstabe; gleiche Zuordnung in SQL (translate) und in JS (Suchbegriff). */
const FOLD: Record<string, string> = {
  a: "àáâãäåāăą",
  c: "çćč",
  d: "ďđ",
  e: "èéêëēėęě",
  i: "ìíîïīį",
  l: "ł",
  n: "ñńň",
  o: "òóôõöøōő",
  r: "ř",
  s: "śšş",
  t: "ť",
  u: "ùúûüūůűų",
  y: "ýÿ",
  z: "žźż",
};
const FOLD_FROM = Object.values(FOLD).join("");
const FOLD_TO = Object.entries(FOLD)
  .map(([to, from]) => to.repeat([...from].length))
  .join("");
const FOLD_MAP = new Map([...FOLD_FROM].map((ch, i) => [ch, FOLD_TO[i]!]));
if (/['\\]/.test(FOLD_FROM + FOLD_TO) || [...FOLD_FROM].length !== FOLD_TO.length) throw new Error("FOLD ungültig");

function fold(value: string) {
  return [...value.toLowerCase()].map((ch) => FOLD_MAP.get(ch) ?? ch).join("");
}

/*
 * Feste Zeichenketten (nur aus dem Code, nie aus Eingaben) stehen als Literal im SQL. So sind die Ausdrücke in
 * SELECT, WHERE, GROUP BY und ORDER BY textgleich, und ein späterer Ausdrucksindex passt genau.
 */
const SORT_KEY = sql<string>`translate(lower(btrim(${schema.contacts.name})), ${sql.raw(`'${FOLD_FROM}'`)}, ${sql.raw(`'${FOLD_TO}'`)})`;
const FIRST = sql`left(${SORT_KEY}, 1)`;
const HAS_LETTER = sql`(${FIRST} <> '' AND position(${FIRST} in 'abcdefghijklmnopqrstuvwxyz') > 0)`;
const LETTER = sql<string>`CASE WHEN ${HAS_LETTER} THEN upper(${FIRST}) ELSE '#' END`;

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function normEmail(email: string | null | undefined) {
  return email ? email.trim().toLowerCase() : null;
}

// ---------------------------------------------------------------- Bausteine

type Stage = typeof schema.stages.$inferSelect;
const stageCols = { id: schema.stages.id, name: schema.stages.name, color: schema.stages.color, position: schema.stages.position, kind: schema.stages.kind };

function filterCond(filter: (typeof FILTERS)[number]): SQL | undefined {
  const dealOf = sql`${schema.deals.contactId} = ${schema.contacts.id}`;
  if (filter === "ohne_karte") return sql`NOT EXISTS (SELECT 1 FROM ${schema.deals} WHERE ${dealOf})`;
  if (filter === "offen" || filter === "gewonnen") {
    const kind = filter === "offen" ? "open" : "won";
    return sql`EXISTS (SELECT 1 FROM ${schema.deals} JOIN ${schema.stages} ON ${schema.stages.id} = ${schema.deals.stageId} WHERE ${dealOf} AND ${schema.stages.kind} = ${kind})`;
  }
  return undefined;
}

/** Name (ohne Akzente), Haupt-Adresse oder weitere Adresse enthält den Suchbegriff. */
function textCond(q: string): SQL {
  const name = `%${escapeLike(fold(q))}%`;
  const email = `%${escapeLike(q.toLowerCase())}%`;
  return sql`(${SORT_KEY} LIKE ${name} OR ${schema.contacts.emailNorm} LIKE ${email} OR EXISTS (SELECT 1 FROM ${schema.contactEmails} WHERE ${schema.contactEmails.contactId} = ${schema.contacts.id} AND ${schema.contactEmails.emailNorm} LIKE ${email}))`;
}

/** Ziffernfolgen, nach denen in den Telefonnummern gesucht wird; null, wenn der Begriff keine Nummer ist. */
function phoneNeedles(q: string): string[] | null {
  if (!/^[\d\s+()/.'’-]+$/.test(q)) return null;
  const digits = q.replace(/\D/g, "");
  if (digits.length < 4) return null;
  const set = new Set([digits, digits.replace(/^0+/, "")]);
  const intl = normPhone(q);
  if (intl) set.add(intl.replace(/\D/g, ""));
  return [...set].filter((s) => s.length >= 4);
}

function phoneMatches(phone: string, needles: string[]) {
  const raw = phone.replace(/\D/g, "");
  const intl = (normPhone(phone) ?? "").replace(/\D/g, "");
  return needles.some((n) => raw.includes(n) || (intl !== "" && intl.includes(n)));
}

/**
 * Telefonsuche: Die Nummern sind mit zufälligem IV verschlüsselt, SQL kann sie nicht vergleichen.
 * Kandidaten sind nur Personen mit Nummer (und im gewählten Filter), neueste zuerst, höchstens PHONE_SCAN_MAX.
 */
async function phoneSearch(ctx: OpContext, needles: string[], filter: SQL | undefined) {
  const rows = await ctx.s.db
    .select({ id: schema.contacts.id, phoneEnc: schema.contacts.phoneEnc })
    .from(schema.contacts)
    .where(and(isNotNull(schema.contacts.phoneEnc), filter))
    .orderBy(desc(schema.contacts.firstSeenAt), asc(schema.contacts.id))
    .limit(PHONE_SCAN_MAX + 1);
  const limited = rows.length > PHONE_SCAN_MAX;
  const scan = rows.slice(0, PHONE_SCAN_MAX);
  const ids: string[] = [];
  for (let i = 0; i < scan.length && ids.length < PHONE_MATCH_MAX; i += 250) {
    const chunk = scan.slice(i, i + 250);
    const phones = await Promise.all(chunk.map((r) => decryptField(ctx.s.fieldKey, r.phoneEnc!, `contact:${r.id}:phone`).catch(() => null)));
    chunk.forEach((r, j) => {
      const p = phones[j];
      if (p && ids.length < PHONE_MATCH_MAX && phoneMatches(p, needles)) ids.push(r.id);
    });
  }
  return { ids, limited };
}

async function decryptPhone(ctx: OpContext, id: string, data: Uint8Array | null) {
  try {
    return await decryptOptional(ctx.s.fieldKey, data, `contact:${id}:phone`);
  } catch {
    return null;
  }
}

/** Letzte Tätigkeit je Person: Verlauf der Karten, vergangene Termine, Rechnungsdatum (Erfassung kommt beim Aufrufer dazu). */
async function lastActivity(ctx: OpContext, contactIds: string[]) {
  const out = new Map<string, number>();
  if (!contactIds.length) return out;
  const bump = (id: string, t: number | null | undefined) => {
    if (t && Number.isFinite(t) && t > (out.get(id) ?? 0)) out.set(id, t);
  };
  const db = ctx.s.db;
  const byContact = inArray(schema.deals.contactId, contactIds);
  const [ev, bk, inv] = await Promise.all([
    db
      .select({ contactId: schema.deals.contactId, at: max(schema.events.createdAt) })
      .from(schema.events)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.events.dealId))
      .where(byContact)
      .groupBy(schema.deals.contactId),
    db
      .select({ contactId: schema.deals.contactId, at: max(schema.bookings.startAt) })
      .from(schema.bookings)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.bookings.dealId))
      .where(and(byContact, lte(schema.bookings.startAt, new Date())))
      .groupBy(schema.deals.contactId),
    db
      .select({ contactId: schema.deals.contactId, at: max(schema.invoices.issuedAt) })
      .from(schema.invoices)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.invoices.dealId))
      .where(byContact)
      .groupBy(schema.deals.contactId),
  ]);
  for (const r of ev) bump(r.contactId, r.at ? new Date(r.at).getTime() : null);
  for (const r of bk) bump(r.contactId, r.at ? new Date(r.at).getTime() : null);
  // Rechnungsdatum ohne Uhrzeit (Spalte date): Mittag UTC, damit der Tag in Zürich stimmt
  for (const r of inv) bump(r.contactId, r.at ? new Date(`${String(r.at).slice(0, 10)}T12:00:00Z`).getTime() : null);
  return out;
}

/** Bezahlt je Person und Währung (Summe von invoices.paid über die Karten der Person). */
async function paidTotals(ctx: OpContext, contactIds: string[]) {
  const out = new Map<string, { currency: string | null; amount: number }[]>();
  if (!contactIds.length) return out;
  const rows = await ctx.s.db
    .select({ contactId: schema.deals.contactId, currency: schema.invoices.currency, paid: sum(schema.invoices.paid) })
    .from(schema.invoices)
    .innerJoin(schema.deals, eq(schema.deals.id, schema.invoices.dealId))
    .where(inArray(schema.deals.contactId, contactIds))
    .groupBy(schema.deals.contactId, schema.invoices.currency);
  for (const r of rows) {
    const amount = Math.round(Number(r.paid ?? 0) * 100) / 100;
    if (!(amount > 0)) continue;
    const list = out.get(r.contactId) ?? [];
    list.push({ currency: r.currency, amount });
    out.set(r.contactId, list.sort((a, b) => b.amount - a.amount));
  }
  return out;
}

const iso = (t: number) => (t > 0 ? new Date(t).toISOString() : null);

/** Zeilen der Kartei: Karten, aktueller Stand, weitere Adressen, letzte Tätigkeit, Bezahlt, Telefon (nur diese Zeilen). */
async function summarize(ctx: OpContext, page: { id: string; name: string; email: string | null; phoneEnc: Uint8Array | null; firstSeenAt: Date }[]) {
  const ids = page.map((r) => r.id);
  if (!ids.length) return [];
  const db = ctx.s.db;
  const [deals, extras, activity, paid, phones] = await Promise.all([
    db
      .select({ id: schema.deals.id, contactId: schema.deals.contactId, stage: stageCols })
      .from(schema.deals)
      .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
      .where(inArray(schema.deals.contactId, ids))
      .orderBy(desc(schema.deals.createdAt), desc(schema.deals.id)),
    db
      .select({ contactId: schema.contactEmails.contactId, n: count() })
      .from(schema.contactEmails)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.contactEmails.contactId))
      .where(and(inArray(schema.contactEmails.contactId, ids), sql`${schema.contactEmails.emailNorm} IS DISTINCT FROM ${schema.contacts.emailNorm}`))
      .groupBy(schema.contactEmails.contactId),
    lastActivity(ctx, ids),
    paidTotals(ctx, ids),
    Promise.all(page.map((r) => decryptPhone(ctx, r.id, r.phoneEnc))),
  ]);
  const extraBy = new Map(extras.map((e) => [e.contactId, e.n]));
  return page.map((r, i) => {
    const mine = deals.filter((d) => d.contactId === r.id);
    const open = mine.find((d) => d.stage.kind === "open");
    const latest = mine[0];
    return {
      id: r.id,
      name: r.name,
      email: r.email,
      extraEmails: extraBy.get(r.id) ?? 0,
      phone: phones[i] ?? null,
      deals: mine.length,
      openDeal: open ? { id: open.id, stage: open.stage } : null,
      latestDeal: latest ? { id: latest.id, stage: latest.stage } : null,
      lastActivity: iso(Math.max(activity.get(r.id) ?? 0, r.firstSeenAt.getTime())),
      paid: paid.get(r.id) ?? [],
    };
  });
}

/** Person zu einer Adresse (Haupt- oder weitere Adresse), optional ohne eine bestimmte Person. */
async function contactIdByEmail(db: Db, emailNorm: string, excludeId?: string): Promise<string | null> {
  const [main] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(and(eq(schema.contacts.emailNorm, emailNorm), excludeId ? ne(schema.contacts.id, excludeId) : undefined))
    .limit(1);
  if (main) return main.id;
  const [extra] = await db
    .select({ id: schema.contactEmails.contactId })
    .from(schema.contactEmails)
    .where(and(eq(schema.contactEmails.emailNorm, emailNorm), excludeId ? ne(schema.contactEmails.contactId, excludeId) : undefined))
    .limit(1);
  return extra?.id ?? null;
}

/** Sperrt eine Adresse für die Dauer der Transaktion, damit zwei gleichzeitige Anfragen keine Doppel anlegen. */
async function lockEmail(db: Db, emailNorm: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(4243, hashtext(${emailNorm}))`);
}

/** Zugriffsprotokoll „geöffnet“ und Warnung bei auffällig vielen Öffnungen, gleich wie beim Öffnen einer Karte. */
async function logOpened(ctx: OpContext, userId: string, dealId: string | null) {
  await ctx.s.db.insert(schema.accessLog).values({ userId, deviceId: ctx.payload.deviceId, dealId, kind: "geoeffnet" });
  const [{ value: recent } = { value: 0 }] = await ctx.s.db
    .select({ value: count() })
    .from(schema.accessLog)
    .where(and(eq(schema.accessLog.userId, userId), gte(schema.accessLog.createdAt, new Date(Date.now() - 10 * 60_000))));
  if (recent === 51) {
    await ctx.s.securityLog.record({
      kind: "access.bulk",
      severity: "high",
      userId,
      deviceId: ctx.payload.deviceId,
      ip: ctx.meta.ip,
      country: ctx.meta.country,
      details: { opened10min: recent },
    });
  }
}

/** Suche ausgeführt (ohne Suchbegriff), höchstens einmal pro Minute und Person. */
async function logSearch(ctx: OpContext, userId: string) {
  const [recent] = await ctx.s.db
    .select({ id: schema.accessLog.id })
    .from(schema.accessLog)
    .where(and(eq(schema.accessLog.userId, userId), eq(schema.accessLog.kind, "suche"), gte(schema.accessLog.createdAt, new Date(Date.now() - SEARCH_LOG_EVERY_MS))))
    .limit(1);
  if (!recent) await ctx.s.db.insert(schema.accessLog).values({ userId, deviceId: ctx.payload.deviceId, dealId: null, kind: "suche" });
}

async function stageForNewDeal(ctx: OpContext, stageId: number | undefined): Promise<Stage> {
  if (stageId !== undefined) {
    const [stage] = await ctx.s.db.select().from(schema.stages).where(eq(schema.stages.id, stageId));
    if (!stage) throw new OpError("invalid_input");
    return stage;
  }
  const [first] = await ctx.s.db.select().from(schema.stages).orderBy(asc(schema.stages.position)).limit(1);
  if (!first) throw new OpError("invalid_input");
  return first;
}

// ---------------------------------------------------------------- Aktionen

export const customerOps: Record<string, OpDef<any>> = {
  "customers.list": defineOp({
    access: "session",
    body: z
      .object({
        q: text(100).optional(),
        letter: z.enum(LETTERS).optional(),
        filter: z.enum(FILTERS).default("alle"),
        /** Weiterblättern: Kennung der letzten Person der vorherigen Seite (Antwortfeld `next`). */
        before: uuid.optional(),
        limit: z.number().int().min(1).max(200).default(60),
      })
      .strict(),
    async run(ctx, { q, letter, filter, before, limit }) {
      const user = requireUser(ctx);
      const db = ctx.s.db;
      const query = (q ?? "").replace(/\s+/g, " ");
      const fc = filterCond(filter);
      const conds: (SQL | undefined)[] = [fc];
      let phoneLimited = false;
      if (query) {
        const parts: SQL[] = [textCond(query)];
        const needles = phoneNeedles(query);
        if (needles && !phoneScans.allow(user.id)) phoneLimited = true;
        else if (needles) {
          const found = await phoneSearch(ctx, needles, fc);
          phoneLimited = found.limited;
          if (found.ids.length) parts.push(inArray(schema.contacts.id, found.ids));
        }
        conds.push(or(...parts));
        await logSearch(ctx, user.id);
      }

      // Anzahl je Anfangsbuchstabe (mit Suche und Filter, ohne Buchstabe), für das Register A–Z
      const letterRows = await db
        .select({ letter: LETTER, n: count() })
        .from(schema.contacts)
        .where(and(...conds))
        .groupBy(LETTER);
      const letters: Record<string, number> = {};
      for (const r of letterRows) letters[r.letter] = r.n;
      const total = letter ? (letters[letter] ?? 0) : letterRows.reduce((a, r) => a + r.n, 0);

      const pageConds = [...conds];
      if (letter) pageConds.push(letter === "#" ? sql`NOT ${HAS_LETTER}` : sql`${FIRST} = ${letter.toLowerCase()}`);
      if (before) {
        const [cursor] = await db.select({ key: SORT_KEY }).from(schema.contacts).where(eq(schema.contacts.id, before));
        if (!cursor) return { items: [], next: null, letters, total, phoneLimited };
        pageConds.push(sql`(${SORT_KEY} COLLATE "C", ${schema.contacts.id}) > (${cursor.key}::text, ${before}::uuid)`);
      }
      const rows = await db
        .select({ id: schema.contacts.id, name: schema.contacts.name, email: schema.contacts.email, phoneEnc: schema.contacts.phoneEnc, firstSeenAt: schema.contacts.firstSeenAt })
        .from(schema.contacts)
        .where(and(...pageConds))
        .orderBy(sql`${SORT_KEY} COLLATE "C"`, asc(schema.contacts.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const next = rows.length > limit ? page[page.length - 1]!.id : null;
      return { items: await summarize(ctx, page), next, letters, total, phoneLimited };
    },
  }),

  "customers.get": defineOp({
    access: "session",
    body: z.object({ id: uuid }).strict(),
    async run(ctx, { id }) {
      const user = requireUser(ctx);
      const db = ctx.s.db;
      const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, id));
      if (!contact) throw new OpError("not_found");
      const dealRows = await db
        .select({ deal: schema.deals, stage: stageCols })
        .from(schema.deals)
        .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
        .where(eq(schema.deals.contactId, id))
        .orderBy(desc(schema.deals.createdAt), desc(schema.deals.id));

      // access_log hat keine Spalte für Personen: Eintrag mit der neuesten Karte (ohne Karte: ohne Vorgang).
      await logOpened(ctx, user.id, dealRows[0]?.deal.id ?? null);

      const dealIds = dealRows.map((r) => r.deal.id);
      const extra = await db
        .select({ email: schema.contactEmails.emailNorm })
        .from(schema.contactEmails)
        .where(eq(schema.contactEmails.contactId, id))
        .orderBy(asc(schema.contactEmails.createdAt), asc(schema.contactEmails.emailNorm));
      const emails = [
        ...(contact.email ? [{ email: contact.email, main: true }] : []),
        ...extra.filter((e) => e.email !== contact.emailNorm).map((e) => ({ email: e.email, main: false })),
      ];
      const emailNorms = [...new Set([contact.emailNorm, ...extra.map((e) => e.email)].filter((e): e is string => !!e))];

      // Termine der Karten, dazu Termine ohne Karte an eine Adresse der Person (nie die Karte einer anderen Person).
      // Ohne Karte und ohne Adresse gibt es nichts zu verknüpfen; nie ohne Bedingung abfragen.
      const bookingWhere = or(
        dealIds.length ? inArray(schema.bookings.dealId, dealIds) : undefined,
        emailNorms.length ? and(isNull(schema.bookings.dealId), inArray(schema.bookings.inviteeEmailNorm, emailNorms)) : undefined,
      );
      const [timeline, bookings, invoices, mails, notes, activity, paid, phone] = await Promise.all([
        // Lesbarer Verlauf über alle Karten der Person (gleiche Zeilen wie in der Karte), neueste zuerst
        buildTimeline(ctx.s, { dealIds, looseBookingEmails: emailNorms }),
        bookingWhere
          ? db
              .select({ id: schema.bookings.id, kind: schema.bookings.kind, startAt: schema.bookings.startAt, endAt: schema.bookings.endAt, status: schema.bookings.status, dealId: schema.bookings.dealId })
              .from(schema.bookings)
              .where(bookingWhere)
              .orderBy(desc(schema.bookings.startAt))
              .limit(100)
          : [],
        dealIds.length
          ? db
              .select({
                id: schema.invoices.id,
                number: schema.invoices.documentNr,
                issuedAt: schema.invoices.issuedAt,
                total: schema.invoices.total,
                paid: schema.invoices.paid,
                status: schema.invoices.status,
                currency: schema.invoices.currency,
                program: schema.invoices.program,
                dealId: schema.invoices.dealId,
              })
              .from(schema.invoices)
              .where(inArray(schema.invoices.dealId, dealIds))
              .orderBy(sql`${schema.invoices.issuedAt} DESC NULLS LAST`, desc(schema.invoices.createdAt))
              .limit(100)
          : [],
        // Liste ohne Inhalte; der Betreff steht nur im Verlauf (timeline).
        dealIds.length
          ? db
              .select({ id: schema.emails.id, at: schema.emails.receivedAt, direction: schema.emails.direction, kind: schema.emails.kind, dealId: schema.emails.dealId })
              .from(schema.emails)
              .where(inArray(schema.emails.dealId, dealIds))
              .orderBy(desc(schema.emails.receivedAt))
              .limit(20)
          : [],
        dealIds.length
          ? db
              .select({ id: schema.dealNotes.id, dealId: schema.dealNotes.dealId, bodyEnc: schema.dealNotes.bodyEnc, createdAt: schema.dealNotes.createdAt, author: schema.users.name })
              .from(schema.dealNotes)
              .innerJoin(schema.users, eq(schema.users.id, schema.dealNotes.authorId))
              .where(inArray(schema.dealNotes.dealId, dealIds))
              .orderBy(desc(schema.dealNotes.createdAt))
              .limit(100)
          : [],
        lastActivity(ctx, [id]),
        paidTotals(ctx, [id]),
        decryptPhone(ctx, id, contact.phoneEnc),
      ]);

      return {
        id: contact.id,
        name: contact.name,
        email: contact.email,
        phone,
        emails,
        firstSeenAt: contact.firstSeenAt.toISOString(),
        lastActivity: iso(Math.max(activity.get(id) ?? 0, contact.firstSeenAt.getTime())),
        paid: paid.get(id) ?? [],
        deals: dealRows.map(({ deal, stage }) => ({
          id: deal.id,
          stage,
          createdAt: deal.createdAt.toISOString(),
          closedAt: deal.closedAt?.toISOString() ?? null,
          stageSince: deal.stageSince.toISOString(),
          budget: deal.budgetNorm ?? deal.budgetRaw,
          program: deal.program,
          paymentState: deal.paymentState,
          package: deal.package,
          flags: deal.flags,
          source: deal.source,
          ownerId: deal.ownerId,
        })),
        bookings: bookings.map((b) => ({ id: b.id, kind: b.kind, startAt: b.startAt.toISOString(), endAt: b.endAt?.toISOString() ?? null, status: b.status, dealId: b.dealId })),
        invoices: invoices.map((i) => ({
          id: i.id,
          number: i.number,
          issuedAt: i.issuedAt,
          total: i.total === null ? null : Number(i.total),
          paid: Number(i.paid),
          status: i.status,
          currency: i.currency,
          program: i.program,
          dealId: i.dealId,
        })),
        mails: mails.map((m) => ({ id: m.id, at: m.at.toISOString(), direction: m.direction, kind: m.kind, dealId: m.dealId })),
        notes: await Promise.all(
          notes.map(async (n) => ({
            id: n.id,
            dealId: n.dealId,
            author: n.author,
            createdAt: n.createdAt.toISOString(),
            body: await decryptField(ctx.s.fieldKey, n.bodyEnc, `note:${n.id}`),
          })),
        ),
        timeline: timeline.entries,
        timelineOlder: timeline.older,
      };
    },
  }),

  "customers.create": defineOp({
    access: "session",
    body: z
      .object({
        name: text(120).min(1),
        email: text(200).email().nullable().default(null),
        phone: text(40).nullable().default(null),
        /** Wird als Notiz auf der neuen Karte gespeichert (Notizen gehören zu Karten). */
        note: text(10000).nullable().default(null),
        createDeal: z.boolean().default(false),
        stageId: z.number().int().positive().optional(),
      })
      .strict(),
    async run(ctx, body) {
      const user = requireUser(ctx);
      if (body.note && !body.createDeal) throw new OpError("note_needs_deal");
      const emailNorm = normEmail(body.email);
      const stage = body.createDeal ? await stageForNewDeal(ctx, body.stageId) : null;
      const result = await ctx.s.db.transaction(async (tx) => {
        if (emailNorm) {
          await lockEmail(tx, emailNorm);
          const existing = await contactIdByEmail(tx, emailNorm);
          // Bestehende Person: nichts anlegen, auch keine Karte; die Oberfläche öffnet die Person.
          if (existing) return { id: existing, existed: true, dealId: null as string | null };
        }
        const contactId = crypto.randomUUID();
        await tx.insert(schema.contacts).values({
          id: contactId,
          name: body.name,
          nameKey: nameKeyOf(body.name),
          nameAuto: false,
          email: body.email,
          emailNorm,
          phoneEnc: await encryptOptional(ctx.s.fieldKey, body.phone, `contact:${contactId}:phone`),
        });
        if (!stage) return { id: contactId, existed: false, dealId: null as string | null };

        // Wie deal.create: ans Ende der Spalte, Herkunft „von Hand“, Verlauf mit der handelnden Person
        const dealId = crypto.randomUUID();
        const [last] = await tx
          .select({ position: schema.deals.position })
          .from(schema.deals)
          .where(eq(schema.deals.stageId, stage.id))
          .orderBy(desc(schema.deals.position))
          .limit(1);
        await tx.insert(schema.deals).values({ id: dealId, contactId, stageId: stage.id, position: generateKeyBetween(last?.position ?? null, null), source: "hand" });
        await tx.insert(schema.events).values({ dealId, kind: "angelegt", toStage: stage.id, actorUser: user.id });
        if (body.note) {
          const noteId = crypto.randomUUID();
          await tx.insert(schema.dealNotes).values({ id: noteId, dealId, authorId: user.id, bodyEnc: await encryptField(ctx.s.fieldKey, body.note, `note:${noteId}`) });
          await tx.insert(schema.events).values({ dealId, kind: "notiz", actorUser: user.id });
        }
        return { id: contactId, existed: false, dealId: dealId as string | null };
      });
      if (result.dealId) await ctx.s.broadcaster.publish({ type: "board.changed" });
      return result;
    },
  }),

  "customers.update": defineOp({
    access: "session",
    body: z
      .object({
        id: uuid,
        name: text(120).min(1).optional(),
        email: text(200).email().nullable().optional(),
        phone: text(40).nullable().optional(),
      })
      .strict()
      .refine((b) => b.name !== undefined || b.email !== undefined || b.phone !== undefined),
    async run(ctx, { id, name, email, phone }) {
      const user = requireUser(ctx);
      const db = ctx.s.db;
      const [contact] = await db.select({ id: schema.contacts.id, name: schema.contacts.name, email: schema.contacts.email }).from(schema.contacts).where(eq(schema.contacts.id, id));
      if (!contact) throw new OpError("not_found");
      const set: Partial<typeof schema.contacts.$inferInsert> = {};
      const felder: string[] = [];
      if (name !== undefined && name !== contact.name) {
        set.name = name;
        // Von Hand gesetzt: wird nie mehr durch einen Namen aus Calendly oder Bexio ersetzt
        set.nameKey = nameKeyOf(name);
        set.nameAuto = false;
        felder.push("name");
      }
      if (email !== undefined && (email || null) !== contact.email) {
        set.email = email || null;
        set.emailNorm = normEmail(email);
        felder.push("email");
      }
      if (phone !== undefined) {
        // Nur geänderte Felder werden geschickt; die alte Nummer wird dafür nicht entschlüsselt.
        set.phoneEnc = await encryptOptional(ctx.s.fieldKey, phone, `contact:${id}:phone`);
        felder.push("phone");
      }
      if (!felder.length) return { changed: false, felder };

      const dealIds = await db.transaction(async (tx) => {
        if (set.emailNorm) {
          await lockEmail(tx, set.emailNorm);
          const other = await contactIdByEmail(tx, set.emailNorm, id);
          if (other) throw new OpError("email_taken", { contactId: other });
        }
        await tx.update(schema.contacts).set(set).where(eq(schema.contacts.id, id));
        // Wie deal.update: Version der Karten erhöhen, damit gleichzeitige Änderungen im Kartenpanel auffallen
        const deals = await tx
          .update(schema.deals)
          .set({ version: sql`${schema.deals.version} + 1`, updatedAt: new Date() })
          .where(eq(schema.deals.contactId, id))
          .returning({ id: schema.deals.id });
        if (deals.length) {
          await tx.insert(schema.events).values(deals.map((d) => ({ dealId: d.id, kind: "feld_geaendert", actorUser: user.id, details: { felder, kontakt: true } })));
        } else {
          await tx.insert(schema.events).values({ dealId: null, kind: "feld_geaendert", actorUser: user.id, details: { felder, contactId: id } });
        }
        return deals.map((d) => d.id);
      });
      for (const dealId of dealIds) await ctx.s.broadcaster.publish({ type: "deal.changed", dealId });
      return { changed: true, felder };
    },
  }),
};
