/**
 * Sicherheitszentrale und Verwaltung, nur für Superadmins.
 * Lesen braucht eine Passkey-Bestätigung innert 30 Minuten, Ändern innert REAUTH_MINUTES.
 */
import { z } from "zod";
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import { fromBase64Url, toBase64Url } from "@crm/crypto";
import { activeSuperadmins, createInvitation, lockAccounts, MAX_SUPERADMINS, openInvitationByToken } from "./auth.ts";
import { MailError, sendInvitationMail } from "../mail/invitation.ts";
import { RateLimiter } from "../security/limits.ts";
import { alertFacts } from "../security/alertFacts.ts";
import { defineOp, OpError, requireUser, type OpContext, type OpDef } from "./types.ts";

const deviceIdSchema = z.string().min(1).max(64);
const roleSchema = z.enum(["superadmin", "admin", "mitarbeit"]);

/** Offene Einladung: weder eingelöst noch widerrufen noch abgelaufen. */
function openInvitation() {
  return and(isNull(schema.invitations.usedAt), gte(schema.invitations.expiresAt, new Date()));
}

/**
 * Belegte Superadmin-Plätze: aktive Superadmins und offene Superadmin-Einladungen (höchstens zwei, Architektur 9.6).
 * Offene Einladungen zählen mit, sonst liessen sich mit mehreren Einladungen mehr als zwei Superadmins anlegen.
 * Nur unter lockAccounts aufrufen.
 */
async function superadminSlots(db: OpContext["s"]["db"]): Promise<number> {
  const [{ value: invites } = { value: 0 }] = await db
    .select({ value: count() })
    .from(schema.invitations)
    .where(and(eq(schema.invitations.role, "superadmin"), openInvitation()));
  return (await activeSuperadmins(db)) + invites;
}

/** Superadmins melden sich nur mit einem fest an das Gerät gebundenen Passkey an. */
async function hasDeviceBoundPasskey(db: OpContext["s"]["db"], userId: string): Promise<boolean> {
  const [{ value } = { value: 0 }] = await db
    .select({ value: count() })
    .from(schema.passkeys)
    .where(and(eq(schema.passkeys.userId, userId), eq(schema.passkeys.deviceType, "singleDevice"), isNull(schema.passkeys.blockedAt)));
  return value > 0;
}

/** Platzhalter-Adresse eines gelöschten Kontos: Die echte Adresse wird frei und passt auf keine Anmeldung mehr. */
export const deletedEmail = (userId: string) => `geloescht-${userId}@konto.invalid`;

/** Beendet alle Sitzungen einer Person sofort, auch die Live-Verbindungen. */
async function endSessionsOf(ctx: OpContext, userId: string, reason: string) {
  const ended = await ctx.s.sessions.endAllFor({ userId }, reason);
  for (const h of ended) await ctx.s.broadcaster.endSession(h);
}

/** Einladungen per Mail: höchstens 3 pro Einladung und 20 pro Stunde insgesamt. */
const MAILS_PER_INVITATION = 3;
const inviteMailsSent = new Map<string, number>();
const inviteMailLimiter = new RateLimiter(20, 3600_000);

function meta(ctx: OpContext) {
  return { ip: ctx.meta.ip, country: ctx.meta.country, userAgent: ctx.meta.userAgent, deviceId: ctx.payload.deviceId };
}

const page = z.object({ limit: z.number().int().min(1).max(500).default(100), beforeId: z.number().int().positive().optional() });

