/**
 * „Nicht erschienen“ von Hand (Knopf in der Karte): wie die Erkennung über Zoom oder Calendly, aber durch eine
 * Person. Karte nach „Nicht erschienen“ mit der Markierung „nicht erschienen“; das letzte vergangene Kennenlerngespräch
 * gilt als nicht erschienen (die Prüfung über Zoom überschreibt das nicht mehr).
 */
import { z } from "zod";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { generateKeyBetween } from "fractional-indexing";
import { schema } from "@crm/db";
import { defineOp, OpError, requireUser, type OpDef } from "./types.ts";
import { FLAG_NOSHOW, STAGE } from "../sync/rules.ts";
import { checkManualMoves } from "./manualMoves.ts";

export const noShowOps: Record<string, OpDef<any>> = {
  "deal.markNoShow": defineOp({
    access: "session",
    body: z.object({ id: z.string().uuid(), version: z.number().int().positive() }).strict(),
    async run(ctx, { id, version }) {
      const user = requireUser(ctx);
      const db = ctx.s.db;
      const [row] = await db
        .select({ deal: schema.deals, pos: schema.stages.position })
        .from(schema.deals)
        .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
        .where(eq(schema.deals.id, id));
      if (!row) throw new OpError("not_found");
      if (row.deal.version !== version) return { conflict: true, version: row.deal.version };
      const [target] = await db.select().from(schema.stages).where(eq(schema.stages.position, STAGE.nicht_erschienen));
      if (!target) throw new OpError("invalid_input");
      const [first] = await db.select({ p: schema.deals.position }).from(schema.deals).where(eq(schema.deals.stageId, target.id)).orderBy(schema.deals.position).limit(1);
      const now = new Date();
      const moved = row.deal.stageId !== target.id;
      const flags = [...new Set([...row.deal.flags, FLAG_NOSHOW])];
      const ok = await db.transaction(async (tx) => {
        const r = await tx
          .update(schema.deals)
          .set({
            flags,
            version: version + 1,
            updatedAt: now,
            lastActivityAt: now,
            closedAt: null,
            ...(moved ? { stageId: target.id, stageSince: now, position: generateKeyBetween(null, first?.p ?? null) } : {}),
          })
          .where(and(eq(schema.deals.id, id), eq(schema.deals.version, version)))
          .returning({ id: schema.deals.id });
        if (!r.length) return false;
        await tx.insert(schema.events).values({
          dealId: id,
          kind: moved ? "verschoben" : "markiert",
          fromStage: moved ? row.deal.stageId : null,
          toStage: moved ? target.id : null,
          actorUser: user.id,
          details: { signal: "nicht_erschienen" },
        });
        // Letztes vergangenes Kennenlerngespräch dieser Karte: nicht erschienen
        const [b] = await tx
          .select({ id: schema.bookings.id })
          .from(schema.bookings)
          .where(and(eq(schema.bookings.dealId, id), eq(schema.bookings.kind, "kennenlernen"), lt(schema.bookings.startAt, now), sql`${schema.bookings.status} <> 'abgesagt'`))
          .orderBy(desc(schema.bookings.startAt))
          .limit(1);
        if (b) await tx.update(schema.bookings).set({ attendance: "nicht_erschienen", attendanceCheckedAt: now, seenPast: true }).where(eq(schema.bookings.id, b.id));
        return true;
      });
      if (!ok) return { conflict: true };
      await ctx.s.broadcaster.publish({ type: "deal.changed", dealId: id });
      if (moved) await checkManualMoves(ctx.s);
      return { version: version + 1 };
    },
  }),
};
