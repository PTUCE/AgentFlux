import { z } from "zod";
import { desc, eq, inArray, isNotNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { defineOp, requireUser, type OpDef } from "./types.ts";
import { attentionOf } from "./board.ts";

/** Höchstens so viele Einträge; mehr passt nicht sinnvoll in die Liste. */
const LIMIT = 50;

export const notificationOps: Record<string, OpDef<any>> = {
  "notifications.list": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const user = requireUser(ctx);
      const rows = await ctx.s.db
        .select({
          id: schema.deals.id,
          attentionEnc: schema.deals.attentionEnc,
          attentionBy: schema.deals.attentionBy,
          attentionAt: schema.deals.attentionAt,
          name: schema.contacts.name,
          stage: schema.stages.name,
        })
        .from(schema.deals)
        .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
        .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
        .where(isNotNull(schema.deals.attentionAt))
        .orderBy(desc(schema.deals.attentionAt))
        .limit(LIMIT);
      const byIds = [...new Set(rows.map((r) => r.attentionBy).filter((x): x is string => !!x))];
      const names = byIds.length
        ? new Map((await ctx.s.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, byIds))).map((u) => [u.id, u.name]))
        : new Map<string, string>();
      const attention = await Promise.all(
        rows.map(async (r) => {
          const a = await attentionOf(ctx, r);
          return {
            dealId: r.id,
            name: r.name,
            stage: r.stage,
            note: a.attentionNote,
            byMe: r.attentionBy === user.id,
            byName: r.attentionBy ? (names.get(r.attentionBy) ?? null) : null,
            at: a.attentionAt,
          };
        }),
      );
      return { attention };
    },
  }),
};
