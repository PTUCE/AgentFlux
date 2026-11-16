/**
 * Abgleich-Status und Eingangskorb.
 */
import { z } from "zod";
import { and, count, desc, eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { isOwnAddress, normEmail } from "@crm/parsers";
import { defineOp, OpError, requireUser, type OpDef } from "./types.ts";
import { readValues } from "../settings/store.ts";
import { addContactEmail, contactByEmail, createDeal, dealById, decJson, moveDeal, normBudget, STAGE } from "../sync/rules.ts";
import { suggestFor, suggestionContext } from "../sync/suggest.ts";
import { updatePaymentState } from "../sync/bexio.ts";
import { runSource, SOURCES, type SourceName } from "../sync/scheduler.ts";

type InboxData = {
  subject?: string;
  from?: string;
  fromName?: string | null;
  to?: string[];
  toNames?: string[];
  /** Absender nicht bestätigt: erkannter Typ und bei einer Anfrage deren Angaben. */
  kind?: string;
  name?: string;
  email?: string | null;
  phone?: string | null;
  concern?: string | null;
  budgetRaw?: string | null;
  date?: string;
  snippet?: string;
  documentNr?: string;
  contactName?: string;
  total?: number;
  currency?: string | null;
  issuedAt?: string | null;
  program?: string | null;
  /** Selbstkontrolle: Spalte der Karte, Fakten und weitere Karten derselben Person in Gewonnen/Bezahlt. */
  stage?: string;
  facts?: string[];
  wonElsewhere?: string[];
};

export const syncOps: Record<string, OpDef<any>> = {
  "sync.status": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const rows = await ctx.s.db.select().from(schema.sourceState);
      const byName = new Map(rows.map((r) => [r.source, r]));
      const enabled = {
        postfach: (await readValues(ctx.s.db, "imap")).enabled,
        calendly: (await readValues(ctx.s.db, "calendly")).enabled,
        bexio: (await readValues(ctx.s.db, "bexio")).enabled,
        zoom: (await readValues(ctx.s.db, "zoom")).enabled,
      };
      const [{ value: inboxOpen } = { value: 0 }] = await ctx.s.db.select({ value: count() }).from(schema.inboxItems).where(eq(schema.inboxItems.status, "offen"));
      return {
        live: ctx.s.config.SYNC_LIVE,
        sources: (Object.keys(SOURCES) as SourceName[]).map((name) => {
          const r = byName.get(name);
          return {
            name,
            enabled: enabled[name],
            everyMs: SOURCES[name].every,
            lastOkAt: r?.lastOkAt?.toISOString() ?? null,
            lastRunAt: r?.lastRunAt?.toISOString() ?? null,
            lastError: r?.lastError ?? null,
          };
        }),
        inboxOpen,
      };
    },
  }),

  "inbox.list": defineOp({
    access: "admin",
    body: z.object({}).strict(),
    async run(ctx) {
      const rows = await ctx.s.db.select().from(schema.inboxItems).where(eq(schema.inboxItems.status, "offen")).orderBy(desc(schema.inboxItems.createdAt)).limit(200);
      const items = await Promise.all(
        rows.map(async (r) => ({
          id: r.id,
          source: r.source,
          reason: r.reason,
          dealId: r.dealId,
          createdAt: r.createdAt.toISOString(),
          data: (await decJson<InboxData>(ctx.s, r.dataEnc, `inbox:${r.id}`)) ?? {},
        })),
      );
      // Vorschläge über den Namen, nur zum Anklicken (nie automatisch zugeordnet)
      const sctx = items.length ? await suggestionContext(ctx.s) : null;
      return items.map((item) => ({ ...item, suggestions: sctx ? suggestFor(item, sctx) : [] }));
    },
  }),

  "inbox.resolve": defineOp({
    access: "admin",
    body: z.object({ id: z.string().uuid(), action: z.enum(["anlegen", "zuordnen", "ignorieren", "erledigt"]), dealId: z.string().uuid().optional() }).strict(),
    async run(ctx, { id, action, dealId }) {
      const user = requireUser(ctx);
      // Alles in einem Schritt, und der Eintrag wird beim Lesen gesperrt: ein Doppelklick oder zwei Personen
      // gleichzeitig legen nicht zwei Karten an.
      const resultDeal = await ctx.s.db.transaction(async (tx) => {
        const t = { ...ctx.s, db: tx as unknown as typeof ctx.s.db };
        const [item] = await tx.select().from(schema.inboxItems).where(and(eq(schema.inboxItems.id, id), eq(schema.inboxItems.status, "offen"))).for("update");
        if (!item) throw new OpError("not_found");
        // Selbstkontrolle: nur ein Hinweis zu einer bestehenden Karte. Die Karte wird von Hand geprüft und bei Bedarf
        // auf dem Board verschoben; hier lässt sich der Eintrag nur abhaken.
        if (item.source === "pruefung" || action === "erledigt") {
          if (item.source !== "pruefung" || action !== "erledigt") throw new OpError("invalid_input");
          await tx.update(schema.inboxItems).set({ status: "erledigt", resolvedBy: user.id, resolvedAt: new Date() }).where(and(eq(schema.inboxItems.id, id), eq(schema.inboxItems.status, "offen")));
          return item.dealId;
        }
        const data = (await decJson<InboxData>(t, item.dataEnc, `inbox:${item.id}`)) ?? {};
        // Absender nicht bestätigt: Nur eine Anfrage lässt sich übernehmen, und zwar mit der Adresse der Anfragenden,
        // nie mit der eigenen Absenderadresse. Angebote, Zusagen usw. bitte von Hand auf dem Board prüfen.
        const unverified = item.reason === "absender_ungeprueft";
        if (unverified && action !== "ignorieren" && data.kind !== "anfrage") throw new OpError("invalid_input");
        const raw = normEmail(unverified ? (data.email ?? null) : (data.from ?? data.to?.[0] ?? null));
        // Eine eigene Adresse wird nie einer Person zugeordnet.
        const address = raw && !isOwnAddress(raw) ? raw : null;
        const stageFor = item.reason.startsWith("zusage") ? STAGE.gewonnen : item.reason.startsWith("angebot") ? STAGE.angebot : item.source === "bexio" ? STAGE.gewonnen : STAGE.anfrage;
        let dealRef: string | null = null;

        if (action === "anlegen") {
          // Bestehende Person mit dieser Adresse weiterverwenden, statt eine zweite anzulegen.
          const contactId = address ? await contactByEmail(t, address) : null;
          const budgetNorm = unverified ? normBudget(data.budgetRaw) : null;
          const deal = await createDeal(
            t,
            unverified
              ? {
                  name: data.name || address || "Unbekannt",
                  email: address,
                  phone: data.phone ?? null,
                  concern: data.concern ?? null,
                  budgetRaw: data.budgetRaw ?? null,
                  budgetNorm,
                  stagePos: STAGE.anfrage,
                  source: "formular",
                  contactId,
                  flags: data.budgetRaw && !budgetNorm ? ["Budget prüfen"] : [],
                }
              : {
                  name: data.contactName || data.fromName || address || "Unbekannt",
                  email: address,
                  concern: data.snippet ?? null,
                  stagePos: stageFor,
                  source: item.source === "bexio" ? "bexio" : "email",
                  contactId,
                },
            item.source === "bexio" ? "bexio" : "postfach",
            { signal: "eingangskorb" },
          );
          dealRef = deal.id;
        } else if (action === "zuordnen") {
          if (!dealId) throw new OpError("invalid_input");
          const deal = await dealById(t, dealId);
          if (!deal) throw new OpError("not_found");
          if (address) await addContactEmail(t, deal.contactId, address);
          if (item.source === "email" && stageFor !== STAGE.anfrage) await moveDeal(t, deal, stageFor, "postfach", { signal: "eingangskorb" });
          dealRef = deal.id;
        }

        if (item.source === "bexio" && dealRef) {
          await tx.update(schema.invoices).set({ dealId: dealRef, matchVia: "hand" }).where(eq(schema.invoices.bexioId, Number(item.ref)));
          const deal = await dealById(t, dealRef);
          if (deal) await updatePaymentState(t, deal);
        }
        if (item.source === "email" && dealRef) {
          await tx.update(schema.emails).set({ dealId: dealRef, status: "verarbeitet" }).where(eq(schema.emails.messageId, item.ref));
        }
        await tx
          .update(schema.inboxItems)
          .set({ status: action === "ignorieren" ? "ignoriert" : "erledigt", dealId: dealRef, resolvedBy: user.id, resolvedAt: new Date() })
          .where(and(eq(schema.inboxItems.id, id), eq(schema.inboxItems.status, "offen")));
        return dealRef;
      });
      await ctx.s.broadcaster.publish({ type: "board.changed" });
      return { ok: true, dealId: resultDeal };
    },
  }),

  "admin.sync.run": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ source: z.enum(["postfach", "calendly", "bexio"]) }).strict(),
    async run(ctx, { source }) {
      if (!ctx.s.config.SYNC_LIVE) throw new OpError("settings_invalid", { message: "Der Abgleich mit echten Daten ist noch nicht freigegeben." });
      return runSource(ctx.s, source);
    },
  }),
};