export const adminOps: Record<string, OpDef<any>> = {
  "admin.overview": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const since = new Date(Date.now() - 24 * 3600_000);
      const db = ctx.s.db;
      const one = async (q: Promise<{ value: number }[]>) => (await q)[0]?.value ?? 0;
      return {
        pendingDevices: await one(db.select({ value: count() }).from(schema.devices).where(eq(schema.devices.status, "pending"))),
        openAlerts: await one(db.select({ value: count() }).from(schema.alerts).where(eq(schema.alerts.status, "offen"))),
        loginsOk24h: await one(
          db.select({ value: count() }).from(schema.securityEvents).where(and(eq(schema.securityEvents.kind, "login.ok"), gte(schema.securityEvents.createdAt, since))),
        ),
        loginsFailed24h: await one(
          db.select({ value: count() }).from(schema.securityEvents).where(and(eq(schema.securityEvents.kind, "login.failed"), gte(schema.securityEvents.createdAt, since))),
        ),
        rejectedRequests24h: await one(
          db
            .select({ value: count() })
            .from(schema.securityEvents)
            .where(and(sql`${schema.securityEvents.kind} IN ('envelope.invalid','envelope.replay','signature.invalid','scan.path','rate.limited')`, gte(schema.securityEvents.createdAt, since))),
        ),
        activeSessions: await one(
          db.select({ value: count() }).from(schema.sessions).where(and(isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, new Date()))),
        ),
        liveConnections: ctx.s.broadcaster.size,
      };
    },
  }),

  "admin.devices.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const rows = await ctx.s.db
        .select({ device: schema.devices, userName: schema.users.name, userRole: schema.users.role })
        .from(schema.devices)
        .leftJoin(schema.users, eq(schema.users.id, schema.devices.userId))
        // Geräte gelöschter Konten sind gesperrt und erscheinen nicht mehr
        .where(isNull(schema.users.deletedAt))
        .orderBy(desc(schema.devices.createdAt));
      return rows.map(({ device, userName, userRole }) => ({
        id: device.id,
        user: userName,
        role: userRole,
        name: device.name,
        userAgent: device.userAgent,
        fingerprint: device.fingerprint,
        status: device.status,
        createdAt: device.createdAt.toISOString(),
        approvedAt: device.approvedAt?.toISOString() ?? null,
        lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
        lastIp: device.lastIp,
        lastCountry: device.lastCountry,
      }));
    },
  }),

  "admin.devices.setStatus": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ deviceId: deviceIdSchema, status: z.enum(["approved", "rejected", "blocked"]) }).strict(),
    async run(ctx, { deviceId, status }) {
      const admin = requireUser(ctx);
      if (deviceId === ctx.payload.deviceId && status !== "approved") throw new OpError("cannot_block_own_device");
      const [row] = await ctx.s.db
        .select({ device: schema.devices, ownerDeletedAt: schema.users.deletedAt })
        .from(schema.devices)
        .leftJoin(schema.users, eq(schema.users.id, schema.devices.userId))
        .where(eq(schema.devices.id, deviceId));
      // Gerät eines gelöschten Kontos: bleibt gesperrt
      if (!row || row.ownerDeletedAt) throw new OpError("not_found");
      const device = row.device;
      await ctx.s.db
        .update(schema.devices)
        .set({ status, ...(status === "approved" ? { approvedBy: admin.id, approvedAt: new Date() } : {}) })
        .where(eq(schema.devices.id, deviceId));
      if (status !== "approved") {
        const ended = await ctx.s.sessions.endAllFor({ deviceId }, `geraet_${status}`);
        for (const h of ended) await ctx.s.broadcaster.endSession(h);
      }
      await ctx.s.securityLog.record({
        kind: `device.${status}`,
        severity: status === "approved" ? "info" : "warn",
        userId: admin.id,
        ...meta(ctx),
        details: { targetDevice: deviceId, targetUser: device.userId, fingerprint: device.fingerprint },
      });
      await ctx.s.broadcaster.publish({ type: "device.changed" }, (c) => c.role === "superadmin");
      return { ok: true };
    },
  }),

  /** Konten mit Geräten, Passkeys, letzter Anmeldung und laufenden Sitzungen; dazu die offenen Einladungen. */
  "admin.users.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const db = ctx.s.db;
      const now = new Date();
      const users = await db.select().from(schema.users).where(isNull(schema.users.deletedAt)).orderBy(schema.users.name);
      const deviceRows = await db
        .select({ userId: schema.devices.userId, status: schema.devices.status, value: count() })
        .from(schema.devices)
        .where(inArray(schema.devices.status, ["approved", "pending"]))
        .groupBy(schema.devices.userId, schema.devices.status);
      const passkeyRows = await db
        .select({ userId: schema.passkeys.userId, value: count() })
        .from(schema.passkeys)
        .where(isNull(schema.passkeys.blockedAt))
        .groupBy(schema.passkeys.userId);
      const sessionRows = await db
        .select({ userId: schema.sessions.userId, value: count() })
        .from(schema.sessions)
        .where(and(isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, now)))
        .groupBy(schema.sessions.userId);
      const loginRows = await db
        .selectDistinctOn([schema.securityEvents.userId], { userId: schema.securityEvents.userId, createdAt: schema.securityEvents.createdAt, country: schema.securityEvents.country })
        .from(schema.securityEvents)
        .where(and(eq(schema.securityEvents.kind, "login.ok"), isNotNull(schema.securityEvents.userId)))
        .orderBy(schema.securityEvents.userId, desc(schema.securityEvents.id));
      const invitations = await db.select().from(schema.invitations).where(openInvitation()).orderBy(desc(schema.invitations.createdAt));

      const devices = new Map<string, { approved: number; pending: number }>();
      for (const r of deviceRows) {
        if (!r.userId) continue;
        const d = devices.get(r.userId) ?? { approved: 0, pending: 0 };
        if (r.status === "approved" || r.status === "pending") d[r.status] = r.value;
        devices.set(r.userId, d);
      }
      const passkeys = new Map(passkeyRows.map((r) => [r.userId, r.value]));
      const sessions = new Map(sessionRows.map((r) => [r.userId, r.value]));
      const logins = new Map(loginRows.map((r) => [r.userId, r]));
      return {
        users: users.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          active: u.active,
          createdAt: u.createdAt.toISOString(),
          devices: devices.get(u.id) ?? { approved: 0, pending: 0 },
          passkeys: passkeys.get(u.id) ?? 0,
          lastLoginAt: logins.get(u.id)?.createdAt.toISOString() ?? null,
          lastLoginCountry: logins.get(u.id)?.country ?? null,
          activeSessions: sessions.get(u.id) ?? 0,
        })),
        openInvitations: invitations.map((i) => ({
          id: i.id,
          name: i.name,
          email: i.email,
          role: i.role,
          expiresAt: i.expiresAt.toISOString(),
          createdAt: i.createdAt.toISOString(),
        })),
      };
    },
  }),

  /** Ein Konto im Detail: Geräte, Passkeys, laufende Sitzungen und die letzten 20 Sicherheitsereignisse. */
  "admin.users.detail": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({ userId: z.string().uuid() }).strict(),
    async run(ctx, { userId }) {
      const db = ctx.s.db;
      const [user] = await db.select().from(schema.users).where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)));
      if (!user) throw new OpError("not_found");
      const devices = await db.select().from(schema.devices).where(eq(schema.devices.userId, userId)).orderBy(desc(schema.devices.createdAt));
      const passkeys = await db
        .select({
          id: schema.passkeys.id,
          createdAt: schema.passkeys.createdAt,
          lastUsedAt: schema.passkeys.lastUsedAt,
          deviceType: schema.passkeys.deviceType,
          blockedAt: schema.passkeys.blockedAt,
        })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, userId))
        .orderBy(desc(schema.passkeys.createdAt));
      const sessions = await db
        .select({ session: schema.sessions, deviceName: schema.devices.name })
        .from(schema.sessions)
        .leftJoin(schema.devices, eq(schema.devices.id, schema.sessions.deviceId))
        .where(and(eq(schema.sessions.userId, userId), isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, new Date())))
        .orderBy(desc(schema.sessions.lastActiveAt));
      // Was die Person selbst ausgelöst hat und was andere an ihrem Konto geändert haben (details.targetUser).
      const events = await db
        .select({ e: schema.securityEvents, actor: schema.users.name })
        .from(schema.securityEvents)
        .leftJoin(schema.users, eq(schema.users.id, schema.securityEvents.userId))
        .where(or(eq(schema.securityEvents.userId, userId), sql`${schema.securityEvents.details}->>'targetUser' = ${userId}`))
        .orderBy(desc(schema.securityEvents.id))
        .limit(20);
      return {
        user: { id: user.id, name: user.name, email: user.email, role: user.role, active: user.active, createdAt: user.createdAt.toISOString() },
        devices: devices.map((d) => ({
          id: d.id,
          name: d.name,
          status: d.status,
          fingerprint: d.fingerprint,
          createdAt: d.createdAt.toISOString(),
          lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
          lastIp: d.lastIp,
          lastCountry: d.lastCountry,
        })),
        passkeys: passkeys.map((p) => ({
          id: p.id,
          createdAt: p.createdAt.toISOString(),
          lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
          deviceType: p.deviceType,
          blocked: p.blockedAt !== null,
        })),
        sessions: sessions.map(({ session, deviceName }) => ({
          device: deviceName,
          createdAt: session.createdAt.toISOString(),
          lastSeenAt: session.lastActiveAt.toISOString(),
          ip: session.ip,
        })),
        events: events.map(({ e, actor }) => ({
          id: e.id,
          kind: e.kind,
          severity: e.severity,
          actor: e.userId === userId ? null : actor,
          ip: e.ip,
          country: e.country,
          details: e.details,
          createdAt: e.createdAt.toISOString(),
        })),
      };
    },
  }),

  "admin.users.invite": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(200), role: roleSchema }).strict(),
    async run(ctx, body) {
      const admin = requireUser(ctx);
      const email = body.email.toLowerCase();
      const token = await ctx.s.db.transaction(async (tx) => {
        await lockAccounts(tx);
        const [existing] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
        if (existing) throw new OpError("user_exists");
        // Pro Adresse nur ein gültiger Link: eine offene Einladung zuerst widerrufen.
        const [open] = await tx
          .select({ id: schema.invitations.id })
          .from(schema.invitations)
          .where(and(eq(schema.invitations.email, email), openInvitation()));
        if (open) throw new OpError("invitation_exists");
        if (body.role === "superadmin" && (await superadminSlots(tx)) >= MAX_SUPERADMINS) throw new OpError("max_two_superadmins");
        return createInvitation(tx, { ...body, email, createdBy: admin.id });
      });
      await ctx.s.securityLog.record({ kind: "invite.created", severity: "info", userId: admin.id, ...meta(ctx), details: { role: body.role } });
      return { link: `${ctx.s.config.ORIGIN}/crm/#/einladung/${token}`, expiresInHours: 24 };
    },
  }),

  /**
   * Einladungslink per Mail über den eingerichteten Mailversand (SMTP). Empfänger ist immer die Adresse der
   * Einladung, der Text ist fest. Der Link selbst wird nicht gespeichert (nur seine Prüfsumme); deshalb schickt
   * die App ihn direkt nach dem Erstellen mit.
   */
  "admin.invitations.sendEmail": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
    async run(ctx, { token }) {
      const admin = requireUser(ctx);
      const inv = await openInvitationByToken(ctx.s.db, token);
      if (!inv || inv.bootstrap) throw new OpError("not_found");
      const sent = inviteMailsSent.get(inv.id) ?? 0;
      if (sent >= MAILS_PER_INVITATION || !inviteMailLimiter.allow("einladungen")) throw new OpError("rate_limited");
      if (inviteMailsSent.size > 1000) inviteMailsSent.clear();
      inviteMailsSent.set(inv.id, sent + 1);
      try {
        await sendInvitationMail(ctx.s.db, ctx.s.fieldKey, {
          to: inv.email,
          name: inv.name,
          invitedBy: admin.name,
          link: `${ctx.s.config.ORIGIN}/crm/#/einladung/${token}`,
          expiresAt: inv.expiresAt,
        });
      } catch (err) {
        if (err instanceof MailError) throw new OpError("mail_failed", { message: err.message });
        throw err;
      }
      await ctx.s.securityLog.record({ kind: "invite.emailed", severity: "info", userId: admin.id, ...meta(ctx), details: { invitationId: inv.id } });
      return { ok: true, to: inv.email };
    },
  }),

  /** Offene Einladung unbrauchbar machen: gilt danach als verbraucht (ohne Person) und abgelaufen. */
  "admin.invitations.revoke": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ id: z.string().uuid() }).strict(),
    async run(ctx, { id }) {
      const admin = requireUser(ctx);
      const revoked = await ctx.s.db.transaction(async (tx) => {
        await lockAccounts(tx);
        const now = new Date();
        const [row] = await tx
          .update(schema.invitations)
          .set({ usedAt: now, expiresAt: now })
          .where(and(eq(schema.invitations.id, id), openInvitation()))
          .returning({ role: schema.invitations.role });
        return row;
      });
      if (!revoked) throw new OpError("not_found");
      await ctx.s.securityLog.record({ kind: "invite.revoked", severity: "info", userId: admin.id, ...meta(ctx), details: { invitationId: id, role: revoked.role } });
      return { ok: true };
    },
  }),

  "admin.users.setRole": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ userId: z.string().uuid(), role: roleSchema }).strict(),
    async run(ctx, { userId, role }) {
      const admin = requireUser(ctx);
      if (userId === admin.id) throw new OpError("cannot_change_own_role");
      const from = await ctx.s.db.transaction(async (tx) => {
        await lockAccounts(tx);
        const [target] = await tx.select().from(schema.users).where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)));
        if (!target) throw new OpError("not_found");
        if (target.role === role) return null;
        if (target.role === "superadmin" && target.active && (await activeSuperadmins(tx)) <= 1) throw new OpError("last_superadmin");
        if (role === "superadmin") {
          if ((await superadminSlots(tx)) >= MAX_SUPERADMINS) throw new OpError("max_two_superadmins");
          // Sonst könnte sich die Person danach nicht mehr anmelden (synchronisierte Passkeys gelten für Superadmins nicht).
          if (!(await hasDeviceBoundPasskey(tx, userId))) throw new OpError("superadmin_needs_device_bound_passkey");
        }
        await tx.update(schema.users).set({ role }).where(eq(schema.users.id, userId));
        return target.role;
      });
      if (!from) return { ok: true, changed: false };
      // Neue Rolle gilt sofort: Die Person meldet sich neu an, Live-Verbindungen mit der alten Rolle enden.
      await endSessionsOf(ctx, userId, "rolle_geaendert");
      await ctx.s.securityLog.record({
        kind: "user.role_changed",
        severity: "warn",
        userId: admin.id,
        ...meta(ctx),
        details: { targetUser: userId, from, to: role },
      });
      return { ok: true, changed: true };
    },
  }),

  "admin.users.setActive": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ userId: z.string().uuid(), active: z.boolean() }).strict(),
    async run(ctx, { userId, active }) {
      const admin = requireUser(ctx);
      if (userId === admin.id && !active) throw new OpError("cannot_deactivate_self");
      await ctx.s.db.transaction(async (tx) => {
        await lockAccounts(tx);
        const [target] = await tx.select().from(schema.users).where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)));
        if (!target) throw new OpError("not_found");
        if (target.role === "superadmin" && target.active !== active) {
          if (active && (await superadminSlots(tx)) >= MAX_SUPERADMINS) throw new OpError("max_two_superadmins");
          if (!active && (await activeSuperadmins(tx)) <= 1) throw new OpError("last_superadmin");
        }
        await tx.update(schema.users).set({ active }).where(eq(schema.users.id, userId));
      });
      if (!active) await endSessionsOf(ctx, userId, "person_deaktiviert");
      await ctx.s.securityLog.record({ kind: active ? "user.activated" : "user.deactivated", severity: "warn", userId: admin.id, ...meta(ctx), details: { targetUser: userId } });
      return { ok: true };
    },
  }),

  /**
   * Konto löschen. Nicht umkehrbar. Die Zeile bleibt, weil Verlauf, Notizen und Sicherheitsprotokoll
   * auf sie verweisen (wer wann was getan hat, mit Namen). Gelöscht werden die Passkeys, die Geräte werden gesperrt,
   * alle Sitzungen enden, und die E-Mail-Adresse wird frei: Die Person lässt sich danach neu einladen. Ein Browser mit
   * den Geräteschlüsseln des gelöschten Kontos legt beim nächsten Aufruf neue an (app.ts, device_retired).
   */
  "admin.users.delete": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ userId: z.string().uuid() }).strict(),
    async run(ctx, { userId }) {
      const admin = requireUser(ctx);
      if (userId === admin.id) throw new OpError("cannot_delete_self");
      const target = await ctx.s.db.transaction(async (tx) => {
        await lockAccounts(tx);
        const [t] = await tx.select().from(schema.users).where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)));
        if (!t) throw new OpError("not_found");
        if (t.role === "superadmin" && t.active && (await activeSuperadmins(tx)) <= 1) throw new OpError("last_superadmin");
        await tx.update(schema.users).set({ active: false, deletedAt: new Date(), email: deletedEmail(t.id) }).where(eq(schema.users.id, userId));
        await tx.delete(schema.passkeys).where(eq(schema.passkeys.userId, userId));
        await tx.update(schema.devices).set({ status: "blocked" }).where(eq(schema.devices.userId, userId));
        // Offene Einladungen, die das gelöschte Konto erstellt hat, gelten nicht mehr
        const now = new Date();
        await tx
          .update(schema.invitations)
          .set({ usedAt: now, expiresAt: now })
          .where(and(eq(schema.invitations.createdBy, userId), openInvitation()));
        return t;
      });
      await ctx.s.securityLog.record({
        kind: "user.deleted",
        severity: "warn",
        userId: admin.id,
        ...meta(ctx),
        details: { targetUser: userId, targetName: target.name, role: target.role },
      });
      await endSessionsOf(ctx, userId, "konto_geloescht");
      await ctx.s.broadcaster.publish({ type: "device.changed" }, (c) => c.role === "superadmin");
      return { ok: true };
    },
  }),

  "admin.sessions.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const rows = await ctx.s.db
        .select({ session: schema.sessions, userName: schema.users.name, deviceName: schema.devices.name })
        .from(schema.sessions)
        .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
        .innerJoin(schema.devices, eq(schema.devices.id, schema.sessions.deviceId))
        .where(and(isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, new Date())))
        .orderBy(desc(schema.sessions.lastActiveAt));
      return rows.map(({ session, userName, deviceName }) => ({
        ref: toBase64Url(session.idHash),
        user: userName,
        device: deviceName,
        deviceId: session.deviceId,
        createdAt: session.createdAt.toISOString(),
        lastActiveAt: session.lastActiveAt.toISOString(),
        ip: session.ip,
        current: ctx.session ? toBase64Url(ctx.session.idHash) === toBase64Url(session.idHash) : false,
      }));
    },
  }),

  "admin.sessions.end": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ ref: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
    async run(ctx, { ref }) {
      const admin = requireUser(ctx);
      const idHash = fromBase64Url(ref);
      await ctx.s.sessions.end(idHash, "vom_superadmin_beendet");
      await ctx.s.broadcaster.endSession(idHash);
      await ctx.s.securityLog.record({ kind: "session.ended_by_admin", severity: "warn", userId: admin.id, ...meta(ctx) });
      return { ok: true };
    },
  }),

  "admin.security.events": defineOp({
    access: "superadmin",
    reauth: "read",
    body: page.extend({ kind: z.string().max(60).optional(), severity: z.enum(["info", "warn", "high"]).optional() }).strict(),
    async run(ctx, { limit, beforeId, kind, severity }) {
      const conds = [
        beforeId ? lt(schema.securityEvents.id, beforeId) : undefined,
        kind ? eq(schema.securityEvents.kind, kind) : undefined,
        severity ? eq(schema.securityEvents.severity, severity) : undefined,
      ].filter(Boolean);
      const rows = await ctx.s.db
        .select({ e: schema.securityEvents, userName: schema.users.name })
        .from(schema.securityEvents)
        .leftJoin(schema.users, eq(schema.users.id, schema.securityEvents.userId))
        .where(conds.length ? and(...(conds as never[])) : undefined)
        .orderBy(desc(schema.securityEvents.id))
        .limit(limit);
      return rows.map(({ e, userName }) => ({
        id: e.id,
        kind: e.kind,
        severity: e.severity,
        user: userName,
        deviceId: e.deviceId,
        ip: e.ip,
        country: e.country,
        userAgent: e.userAgent,
        details: e.details,
        createdAt: e.createdAt.toISOString(),
      }));
    },
  }),

  "admin.access.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: page.extend({ userId: z.string().uuid().optional() }).strict(),
    async run(ctx, { limit, beforeId, userId }) {
      const conds = [beforeId ? lt(schema.accessLog.id, beforeId) : undefined, userId ? eq(schema.accessLog.userId, userId) : undefined].filter(Boolean);
      const rows = await ctx.s.db
        .select({ a: schema.accessLog, userName: schema.users.name, contactName: schema.contacts.name })
        .from(schema.accessLog)
        .innerJoin(schema.users, eq(schema.users.id, schema.accessLog.userId))
        .leftJoin(schema.deals, eq(schema.deals.id, schema.accessLog.dealId))
        .leftJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
        .where(conds.length ? and(...(conds as never[])) : undefined)
        .orderBy(desc(schema.accessLog.id))
        .limit(limit);
      return rows.map(({ a, userName, contactName }) => ({
        id: a.id,
        user: userName,
        kind: a.kind,
        deal: contactName,
        dealId: a.dealId,
        deviceId: a.deviceId,
        createdAt: a.createdAt.toISOString(),
      }));
    },
  }),

  "admin.alerts.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({ status: z.enum(["offen", "gesehen", "erledigt"]).optional() }).strict(),
    async run(ctx, { status }) {
      const rows = await ctx.s.db
        .select({ alert: schema.alerts, event: schema.securityEvents })
        .from(schema.alerts)
        .leftJoin(schema.securityEvents, eq(schema.securityEvents.id, schema.alerts.securityEventId))
        .where(status ? eq(schema.alerts.status, status) : undefined)
        .orderBy(desc(schema.alerts.id))
        .limit(200);
      const users = await ctx.s.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users);
      const names = new Map(users.map((u) => [u.id, u.name]));
      return rows.map(({ alert: a, event: e }) => {
        // Einzelheiten: warum gemeldet, wer, wann, von wo, was (nur unbedenkliche Angaben, security/alertFacts.ts)
        const info = e ? alertFacts({ kind: e.kind, ip: e.ip, country: e.country, userId: e.userId, details: (e.details as Record<string, unknown>) ?? {}, createdAt: e.createdAt }, names) : { why: "", facts: [] };
        return {
          id: a.id,
          severity: a.severity,
          title: a.title,
          status: a.status,
          securityEventId: a.securityEventId,
          kind: e?.kind ?? null,
          why: info.why,
          facts: info.facts,
          note: a.note,
          createdAt: a.createdAt.toISOString(),
          handledAt: a.handledAt?.toISOString() ?? null,
        };
      });
    },
  }),

  "admin.alerts.update": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({ id: z.number().int().positive(), status: z.enum(["gesehen", "erledigt"]), note: z.string().max(1000).optional() }).strict(),
    async run(ctx, { id, status, note }) {
      const admin = requireUser(ctx);
      await ctx.s.db
        .update(schema.alerts)
        .set({ status, handledBy: admin.id, handledAt: new Date(), ...(note !== undefined ? { note } : {}) })
        .where(eq(schema.alerts.id, id));
      return { ok: true };
    },
  }),

  /** Alle noch nicht erledigten Warnungen auf einmal als erledigt markieren. */
  "admin.alerts.resolveAll": defineOp({
    access: "superadmin",
    reauth: "write",
    body: z.object({}).strict(),
    async run(ctx) {
      const admin = requireUser(ctx);
      const rows = await ctx.s.db
        .update(schema.alerts)
        .set({ status: "erledigt", handledBy: admin.id, handledAt: new Date() })
        .where(ne(schema.alerts.status, "erledigt"))
        .returning({ id: schema.alerts.id });
      return { ok: true, count: rows.length };
    },
  }),

  "admin.chain.verify": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({}).strict(),
    async run(ctx) {
      const result = await ctx.s.securityLog.verifyChain();
      if (!result.ok) {
        await ctx.s.securityLog.record({ kind: "chain.broken", severity: "high", userId: ctx.user?.id ?? null, ...meta(ctx), details: { brokenAtId: result.brokenAtId } });
      }
      return result;
    },
  }),
};
