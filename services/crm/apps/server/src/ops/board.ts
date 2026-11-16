/**
 * Board: Karten anlegen, öffnen, ändern, verschieben, Notizen, Kurznotiz und Achtung auf der Karte.
 * Anliegen, Notizen, Kurznotiz, Achtung-Text und Telefon werden verschlüsselt gespeichert (Stufe 2).
 */
import { z } from "zod";
import { and, asc, count, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { generateKeyBetween } from "fractional-indexing";
import { schema } from "@crm/db";
import { decryptOptional, encryptOptional, encryptField, decryptField } from "../fieldCrypto.ts";
import { defineOp, OpError, requireUser, type OpContext, type OpDef } from "./types.ts";
import { readValues } from "../settings/store.ts";
import { CLOSED_POS, contactByEmail, FLAG_CANCELED, FLAG_RESCHEDULE, FLAG_STALE, followUpCounts, normBudget, STAGE, STAGE_KEY_BY_POS } from "../sync/rules.ts";
import { nameKeyOf } from "../sync/names.ts";
import { buildTimeline } from "./timeline.ts";
import { checkManualMoves } from "./manualMoves.ts";

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);
/** Kurznotiz auf der Karte: klein gehalten, damit sie ins Board passt. */
export const CARD_NOTE_MAX = 500;
const cardNoteContext = (dealId: string) => `deal:${dealId}:cardnote`;
/** Achtung: was nicht stimmt, ebenso kurz wie die Kurznotiz. */
export const ATTENTION_MAX = 500;
const attentionContext = (dealId: string) => `deal:${dealId}:attention`;

/** Stand der Achtung-Markierung einer Karte, wie Board und Detailansicht sie zeigen. */
export async function attentionOf(ctx: OpContext, deal: { id: string; attentionEnc: Uint8Array | null; attentionBy: string | null; attentionAt: Date | null }) {
  if (!deal.attentionAt) return { attention: false, attentionNote: null, attentionBy: null, attentionAt: null };
  return {
    attention: true,
    attentionNote: await decryptOptional(ctx.s.fieldKey, deal.attentionEnc, attentionContext(deal.id)),
    attentionBy: deal.attentionBy,
    attentionAt: deal.attentionAt.toISOString(),
  };
}

function normEmail(email: string | null | undefined) {
  return email ? email.trim().toLowerCase() : null;
}

async function dealRow(ctx: OpContext, id: string) {
  const [row] = await ctx.s.db
    .select({ deal: schema.deals, contact: schema.contacts })
    .from(schema.deals)
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .where(eq(schema.deals.id, id));
  if (!row) throw new OpError("not_found");
  return row;
}

async function lastPositionInStage(ctx: OpContext, stageId: number) {
  const [last] = await ctx.s.db
    .select({ position: schema.deals.position })
    .from(schema.deals)
    .where(eq(schema.deals.stageId, stageId))
    .orderBy(desc(schema.deals.position))
    .limit(1);
  return last?.position ?? null;
}

async function ensureStage(ctx: OpContext, stageId: number) {
  const [stage] = await ctx.s.db.select().from(schema.stages).where(eq(schema.stages.id, stageId));
  if (!stage) throw new OpError("invalid_input");
  return stage;
}

const changeSchema = z
  .object({
    name: text(120).min(1),
    email: text(200).email().nullable(),
    phone: text(40).nullable(),
    concern: text(5000).nullable(),
    budget: text(40).nullable(),
    package: z.enum(["klein", "mittel", "gross"]).nullable(),
    program: text(120).nullable(),
    paymentState: text(80).nullable(),
    ownerId: uuid.nullable(),
    flags: z.array(text(60)).max(10),
  })
  .partial()
  .strict();

