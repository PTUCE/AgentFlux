/**
 * Einladung, Passkey-Anmeldung, Geräte-Freigabe, Sitzungen.
 */
import { z } from "zod";
import { limitKey } from "../security/limits.ts";
import { and, count, eq, isNull, ne, inArray, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import { deviceFingerprint, fromBase64Url, randomBytes, toBase64Url } from "@crm/crypto";
import { defineOp, OpError, requireSession, requireUser, type OpContext, type OpDef, type UserRow } from "./types.ts";

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

async function hashToken(token: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64Url(token)));
}

async function findOpenInvitation(ctx: OpContext, token: string) {
  const [inv] = await ctx.s.db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.tokenHash, await hashToken(token)), isNull(schema.invitations.usedAt)));
  if (!inv || inv.expiresAt.getTime() < Date.now()) return null;
  return inv;
}

/** Offene Einladung zu einem Link (für den Versand per Mail); null, wenn verbraucht, widerrufen oder abgelaufen. */
export async function openInvitationByToken(db: OpContext["s"]["db"], token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [inv] = await db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.tokenHash, await hashToken(token)), isNull(schema.invitations.usedAt)));
  if (!inv || inv.expiresAt.getTime() < Date.now()) return null;
  return inv;
}

function meta(ctx: OpContext) {
  return { ip: ctx.meta.ip, country: ctx.meta.country, userAgent: ctx.meta.userAgent, deviceId: ctx.payload.deviceId };
}

/** Höchstens zwei Superadmins. */
export const MAX_SUPERADMINS = 2;

/**
 * Kontoänderungen strikt nacheinander (nur innerhalb einer Transaktion): Einladen, Rolle ändern, Aktivieren,
 * Einladung widerrufen und einlösen. So können zwei gleichzeitige Anfragen nicht beide unter der Grenze
 * von zwei Superadmins durchrutschen, und eine widerrufene Einladung lässt sich nicht mehr einlösen.
 */
