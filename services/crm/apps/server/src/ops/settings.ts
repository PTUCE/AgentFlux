/**
 * Einstellungen, nur für Superadmins. Lesen braucht eine Passkey-Bestätigung
 * innert 30 Minuten, Ändern und Testen innert REAUTH_MINUTES. Jede Änderung steht im
 * Sicherheitsprotokoll, ohne Werte; geänderte Zugangsdaten lösen eine Warnung aus.
 */
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { publicSettings, readValues, saveTestResult, SECTION_NAMES, SettingsError, updateSection, type Section } from "../settings/store.ts";
import { activeKinds, inSendWindow, MailError, plan, sendTestReminder } from "../sync/reminders.ts";
import { testConnection } from "../settings/connections.ts";
import { BINDING_COOKIE, PENDING_MS, startBexioAuth } from "../integrations/bexio.ts";
import { OAuthError } from "../integrations/oauth.ts";
import { defineOp, OpError, requireUser, type OpContext, type OpDef } from "./types.ts";

const sectionSchema = z.enum(SECTION_NAMES as [Section, ...Section[]]);

function meta(ctx: OpContext) {
  return { ip: ctx.meta.ip, country: ctx.meta.country, userAgent: ctx.meta.userAgent, deviceId: ctx.payload.deviceId };
}

export const settingsOps: Record<string, OpDef<any>> = {
  "admin.settings.get": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      return { sections: await publicSettings(ctx.s.db) };
    },
  }),

  "admin.settings.update": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z
      .object({
        section: sectionSchema,
        values: z.record(z.string(), z.unknown()),
        secrets: z.record(z.string(), z.string().max(4096).nullable()).default({}),
      })
      .strict(),
    async run(ctx, { section, values, secrets }) {
      const user = requireUser(ctx);
      let result;
      try {
        result = await updateSection(ctx.s.db, ctx.s.fieldKey, user.id, section, values, secrets);
      } catch (err) {
        if (err instanceof SettingsError) throw new OpError("settings_invalid", { message: err.message });
        throw err;
      }
      const secretsChanged = result.secretsSet.length + result.secretsCleared.length > 0;
      await ctx.s.securityLog.record({
        kind: secretsChanged ? "settings.secret_changed" : "settings.changed",
        severity: secretsChanged ? "warn" : "info",
        userId: user.id,
        ...meta(ctx),
        details: { section, fields: result.changedFields, secretsSet: result.secretsSet, secretsCleared: result.secretsCleared },
      });
      return { ok: true, ...result };
    },
  }),

  /**
   * Vorschau der automatischen Erinnerungen: wer in den nächsten 14 Tagen eine bekäme (auch bei
   * ausgeschalteten Arten, damit man vor dem Einschalten sieht, was passiert) und die letzten 20 Erinnerungen.
   * Nur Namen, keine Adressen.
   */
  "admin.reminders.preview": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const now = new Date();
      const cfg = await readValues(ctx.s.db, "erinnerung");
      const enabled = { nicht_erschienen: cfg.noShowEnabled, kein_termin: cfg.noBookingEnabled };
      const upcoming = await plan(ctx.s, now, activeKinds(cfg, true), 14 * 86_400_000);
      const r = schema.reminders;
      const recent = await ctx.s.db
        .select({ name: schema.contacts.name, kind: r.kind, step: r.step, status: r.status, error: r.error, sentAt: r.sentAt, createdAt: r.createdAt })
        .from(r)
        .innerJoin(schema.deals, eq(schema.deals.id, r.dealId))
        .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
        .orderBy(desc(r.createdAt))
        .limit(20);
      const [state] = await ctx.s.db.select({ lastError: schema.sourceState.lastError, lastRunAt: schema.sourceState.lastRunAt }).from(schema.sourceState).where(eq(schema.sourceState.source, "erinnerung"));
      return {
        active: cfg.enabled,
        inWindow: inSendWindow(now),
        lastError: state?.lastError ?? null,
        upcoming: upcoming.slice(0, 50).map((p) => ({ name: p.name, kind: p.kind, step: p.step, days: p.days, dueAt: p.dueAt.toISOString(), due: p.due, enabled: enabled[p.kind] })),
        recent: recent.map((x) => ({ name: x.name, kind: x.kind, step: x.step, status: x.status, error: x.error, at: (x.sentAt ?? x.createdAt).toISOString() })),
      };
    },
  }),

  /** Testmail einer Erinnerung an die Testadresse aus den Einstellungen, mit Beispiel-Werten. */
  "admin.reminders.test": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ kind: z.enum(["nicht_erschienen", "kein_termin"]) }).strict(),
    async run(ctx, { kind }) {
      const user = requireUser(ctx);
      try {
        const to = await sendTestReminder(ctx.s, kind);
        await ctx.s.securityLog.record({ kind: "reminder.test_sent", severity: "info", userId: user.id, ...meta(ctx), details: { art: kind } });
        return { ok: true, to };
      } catch (err) {
        if (err instanceof MailError) throw new OpError("mail_failed", { message: err.message });
        throw err;
      }
    },
  }),

  "admin.bexio.authStart": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({}).strict(),
    async run(ctx) {
      const user = requireUser(ctx);
      try {
        const { url, binding } = await startBexioAuth(ctx.s.db, ctx.s.fieldKey, ctx.s.config.ORIGIN, user.id, ctx.s.bexioPending);
        // Bindet die Rückleitung an diesen Browser: nur für die Rückleitungsadresse, eine Minute, nicht per Skript lesbar.
        ctx.setCookie?.(`${BINDING_COOKIE}=${binding}; Path=/crm/api/v1/bexio/callback; Max-Age=${PENDING_MS / 1000}; HttpOnly; Secure; SameSite=Lax`);
        await ctx.s.securityLog.record({ kind: "bexio.auth_started", severity: "info", userId: user.id, ...meta(ctx) });
        return { url };
      } catch (err) {
        if (err instanceof OAuthError) throw new OpError("settings_invalid", { message: err.message });
        throw err;
      }
    },
  }),

  "admin.settings.test": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ section: sectionSchema }).strict(),
    async run(ctx, { section }) {
      const user = requireUser(ctx);
      const result = await testConnection(ctx.s.db, ctx.s.fieldKey, section);
      await saveTestResult(ctx.s.db, section, result.ok, result.message);
      await ctx.s.securityLog.record({ kind: "settings.tested", severity: "info", userId: user.id, ...meta(ctx), details: { section, ok: result.ok } });
      return result;
    },
  }),
};