export const boardOps: Record<string, OpDef<any>> = {
  "board.get": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const stageRows = await ctx.s.db.select().from(schema.stages).orderBy(asc(schema.stages.position));
      // key: feste Bedeutung der Spalte (anfrage, gebucht, gefuehrt, angebot, nachfassen, gewonnen, bezahlt, verloren)
      const stages = stageRows.map((st) => ({ ...st, key: STAGE_KEY_BY_POS.get(st.position) ?? null }));
      const rows = await ctx.s.db
        .select({ deal: schema.deals, contactName: schema.contacts.name })
        .from(schema.deals)
        .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
        .orderBy(asc(schema.deals.position));
      // Woher die Karte in ihre Spalte kam (letzte Bewegung), nächster und letzter Termin – je eine Abfrage für alle
      const lastMoves = (await ctx.s.db.execute(
        sql`SELECT DISTINCT ON (deal_id) deal_id, from_stage FROM events WHERE deal_id IS NOT NULL AND to_stage IS NOT NULL ORDER BY deal_id, created_at DESC, id DESC`,
      )) as unknown;
      const nextBookings = (await ctx.s.db.execute(
        sql`SELECT DISTINCT ON (deal_id) deal_id, start_at, kind FROM bookings WHERE deal_id IS NOT NULL AND status = 'gebucht' AND start_at > now() ORDER BY deal_id, start_at ASC`,
      )) as unknown;
      const lastBookings = (await ctx.s.db.execute(
        sql`SELECT DISTINCT ON (deal_id) deal_id, start_at, kind FROM bookings WHERE deal_id IS NOT NULL AND status <> 'abgesagt' AND start_at <= now() ORDER BY deal_id, start_at DESC`,
      )) as unknown;
      const lastReminders = (await ctx.s.db.execute(
        sql`SELECT DISTINCT ON (deal_id) deal_id, sent_at FROM reminders WHERE status = 'gesendet' AND sent_at IS NOT NULL ORDER BY deal_id, sent_at DESC`,
      )) as unknown;
      const rowsOf = (res: unknown) => (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
      const cameFrom = new Map(rowsOf(lastMoves).map((r) => [String(r.deal_id), r.from_stage === null ? null : Number(r.from_stage)]));
      const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? new Date(String(v)).toISOString() : null);
      const nextBooking = new Map(rowsOf(nextBookings).map((r) => [String(r.deal_id), { at: iso(r.start_at), kind: String(r.kind) }]));
      const lastBooking = new Map(rowsOf(lastBookings).map((r) => [String(r.deal_id), { at: iso(r.start_at), kind: String(r.kind) }]));
      const lastReminder = new Map(rowsOf(lastReminders).map((r) => [String(r.deal_id), iso(r.sent_at)]));
      // Wie oft nachgefasst (nur für Karten in „Nachfassen“ und „Nachgefasst“ angezeigt)
      const followUps = await followUpCounts(ctx.s);
      const deals = await Promise.all(
        rows.map(async ({ deal, contactName }) => {
          const concern = await decryptOptional(ctx.s.fieldKey, deal.concernEnc, `deal:${deal.id}:concern`);
          const cardNote = await decryptOptional(ctx.s.fieldKey, deal.cardNoteEnc, cardNoteContext(deal.id));
          return {
            id: deal.id,
            stageId: deal.stageId,
            position: deal.position,
            name: contactName,
            concernPreview: concern ? concern.slice(0, 120) : null,
            budget: deal.budgetNorm ?? deal.budgetRaw,
            source: deal.source,
            flags: deal.flags,
            package: deal.package,
            program: deal.program,
            paymentState: deal.paymentState,
            ownerId: deal.ownerId,
            version: deal.version,
            stageSince: deal.stageSince.toISOString(),
            lastActivityAt: deal.lastActivityAt.toISOString(),
            closedAt: deal.closedAt?.toISOString() ?? null,
            createdAt: deal.createdAt.toISOString(),
            cameFromStageId: cameFrom.get(deal.id) ?? null,
            nextBookingAt: nextBooking.get(deal.id)?.at ?? null,
            nextBookingKind: nextBooking.get(deal.id)?.kind ?? null,
            lastBookingAt: lastBooking.get(deal.id)?.at ?? null,
            lastBookingKind: lastBooking.get(deal.id)?.kind ?? null,
            lastReminderAt: lastReminder.get(deal.id) ?? null,
            followUps: followUps.get(deal.id) ?? 0,
            cardNote,
            cardNoteBy: cardNote ? deal.cardNoteBy : null,
            cardNoteAt: cardNote ? (deal.cardNoteAt?.toISOString() ?? null) : null,
            ...(await attentionOf(ctx, deal)),
          };
        }),
      );
      const users = await ctx.s.db
        .select({ id: schema.users.id, name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.active, true));
      const { staleDays, autoCloseDays, followUpDays, maxFollowUps } = await readValues(ctx.s.db, "general");
      return { stages, deals, users, settings: { staleDays, autoCloseDays, followUpDays, maxFollowUps } };
    },
  }),

  "deal.get": defineOp({
    access: "session",
    body: z.object({ id: uuid }),
    async run(ctx, { id }) {
      const user = requireUser(ctx);
      const { deal, contact } = await dealRow(ctx, id);
      await ctx.s.db.insert(schema.accessLog).values({ userId: user.id, deviceId: ctx.payload.deviceId, dealId: id, kind: "geoeffnet" });

      // Auffällig viele geöffnete Karten in kurzer Zeit?
      const [{ value: recent } = { value: 0 }] = await ctx.s.db
        .select({ value: count() })
        .from(schema.accessLog)
        .where(and(eq(schema.accessLog.userId, user.id), gte(schema.accessLog.createdAt, new Date(Date.now() - 10 * 60_000))));
      if (recent === 51) {
        await ctx.s.securityLog.record({
          kind: "access.bulk",
          severity: "high",
          userId: user.id,
          deviceId: ctx.payload.deviceId,
          ip: ctx.meta.ip,
          country: ctx.meta.country,
          details: { opened10min: recent },
        });
      }

      const notes = await ctx.s.db
        .select({ note: schema.dealNotes, author: schema.users.name })
        .from(schema.dealNotes)
        .innerJoin(schema.users, eq(schema.users.id, schema.dealNotes.authorId))
        .where(eq(schema.dealNotes.dealId, id))
        .orderBy(asc(schema.dealNotes.createdAt));
      const history = await ctx.s.db
        .select()
        .from(schema.events)
        .where(eq(schema.events.dealId, id))
        .orderBy(asc(schema.events.createdAt));
      // Lesbarer Verlauf (Mails mit Betreff, Termine, Rechnungen, Bewegungen), neueste zuerst
      const timeline = await buildTimeline(ctx.s, { dealIds: [id] });
      return {
        id: deal.id,
        stageId: deal.stageId,
        version: deal.version,
        name: contact.name,
        email: contact.email,
        phone: await decryptOptional(ctx.s.fieldKey, contact.phoneEnc, `contact:${contact.id}:phone`),
        concern: await decryptOptional(ctx.s.fieldKey, deal.concernEnc, `deal:${deal.id}:concern`),
        budget: deal.budgetNorm ?? deal.budgetRaw,
        package: deal.package,
        program: deal.program,
        paymentState: deal.paymentState,
        ownerId: deal.ownerId,
        source: deal.source,
        flags: deal.flags,
        createdAt: deal.createdAt.toISOString(),
        stageSince: deal.stageSince.toISOString(),
        lastActivityAt: deal.lastActivityAt.toISOString(),
        closedAt: deal.closedAt?.toISOString() ?? null,
        cardNote: await decryptOptional(ctx.s.fieldKey, deal.cardNoteEnc, cardNoteContext(deal.id)),
        cardNoteBy: deal.cardNoteEnc ? deal.cardNoteBy : null,
        cardNoteAt: deal.cardNoteEnc ? (deal.cardNoteAt?.toISOString() ?? null) : null,
        ...(await attentionOf(ctx, deal)),
        notes: await Promise.all(
          notes.map(async ({ note, author }) => ({
            id: note.id,
            author,
            createdAt: note.createdAt.toISOString(),
            body: await decryptField(ctx.s.fieldKey, note.bodyEnc, `note:${note.id}`),
          })),
        ),
        history: history.map((e) => ({
          kind: e.kind,
          fromStage: e.fromStage,
          toStage: e.toStage,
          actorUser: e.actorUser,
          actorSystem: e.actorSystem,
          signal: typeof (e.details as { signal?: unknown })?.signal === "string" ? (e.details as { signal: string }).signal : null,
          createdAt: e.createdAt.toISOString(),
        })),
        timeline: timeline.entries,
        timelineOlder: timeline.older,
      };
    },
  }),

  "deal.create": defineOp({
    access: "session",
    body: z
      .object({
        name: text(120).min(1),
        email: text(200).email().nullable().default(null),
        phone: text(40).nullable().default(null),
        concern: text(5000).nullable().default(null),
        budget: text(40).nullable().default(null),
        stageId: z.number().int().positive().optional(),
      })
      .strict(),
    async run(ctx, body) {
      const user = requireUser(ctx);
      const stages = await ctx.s.db.select().from(schema.stages).orderBy(asc(schema.stages.position));
      const stage = body.stageId ? await ensureStage(ctx, body.stageId) : stages[0]!;
      const position = generateKeyBetween(await lastPositionInStage(ctx, stage.id), null);
      const { id, reusedContact } = await ctx.s.db.transaction(async (tx) => {
        // Gibt es die Person (Haupt- oder weitere Adresse) schon, bekommt sie eine weitere Karte statt eines Doppels.
        // Gleiche Sperre wie customers.create: zwei gleichzeitige Anfragen mit derselben Adresse legen kein Doppel an.
        if (body.email) await tx.execute(sql`SELECT pg_advisory_xact_lock(4243, hashtext(${normEmail(body.email)}))`);
        const existing = body.email ? await contactByEmail({ ...ctx.s, db: tx as unknown as typeof ctx.s.db }, normEmail(body.email)) : null;
        const contactId = existing ?? crypto.randomUUID();
        const dealId = crypto.randomUUID();
        if (!existing) {
          await tx.insert(schema.contacts).values({
            id: contactId,
            name: body.name,
            nameKey: nameKeyOf(body.name),
            nameAuto: false,
            email: body.email,
            emailNorm: normEmail(body.email),
            phoneEnc: await encryptOptional(ctx.s.fieldKey, body.phone, `contact:${contactId}:phone`),
          });
        }
        await tx.insert(schema.deals).values({
          id: dealId,
          contactId,
          stageId: stage.id,
          position,
          budgetRaw: body.budget,
          budgetNorm: normBudget(body.budget),
          concernEnc: await encryptOptional(ctx.s.fieldKey, body.concern, `deal:${dealId}:concern`),
          source: "hand",
        });
        await tx.insert(schema.events).values({ dealId, kind: "angelegt", toStage: stage.id, actorUser: user.id });
        return { id: dealId, reusedContact: Boolean(existing) };
      });
      await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      return { id, reusedContact };
    },
  }),

  "deal.update": defineOp({
    access: "session",
    body: z.object({ id: uuid, version: z.number().int().positive(), changes: changeSchema }).strict(),
    async run(ctx, { id, version, changes }) {
      const user = requireUser(ctx);
      const { deal, contact } = await dealRow(ctx, id);
      if (deal.version !== version) return { conflict: true, version: deal.version };
      // Bearbeiten zählt als Aktivität: eine Karte in Arbeit geht nicht automatisch nach „Verloren“
      const dealSet: Partial<typeof schema.deals.$inferInsert> = { version: version + 1, updatedAt: new Date(), lastActivityAt: new Date() };
      const contactSet: Partial<typeof schema.contacts.$inferInsert> = {};
      if (changes.name !== undefined) Object.assign(contactSet, { name: changes.name, nameKey: nameKeyOf(changes.name), nameAuto: false });
      if (changes.email !== undefined) {
        contactSet.email = changes.email;
        contactSet.emailNorm = normEmail(changes.email);
      }
      if (changes.phone !== undefined) contactSet.phoneEnc = await encryptOptional(ctx.s.fieldKey, changes.phone, `contact:${contact.id}:phone`);
      if (changes.concern !== undefined) dealSet.concernEnc = await encryptOptional(ctx.s.fieldKey, changes.concern, `deal:${id}:concern`);
      if (changes.budget !== undefined) {
        // Handeingabe: Anzeige folgt der Eingabe (vereinheitlicht, wenn sie wie ein Bereich aussieht)
        dealSet.budgetRaw = changes.budget;
        dealSet.budgetNorm = normBudget(changes.budget);
      }
      if (changes.package !== undefined) dealSet.package = changes.package;
      if (changes.program !== undefined) dealSet.program = changes.program;
      if (changes.paymentState !== undefined) dealSet.paymentState = changes.paymentState;
      if (changes.ownerId !== undefined) dealSet.ownerId = changes.ownerId;
      if (changes.flags !== undefined) dealSet.flags = changes.flags;
      const updated = await ctx.s.db.transaction(async (tx) => {
        const res = await tx
          .update(schema.deals)
          .set(dealSet)
          .where(and(eq(schema.deals.id, id), eq(schema.deals.version, version)))
          .returning({ id: schema.deals.id });
        if (res.length === 0) return false;
        if (Object.keys(contactSet).length) await tx.update(schema.contacts).set(contactSet).where(eq(schema.contacts.id, contact.id));
        await tx.insert(schema.events).values({ dealId: id, kind: "feld_geaendert", actorUser: user.id, details: { felder: Object.keys(changes) } });
        return true;
      });
      if (!updated) return { conflict: true };
      await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      return { version: version + 1 };
    },
  }),

  "deal.move": defineOp({
    access: "session",
    body: z
      .object({
        id: uuid,
        version: z.number().int().positive(),
        toStageId: z.number().int().positive(),
        afterId: uuid.nullable().default(null),
        beforeId: uuid.nullable().default(null),
      })
      .strict(),
    async run(ctx, { id, version, toStageId, afterId, beforeId }) {
      const user = requireUser(ctx);
      const toStage = await ensureStage(ctx, toStageId);
      const { deal } = await dealRow(ctx, id);
      if (deal.version !== version) return { conflict: true, version: deal.version };
      const neighbours = await ctx.s.db
        .select({ id: schema.deals.id, position: schema.deals.position, stageId: schema.deals.stageId })
        .from(schema.deals)
        .where(inArray(schema.deals.id, [afterId, beforeId].filter((x): x is string => !!x)));
      const above = neighbours.find((n) => n.id === afterId && n.stageId === toStageId)?.position ?? null;
      const below = neighbours.find((n) => n.id === beforeId && n.stageId === toStageId)?.position ?? null;
      let position: string;
      try {
        position = generateKeyBetween(above, below);
      } catch {
        position = generateKeyBetween(await lastPositionInStage(ctx, toStageId), null);
      }
      const stageChanged = deal.stageId !== toStageId;
      const now = new Date();
      const res = await ctx.s.db.transaction(async (tx) => {
        const r = await tx
          .update(schema.deals)
          .set({
            stageId: toStageId,
            position,
            version: version + 1,
            updatedAt: now,
            ...(stageChanged
              ? {
                  stageSince: now,
                  // Verschieben von Hand zählt als Aktivität; Bezahlt/Verloren gelten als abgeschlossen
                  lastActivityAt: now,
                  closedAt: CLOSED_POS.has(toStage.position) ? now : null,
                  // Von Hand in eine andere Spalte: automatische Markierungen von Verloren/Nachfassen fallen weg
                  flags: deal.flags.filter((f) => (toStage.position === STAGE.verloren ? true : f !== FLAG_STALE && f !== FLAG_CANCELED) && (toStage.position === STAGE.nachfassen || f !== FLAG_RESCHEDULE)),
                }
              : {}),
          })
          .where(and(eq(schema.deals.id, id), eq(schema.deals.version, version)))
          .returning({ id: schema.deals.id });
        if (r.length && stageChanged) {
          await tx.insert(schema.events).values({ dealId: id, kind: "verschoben", fromStage: deal.stageId, toStage: toStageId, actorUser: user.id });
        }
        return r.length > 0;
      });
      if (!res) return { conflict: true };
      await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      // Auffällig viele Karten von Hand verschoben?
      if (stageChanged) await checkManualMoves(ctx.s);
      return { version: version + 1, position };
    },
  }),

  /**
   * Kurznotiz auf der Karte setzen oder leeren. `previous` ist der Text, von dem die Bearbeitung ausging: Hat jemand
   * anderes die Notiz inzwischen geändert, wird nichts überschrieben, sondern der aktuelle Stand zurückgegeben.
   * Zählt bewusst nicht als Aktivität: Eine Notiz ist keine Reaktion der Kundin, Nachfassen und Verloren laufen weiter.
   * Die Version der Karte bleibt, damit ein gleichzeitiges Verschieben oder Bearbeiten nicht in einen Konflikt läuft.
   */
  "deal.setCardNote": defineOp({
    access: "session",
    body: z
      .object({
        id: uuid,
        note: text(CARD_NOTE_MAX).nullable(),
        previous: z.string().max(CARD_NOTE_MAX * 4).nullable(),
      })
      .strict(),
    async run(ctx, { id, note, previous }) {
      const user = requireUser(ctx);
      const next = note ? note : null;
      const res = await ctx.s.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ enc: schema.deals.cardNoteEnc, by: schema.deals.cardNoteBy, at: schema.deals.cardNoteAt })
          .from(schema.deals)
          .where(eq(schema.deals.id, id))
          .for("update");
        if (!row) throw new OpError("not_found");
        const current = await decryptOptional(ctx.s.fieldKey, row.enc, cardNoteContext(id));
        const state = { note: current, by: current ? row.by : null, at: current ? (row.at?.toISOString() ?? null) : null };
        if ((current ?? null) !== (previous ?? null)) return { conflict: true as const, ...state };
        if (next === current) return { changed: false as const, ...state };
        const at = new Date();
        await tx
          .update(schema.deals)
          .set({
            cardNoteEnc: await encryptOptional(ctx.s.fieldKey, next, cardNoteContext(id)),
            cardNoteBy: next ? user.id : null,
            cardNoteAt: next ? at : null,
            updatedAt: at,
          })
          .where(eq(schema.deals.id, id));
        await tx.insert(schema.events).values({ dealId: id, kind: "feld_geaendert", actorUser: user.id, details: { felder: ["cardNote"] } });
        return { changed: true as const, note: next, by: next ? user.id : null, at: next ? at.toISOString() : null };
      });
      if ("changed" in res && res.changed) await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      return res;
    },
  }),

  /**
   * Achtung setzen, den Text ändern oder als erledigt entfernen. `previous` ist der Stand, von dem die Bearbeitung
   * ausging: Hat jemand anderes die Markierung inzwischen geändert, wird nichts überschrieben, sondern der aktuelle Stand
   * zurückgegeben. Wie die Kurznotiz keine Aktivität und keine neue Version der Karte: Fristen laufen weiter, ein
   * gleichzeitiges Verschieben gerät nicht in einen Konflikt. Im Verlauf steht, wer wann gesetzt, geändert oder erledigt
   * hat, aber nicht der Text.
   */
  "deal.setAttention": defineOp({
    access: "session",
    body: z
      .object({
        id: uuid,
        active: z.boolean(),
        note: text(ATTENTION_MAX).nullable(),
        previous: z.object({ active: z.boolean(), note: z.string().max(ATTENTION_MAX * 4).nullable() }).strict(),
      })
      .strict(),
    async run(ctx, { id, active, note, previous }) {
      const user = requireUser(ctx);
      const nextNote = active && note ? note : null;
      const res = await ctx.s.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: schema.deals.id, attentionEnc: schema.deals.attentionEnc, attentionBy: schema.deals.attentionBy, attentionAt: schema.deals.attentionAt })
          .from(schema.deals)
          .where(eq(schema.deals.id, id))
          .for("update");
        if (!row) throw new OpError("not_found");
        const state = await attentionOf(ctx, row);
        if (state.attention !== previous.active || (state.attentionNote ?? null) !== (previous.note || null)) return { conflict: true as const, ...state };
        if (state.attention === active && (state.attentionNote ?? null) === nextNote) return { changed: false as const, ...state };
        const at = new Date();
        await tx
          .update(schema.deals)
          .set({
            attentionEnc: await encryptOptional(ctx.s.fieldKey, nextNote, attentionContext(id)),
            attentionBy: active ? user.id : null,
            attentionAt: active ? at : null,
            updatedAt: at,
          })
          .where(eq(schema.deals.id, id));
        const aktion = !active ? "erledigt" : state.attention ? "geaendert" : "gesetzt";
        await tx.insert(schema.events).values({ dealId: id, kind: "achtung", actorUser: user.id, details: { aktion } });
        return {
          changed: true as const,
          attention: active,
          attentionNote: nextNote,
          attentionBy: active ? user.id : null,
          attentionAt: active ? at.toISOString() : null,
        };
      });
      if ("changed" in res && res.changed) await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      return res;
    },
  }),

  "deal.addNote": defineOp({
    access: "session",
    body: z.object({ id: uuid, body: text(10000).min(1) }).strict(),
    async run(ctx, { id, body }) {
      const user = requireUser(ctx);
      await dealRow(ctx, id);
      const noteId = crypto.randomUUID();
      await ctx.s.db.transaction(async (tx) => {
        await tx.insert(schema.dealNotes).values({
          id: noteId,
          dealId: id,
          authorId: user.id,
          bodyEnc: await encryptField(ctx.s.fieldKey, body, `note:${noteId}`),
        });
        await tx.insert(schema.events).values({ dealId: id, kind: "notiz", actorUser: user.id });
        await tx.update(schema.deals).set({ lastActivityAt: new Date() }).where(eq(schema.deals.id, id));
      });
      await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      return { id: noteId };
    },
  }),
};