export async function lockAccounts(tx: OpContext["s"]["db"]) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(424243)`);
}

/** Anzahl aktiver Superadmins. */
export async function activeSuperadmins(db: OpContext["s"]["db"]): Promise<number> {
  const [{ value } = { value: 0 }] = await db
    .select({ value: count() })
    .from(schema.users)
    .where(and(eq(schema.users.role, "superadmin"), eq(schema.users.active, true)));
  return value;
}

/** Neue Einladung (für den Superadmin und die Einrichtung). Gibt den Token einmal zurück. */
export async function createInvitation(
  db: OpContext["s"]["db"],
  input: { name: string; email: string; role: UserRow["role"]; createdBy: string | null; bootstrap?: boolean },
) {
  const token = toBase64Url(randomBytes(32));
  await db.insert(schema.invitations).values({
    tokenHash: await hashToken(token),
    name: input.name,
    email: input.email.trim().toLowerCase(),
    role: input.role,
    bootstrap: input.bootstrap ?? false,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    createdBy: input.createdBy,
  });
  return token;
}

/**
 * Gibt ein wartendes Gerät auf dem Server frei (CLI device:approve, Zugang nur per SSH).
 * Gedacht für das erste Gerät des ersten Superadmins und als Notweg, wenn kein Superadmin
 * mehr ein freigegebenes Gerät hat. Der Gerätecode wird vom Bildschirm des Geräts abgelesen.
 */
export async function approveDeviceOnServer(db: OpContext["s"]["db"], securityLog: OpContext["s"]["securityLog"], code: string) {
  const fingerprint = code.trim().toUpperCase();
  if (!/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(fingerprint)) {
    throw new Error("Der Gerätecode hat die Form XXXX-XXXX-XXXX-XXXX");
  }
  const rows = await db
    .select({ id: schema.devices.id, status: schema.devices.status, deviceName: schema.devices.name, userId: schema.users.id, userName: schema.users.name, email: schema.users.email })
    .from(schema.devices)
    .innerJoin(schema.users, eq(schema.devices.userId, schema.users.id))
    .where(eq(schema.devices.fingerprint, fingerprint));
  if (rows.length !== 1) throw new Error(rows.length === 0 ? "Kein Gerät mit diesem Gerätecode" : "Gerätecode nicht eindeutig; nichts freigegeben");
  const device = rows[0]!;
  if (device.status !== "pending") throw new Error(`Das Gerät wartet nicht auf Freigabe (Status: ${device.status})`);
  await db.update(schema.devices).set({ status: "approved", approvedAt: new Date() }).where(eq(schema.devices.id, device.id));
  await securityLog.record({
    kind: "device.approved",
    severity: "warn",
    details: { targetDevice: device.id, targetUser: device.userId, fingerprint, via: "server" },
  });
  return device;
}

/** Wartende Geräte für die Freigabe auf dem Server (CLI devices:pending). */
export async function pendingDevices(db: OpContext["s"]["db"]) {
  return db
    .select({ fingerprint: schema.devices.fingerprint, deviceName: schema.devices.name, userName: schema.users.name, email: schema.users.email, role: schema.users.role, createdAt: schema.devices.createdAt, lastCountry: schema.devices.lastCountry })
    .from(schema.devices)
    .innerJoin(schema.users, eq(schema.devices.userId, schema.users.id))
    .where(eq(schema.devices.status, "pending"));
}

/** Erfundene, für dieselbe Adresse stets gleiche Passkey-Kennung (32 Bytes wie echte Kennungen). */
async function decoyCredentialId(key: CryptoKey, email: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(email)));
  return toBase64Url(mac);
}

async function createDevice(ctx: OpContext, userId: string, status: "pending" | "approved", name: string) {
  const fingerprint = await deviceFingerprint(ctx.devicePublicKey);
  await ctx.s.db.insert(schema.devices).values({
    id: ctx.payload.deviceId,
    userId,
    name: name.slice(0, 80),
    userAgent: ctx.meta.userAgent.slice(0, 300),
    publicKey: ctx.devicePublicKey,
    fingerprint,
    status,
    approvedAt: status === "approved" ? new Date() : null,
    lastSeenAt: new Date(),
    lastIp: ctx.meta.ip,
    lastCountry: ctx.meta.country,
  });
  return fingerprint;
}

/** Gründe, die nicht gegen das Konto zählen: sonst könnte jede Person, die eine Adresse kennt, das Konto sperren. */
/**
 * Gerätename kommt vom Browser: nur eine Zeile, ohne Steuer- und Formatzeichen, damit er die Freigabe-Abfrage
 * (Code-Vergleich) oder die Ausgabe von devices:pending nicht vortäuschen kann.
 */
const deviceNameSchema = z
  .string()
  .max(80)
  .default("")
  .transform((v) => v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60));

const NOT_COUNTED_FOR_ACCOUNT = new Set(["konto_gesperrt", "passkey_anderes_konto"]);

/** Anfrage von einem freigegebenen Gerät genau dieser Person (Passkey allein lässt sich nicht erraten). */
function ownApprovedDevice(ctx: OpContext, userId: string) {
  return ctx.device?.status === "approved" && ctx.device.userId === userId;
}

async function loginFailed(ctx: OpContext, reason: string, userId?: string): Promise<never> {
  const ipKey = limitKey(ctx.meta.ip);
  const blockMs = ctx.s.loginByIp.fail(ipKey);
  await ctx.s.securityLog.record({
    kind: "login.failed",
    severity: "warn",
    userId: userId ?? null,
    ...meta(ctx),
    details: { reason, ...(blockMs ? { blockedSeconds: Math.round(blockMs / 1000) } : {}) },
  });
  if (userId && !NOT_COUNTED_FOR_ACCOUNT.has(reason) && !ownApprovedDevice(ctx, userId)) {
    const accountBlock = ctx.s.loginByAccount.fail(userId);
    if (accountBlock) {
      await ctx.s.securityLog.record({
        kind: "account.locked",
        severity: "high",
        userId,
        ...meta(ctx),
        details: { minutes: Math.round(accountBlock / 60000) },
      });
    }
  }
  // Absichtlich gleiche Meldung für alle Gründe.
  throw new OpError("login_failed");
}

function checkIpBlocked(ctx: OpContext) {
  const wait = ctx.s.loginByIp.blockedFor(limitKey(ctx.meta.ip));
  if (wait > 0) throw new OpError("rate_limited", { retryAfterSeconds: Math.ceil(wait / 1000) });
}

export const authOps: Record<string, OpDef<any>> = {
  "invite.check": defineOp({
    access: "device",
    body: z.object({ token: tokenSchema }),
    async run(ctx, { token }) {
      checkIpBlocked(ctx);
      const inv = await findOpenInvitation(ctx, token);
      if (!inv) {
        ctx.s.loginByIp.fail(limitKey(ctx.meta.ip));
        throw new OpError("invitation_invalid");
      }
      return { name: inv.name, role: inv.role };
    },
  }),

  "invite.registerOptions": defineOp({
    access: "device",
    body: z.object({ token: tokenSchema }),
    async run(ctx, { token }) {
      checkIpBlocked(ctx);
      const inv = await findOpenInvitation(ctx, token);
      if (!inv) throw new OpError("invitation_invalid");
      const { options, challenge } = await ctx.s.passkeys.registrationOptions({
        userName: inv.email,
        displayName: inv.name,
        excludeCredentialIds: [],
        // Passkey auf dem Gerät selbst (Touch ID, Windows Hello, Telefon) für alle Rollen
        preferPlatform: true,
      });
      ctx.s.challenges.put(ctx.payload.deviceId, "register", challenge, { invitationId: inv.id });
      return { options };
    },
  }),

  "invite.complete": defineOp({
    access: "device",
    body: z.object({ token: tokenSchema, response: z.unknown(), deviceName: deviceNameSchema }),
    async run(ctx, { token, response, deviceName }) {
      checkIpBlocked(ctx);
      const inv = await findOpenInvitation(ctx, token);
      const pending = ctx.s.challenges.take(ctx.payload.deviceId, "register");
      if (!inv || !pending || (pending.data as { invitationId?: string })?.invitationId !== inv.id) {
        throw new OpError("invitation_invalid");
      }
      if (ctx.device) throw new OpError("device_already_registered");
      const passkey = await ctx.s.passkeys.verifyRegistration({ response, challenge: pending.challenge });
      if (!passkey) throw new OpError("passkey_invalid");
      // Superadmin nur mit einem fest an das Gerät gebundenen Passkey.
      if (inv.role === "superadmin" && passkey.deviceType !== "singleDevice") {
        throw new OpError("passkey_must_be_device_bound");
      }
      const result = await ctx.s.db.transaction(async (tx) => {
        // Unter der Sperre erneut prüfen: Einladung noch offen (nicht inzwischen widerrufen oder eingelöst)
        // und höchstens zwei aktive Superadmins. Gilt auch für Einladungen vom Server (invite:bootstrap).
        await lockAccounts(tx);
        const [fresh] = await tx
          .select({ usedAt: schema.invitations.usedAt, expiresAt: schema.invitations.expiresAt })
          .from(schema.invitations)
          .where(eq(schema.invitations.id, inv.id));
        if (!fresh || fresh.usedAt || fresh.expiresAt.getTime() < Date.now()) throw new OpError("invitation_invalid");
        if (inv.role === "superadmin" && (await activeSuperadmins(tx)) >= MAX_SUPERADMINS) throw new OpError("max_two_superadmins");
        const [existing] = await tx.select().from(schema.users).where(eq(schema.users.email, inv.email));
        if (existing) throw new OpError("user_exists");
        const [user] = await tx.insert(schema.users).values({ name: inv.name, email: inv.email, role: inv.role }).returning();
        await tx.insert(schema.passkeys).values({
          userId: user!.id,
          credentialId: passkey.credentialId,
          publicKey: passkey.publicKey,
          counter: passkey.counter,
          transports: passkey.transports,
          deviceType: passkey.deviceType,
          backedUp: passkey.backedUp,
        });
        await tx
          .update(schema.invitations)
          .set({ usedAt: new Date(), usedBy: user!.id })
          .where(eq(schema.invitations.id, inv.id));
        return user!;
      });
      // Auch das erste Gerät des ersten Superadmins wartet auf Freigabe. Freigegeben wird es auf dem
      // Server per SSH (device:approve). Ein abgefangener Einladungslink allein reicht so nicht.
      // "auto" gibt es nur für lokale Tests; im Betrieb lehnt loadConfig es ab.
      const status = inv.bootstrap && ctx.s.config.BOOTSTRAP_APPROVAL === "auto" ? "approved" : "pending";
      const fingerprint = await createDevice(ctx, result.id, status, deviceName);
      await ctx.s.securityLog.record({ kind: "invite.used", severity: "info", userId: result.id, ...meta(ctx), details: { role: inv.role } });
      await ctx.s.securityLog.record({
        kind: inv.bootstrap ? "device.bootstrap" : "device.pending",
        severity: inv.bootstrap ? "warn" : "warn",
        userId: result.id,
        ...meta(ctx),
        details: { fingerprint },
      });
      if (!inv.bootstrap) await ctx.s.broadcaster.publish({ type: "device.changed" }, (c) => c.role === "superadmin");
      return { status, fingerprint, approval: inv.bootstrap ? "server" : "superadmin" };
    },
  }),

  // Anmeldung in zwei Schritten: erst die E-Mail-Adresse, dann der Passkey genau dieses Kontos.
  // Für unbekannte oder inaktive Adressen antwortet der Server gleich, mit einer erfundenen,
  // stets gleichen Passkey-Kennung. So lässt sich nicht herausfinden, welche Adressen ein Konto haben.
  "auth.loginOptions": defineOp({
    access: "device",
    body: z.object({ email: z.string().trim().toLowerCase().email().max(200) }).strict(),
    async run(ctx, { email }) {
      checkIpBlocked(ctx);
      const [user] = await ctx.s.db.select().from(schema.users).where(eq(schema.users.email, email));
      let ids: string[] = [];
      if (user?.active) {
        ids = (
          await ctx.s.db
            .select({ id: schema.passkeys.credentialId })
            .from(schema.passkeys)
            .where(and(eq(schema.passkeys.userId, user.id), isNull(schema.passkeys.blockedAt)))
        ).map((k) => k.id);
      }
      const known = ids.length > 0;
      if (!known) ids = [await decoyCredentialId(await ctx.s.decoyKey, email)];
      const { options, challenge } = await ctx.s.passkeys.authenticationOptions({ allowCredentialIds: ids });
      ctx.s.challenges.put(ctx.payload.deviceId, "login", challenge, { userId: known ? user!.id : null });
      return { options };
    },
  }),

  "auth.login": defineOp({
    access: "device",
    body: z.object({ response: z.unknown(), deviceName: deviceNameSchema }),
    async run(ctx, { response, deviceName }) {
      checkIpBlocked(ctx);
      const challenge = ctx.s.challenges.take(ctx.payload.deviceId, "login");
      if (!challenge) return loginFailed(ctx, "keine_herausforderung");
      const expectedUser = (challenge.data as { userId?: string | null } | null)?.userId ?? null;
      if (!expectedUser) return loginFailed(ctx, "adresse_ohne_konto");
      const credentialId = ctx.s.passkeys.credentialIdOf(response);
      if (!credentialId) return loginFailed(ctx, "antwort_ungueltig");
      const [pk] = await ctx.s.db.select().from(schema.passkeys).where(eq(schema.passkeys.credentialId, credentialId));
      if (!pk || pk.blockedAt) return loginFailed(ctx, "passkey_unbekannt");
      if (pk.userId !== expectedUser) return loginFailed(ctx, "passkey_anderes_konto", expectedUser);
      const [user] = await ctx.s.db.select().from(schema.users).where(eq(schema.users.id, pk.userId));
      if (!user || !user.active) return loginFailed(ctx, "person_inaktiv", pk.userId);
      // Die Kontosperre gilt nicht für freigegebene Geräte dieser Person: sonst sperrt ein Angreifer sie aus.
      if (ctx.s.loginByAccount.blockedFor(user.id) > 0 && !ownApprovedDevice(ctx, user.id)) return loginFailed(ctx, "konto_gesperrt", user.id);

      const verified = await ctx.s.passkeys.verifyAuthentication({
        response,
        challenge: challenge.challenge,
        passkey: { credentialId: pk.credentialId, publicKey: pk.publicKey, counter: pk.counter, transports: pk.transports },
      });
      if (!verified) return loginFailed(ctx, "passkey_ungueltig", user.id);
      if (pk.counter > 0 && verified.newCounter > 0 && verified.newCounter <= pk.counter) {
        await ctx.s.securityLog.record({ kind: "passkey.counter_regression", severity: "high", userId: user.id, ...meta(ctx) });
        return loginFailed(ctx, "zaehler_rueckschritt", user.id);
      }
      if (user.role === "superadmin" && pk.deviceType !== "singleDevice") return loginFailed(ctx, "superadmin_passkey_synchronisiert", user.id);
      await ctx.s.db
        .update(schema.passkeys)
        .set({ counter: verified.newCounter, lastUsedAt: new Date() })
        .where(eq(schema.passkeys.id, pk.id));

      // Gerät prüfen: Passkey UND freigegebenes Gerät dieser Person.
      let device = ctx.device;
      if (device && device.userId !== user.id) {
        await ctx.s.securityLog.record({ kind: "device.foreign_user", severity: "high", userId: user.id, ...meta(ctx) });
        return loginFailed(ctx, "geraet_gehoert_anderer_person", user.id);
      }
      if (!device) {
        const [{ value: active } = { value: 0 }] = await ctx.s.db
          .select({ value: count() })
          .from(schema.devices)
          .where(and(eq(schema.devices.userId, user.id), inArray(schema.devices.status, ["pending", "approved"])));
        if (active >= ctx.s.config.MAX_DEVICES_PER_USER) throw new OpError("device_limit");
        const fingerprint = await createDevice(ctx, user.id, "pending", deviceName);
        await ctx.s.securityLog.record({ kind: "device.pending", severity: "warn", userId: user.id, ...meta(ctx), details: { fingerprint } });
        await ctx.s.broadcaster.publish({ type: "device.changed" }, (c) => c.role === "superadmin");
        ctx.s.loginByIp.success(limitKey(ctx.meta.ip));
        return { status: "pending", fingerprint };
      }
      if (device.status === "pending") return { status: "pending", fingerprint: device.fingerprint };
      if (device.status !== "approved") return loginFailed(ctx, "geraet_gesperrt", user.id);

      ctx.s.loginByIp.success(limitKey(ctx.meta.ip));
      ctx.s.loginByAccount.success(user.id);
      const { sessionId, expiresAt } = await ctx.s.sessions.create({
        userId: user.id,
        deviceId: device.id,
        ip: ctx.meta.ip,
        sessionKeyBytes: await ctx.opened.sessionKeyBytes(),
      });

      // Neues Land für diese Person?
      if (ctx.meta.country) {
        const previous = await ctx.s.db
          .selectDistinct({ country: schema.securityEvents.country })
          .from(schema.securityEvents)
          .where(and(eq(schema.securityEvents.userId, user.id), eq(schema.securityEvents.kind, "login.ok")));
        const known = previous.map((p) => p.country).filter(Boolean);
        if (known.length > 0 && !known.includes(ctx.meta.country)) {
          await ctx.s.securityLog.record({ kind: "login.new_country", severity: "warn", userId: user.id, ...meta(ctx) });
        }
      }
      await ctx.s.securityLog.record({ kind: "login.ok", severity: "info", userId: user.id, ...meta(ctx) });
      if (user.role === "superadmin") {
        await ctx.s.securityLog.record({ kind: "login.superadmin", severity: "info", userId: user.id, ...meta(ctx) });
      }
      return { status: "ok", sessionId, expiresAt: expiresAt.toISOString(), user: { id: user.id, name: user.name, role: user.role } };
    },
  }),

  "device.status": defineOp({
    access: "device",
    body: z.object({}).strict(),
    async run(ctx) {
      if (!ctx.device) return { status: "unknown", fingerprint: await deviceFingerprint(ctx.devicePublicKey) };
      return { status: ctx.device.status, fingerprint: ctx.device.fingerprint };
    },
  }),

  "auth.reauthOptions": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const user = requireUser(ctx);
      const keys = await ctx.s.db
        .select({ id: schema.passkeys.credentialId })
        .from(schema.passkeys)
        .where(and(eq(schema.passkeys.userId, user.id), isNull(schema.passkeys.blockedAt)));
      const { options, challenge } = await ctx.s.passkeys.authenticationOptions({ allowCredentialIds: keys.map((k) => k.id) });
      ctx.s.challenges.put(ctx.payload.deviceId, "reauth", challenge);
      return { options };
    },
  }),

  "auth.reauth": defineOp({
    access: "session",
    body: z.object({ response: z.unknown() }),
    async run(ctx, { response }) {
      const user = requireUser(ctx);
      const session = requireSession(ctx);
      const challenge = ctx.s.challenges.take(ctx.payload.deviceId, "reauth");
      const credentialId = ctx.s.passkeys.credentialIdOf(response);
      if (!challenge || !credentialId) throw new OpError("reauth_failed");
      const [pk] = await ctx.s.db
        .select()
        .from(schema.passkeys)
        .where(and(eq(schema.passkeys.credentialId, credentialId), eq(schema.passkeys.userId, user.id), isNull(schema.passkeys.blockedAt)));
      if (!pk) throw new OpError("reauth_failed");
      const verified = await ctx.s.passkeys.verifyAuthentication({
        response,
        challenge: challenge.challenge,
        passkey: { credentialId: pk.credentialId, publicKey: pk.publicKey, counter: pk.counter, transports: pk.transports },
      });
      if (!verified || (user.role === "superadmin" && pk.deviceType !== "singleDevice")) {
        await ctx.s.securityLog.record({ kind: "reauth.failed", severity: "warn", userId: user.id, ...meta(ctx) });
        throw new OpError("reauth_failed");
      }
      await ctx.s.db.update(schema.passkeys).set({ counter: verified.newCounter, lastUsedAt: new Date() }).where(eq(schema.passkeys.id, pk.id));
      await ctx.s.sessions.markReauth(session.idHash);
      await ctx.s.securityLog.record({ kind: "reauth.ok", severity: "info", userId: user.id, ...meta(ctx) });
      return { ok: true };
    },
  }),

  "auth.logout": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const session = requireSession(ctx);
      await ctx.s.sessions.end(session.idHash, "abgemeldet");
      await ctx.s.broadcaster.endSession(session.idHash);
      await ctx.s.securityLog.record({ kind: "logout", severity: "info", userId: session.userId, ...meta(ctx) });
      return { ok: true };
    },
  }),

  me: defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const user = requireUser(ctx);
      const session = requireSession(ctx);
      return {
        user: { id: user.id, name: user.name, role: user.role },
        expiresAt: session.expiresAt.toISOString(),
        reauthAt: session.reauthAt?.toISOString() ?? null,
      };
    },
  }),

  "events.ticket": defineOp({
    access: "session",
    body: z.object({}).strict(),
    async run(ctx) {
      const session = requireSession(ctx);
      const user = requireUser(ctx);
      const ticket = toBase64Url(randomBytes(24));
      ctx.s.tickets.set(ticket, {
        idHash: session.idHash,
        sessionId: ctx.payload.sessionId!,
        userId: user.id,
        role: user.role,
        expires: Date.now() + 60_000,
      });
      return { ticket };
    },
  }),
};

/** Für Admin-Aktionen: Geräte anderer Personen, die gerade nicht diese sind. */
export const _internal = { hashToken, ne };
