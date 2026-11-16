/**
 * HTTP-Schicht. Es gibt genau eine Adresse für alle Anfragen (POST /api/v1/e) und eine
 * für den Live-Kanal (GET /api/v1/stream). Alles Inhaltliche ist verschlüsselt.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  EnvelopeError,
  importDevicePublicKey,
  isFresh,
  openRequest,
  sealEvent,
  toBase64Url,
  type DevicePublicKeyJwk,
} from "@crm/crypto";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { ChallengeStore, type PasskeyService } from "./auth/passkeys.ts";
import { SessionManager } from "./auth/sessions.ts";
import { SecurityLog, consoleNotifier, type Notifier } from "./security/securityLog.ts";
import { FailureLimiter, limitKey, NonceCache, RateLimiter } from "./security/limits.ts";
import { Broadcaster } from "./broadcast.ts";
import { authOps } from "./ops/auth.ts";
import { boardOps } from "./ops/board.ts";
import { adminOps } from "./ops/admin.ts";
import { settingsOps } from "./ops/settings.ts";
import { syncOps } from "./ops/sync.ts";
import { securityOps } from "./ops/security.ts";
import { customerOps } from "./ops/customers.ts";
import { noShowOps } from "./ops/noshow.ts";
import { notificationOps } from "./ops/notifications.ts";
import { BINDING_COOKIE, finishBexioAuth, hasPendingAuth } from "./integrations/bexio.ts";
import { OAuthError } from "./integrations/oauth.ts";
import { OpError, type OpContext, type OpDef, type RequestMeta, type Services } from "./ops/types.ts";

export interface AppDeps {
  db: Db;
  config: Config;
  serverPrivateKeys: ReadonlyMap<string, CryptoKey>;
  fieldKey: CryptoKey;
  /** Für Platzhalter-Passkeys bei unbekannten Adressen; fehlt er (Tests), entsteht ein zufälliger. */
  decoyKey?: CryptoKey;
  passkeys: PasskeyService;
  notifier?: Notifier;
  logger?: boolean;
}

const OPS: Record<string, OpDef<any>> = { ...authOps, ...boardOps, ...adminOps, ...settingsOps, ...syncOps, ...securityOps, ...customerOps, ...noShowOps, ...notificationOps };

/** Aufrufe, die typisch für automatische Angriffswerkzeuge sind. */
const SCAN_PATTERN = /(wp-admin|wp-login|xmlrpc|\.env|\.git|phpmyadmin|\.php|cgi-bin|actuator|server-status|\/admin\b|\.aws|\.ssh)/i;

function randomDecoyKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]) as Promise<CryptoKey>;
}

export function buildApp(deps: AppDeps) {
  const app: FastifyInstance = Fastify({
    // Protokoll ohne Abfrageteil der Adresse: Dort steht beim Live-Kanal das Einmal-Ticket.
    logger: deps.logger
      ? {
          serializers: {
            req: (req: { method: string; url: string; host?: string; ip?: string }) => ({
              method: req.method,
              url: req.url.split("?")[0],
              host: req.host,
              remoteAddress: req.ip,
            }),
          },
        }
      : false,
    bodyLimit: 1_600_000,
    // Keine automatische Weitergabe von Fehlerdetails.
    return503OnClosing: true,
  });

  const securityLog = new SecurityLog(deps.db, deps.notifier ?? consoleNotifier);
  const s: Services = {
    db: deps.db,
    config: deps.config,
    fieldKey: deps.fieldKey,
    decoyKey: deps.decoyKey ?? randomDecoyKey(),
    passkeys: deps.passkeys,
    challenges: new ChallengeStore(),
    sessions: new SessionManager(deps.db, deps.config.SESSION_IDLE_MINUTES * 60_000, deps.config.SESSION_MAX_HOURS * 3600_000),
    securityLog,
    broadcaster: new Broadcaster(),
    // 5 Fehlversuche in 15 Minuten pro Adresse, Sperre ab 15 Minuten, verdoppelt bis 24 Stunden.
    loginByIp: new FailureLimiter(5, 15 * 60_000, 15 * 60_000, 24 * 3600_000),
    // 10 Fehlversuche pro Stunde pro Konto, Sperre ab 30 Minuten.
    loginByAccount: new FailureLimiter(10, 3600_000, 30 * 60_000, 24 * 3600_000),
    tickets: new Map(),
    bexioPending: new Map(),
  };
  const nonces = new NonceCache(5 * 60_000);
  const requestsPerIp = new RateLimiter(600, 60_000);
  /** Damit Angriffswellen das Protokoll nicht fluten: höchstens ein Eintrag pro Adresse, Art und Minute. */
  const logThrottle = new RateLimiter(1, 60_000);
  const deviceSeenThrottle = new Map<string, number>();

  const sweeper = setInterval(() => {
    s.challenges.sweep();
    s.loginByIp.sweep();
    s.loginByAccount.sweep();
    nonces.sweep();
    requestsPerIp.sweep();
    logThrottle.sweep();
    const now = Date.now();
    for (const [t, v] of s.tickets) if (v.expires < now) s.tickets.delete(t);
  }, 60_000);
  sweeper.unref();
  app.addHook("onClose", async () => clearInterval(sweeper));

  function requestMeta(req: FastifyRequest): RequestMeta {
    const remote = req.socket.remoteAddress ?? "";
    const trusted = deps.config.TRUSTED_PROXY_IPS.includes(remote) || deps.config.TRUSTED_PROXY_IPS.includes(remote.replace(/^::ffff:/, ""));
    const header = (name: string) => {
      const v = req.headers[name.toLowerCase()];
      return typeof v === "string" ? v.slice(0, 100) : null;
    };
    return {
      ip: trusted ? (header(deps.config.CLIENT_IP_HEADER) ?? remote) : remote || null,
      country: trusted ? header(deps.config.COUNTRY_HEADER) : null,
      userAgent: (typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "").slice(0, 300),
    };
  }

  async function logRejected(kind: string, meta: RequestMeta, details: Record<string, unknown> = {}) {
    if (!logThrottle.allow(`${kind}:${limitKey(meta.ip)}`)) return;
    await securityLog.record({ kind, severity: "warn", ip: meta.ip, country: meta.country, userAgent: meta.userAgent, details });
  }

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    return payload;
  });

  app.get("/api/v1/health", async () => ({ ok: true }));

  // Rückleitung von der Bexio-Anmeldung (OAuth). Kein Umschlag: Bexio leitet den Browser hierher.
  // Die Adresse gibt es nur während einer laufenden Anmeldung (eine Minute nach „Mit Bexio verbinden“);
  // sonst antwortet der Server wie bei jeder unbekannten Adresse. Zusätzlich: einmaliger state-Wert,
  // PKCE, Bindung an den startenden Browser (Cookie), Begrenzung je Adresse.
  app.get("/api/v1/bexio/callback", async (req, reply) => {
    if (!hasPendingAuth(s.bexioPending)) return reply.callNotFound();
    const meta = requestMeta(req);
    if (!requestsPerIp.allow(limitKey(meta.ip))) {
      await logRejected("rate.limited", meta);
      return reply.code(429).send({ error: "too_many_requests" });
    }
    reply.header("Set-Cookie", `${BINDING_COOKIE}=; Path=/crm/api/v1/bexio/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    const binding = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${BINDING_COOKIE}=`))?.slice(BINDING_COOKIE.length + 1) ?? null;
    const q = req.query as Record<string, string | undefined>;
    const page = (title: string, text: string, ok: boolean) =>
      reply
        .code(ok ? 200 : 400)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        .send(
          `<!doctype html><html lang="de-CH"><head><meta charset="utf-8"><title>${title}</title></head>` +
            `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
            `<h1>${title}</h1><p>${text}</p><p>Dieses Fenster kann geschlossen werden.</p></body></html>`,
        );
    if (typeof q.state !== "string" || q.state.length > 100) {
      await logRejected("bexio.callback_invalid", meta);
      return page("Ungültige Anfrage", "Diese Adresse wird nur von Bexio aufgerufen.", false);
    }
    if (q.error || typeof q.code !== "string" || q.code.length > 2000) {
      s.bexioPending.delete(q.state);
      await securityLog.record({ kind: "bexio.auth_denied", severity: "info", ip: meta.ip, country: meta.country, userAgent: meta.userAgent, details: { error: String(q.error ?? "kein_code").slice(0, 60) } });
      return page("Nicht verbunden", "Die Verbindung mit Bexio wurde abgebrochen.", false);
    }
    try {
      const result = await finishBexioAuth(deps.db, deps.fieldKey, deps.config.ORIGIN, s.bexioPending, q.state, q.code, binding);
      await securityLog.record({ kind: "bexio.connected", severity: "warn", userId: result.userId, ip: meta.ip, country: meta.country, userAgent: meta.userAgent, details: { scope: result.scope.slice(0, 300) } });
      return page("Mit Bexio verbunden", "Die Verbindung steht. Das Tool liest Rechnungen und Zahlungen, es ändert in Bexio nichts.", true);
    } catch (err) {
      await securityLog.record({ kind: "bexio.auth_failed", severity: "warn", ip: meta.ip, country: meta.country, userAgent: meta.userAgent, details: { reason: err instanceof OAuthError ? (err.code ?? err.message).slice(0, 80) : "fehler" } });
      return page("Nicht verbunden", err instanceof OAuthError ? err.message : "Unerwarteter Fehler.", false);
    }
  });

  app.post(
    "/api/v1/e",
    {
      // Begrenzung schon vor dem Einlesen des Inhalts (bis 1.6 MB), nicht erst danach.
      onRequest: async (req, reply) => {
        const meta = requestMeta(req);
        if (!requestsPerIp.allow(limitKey(meta.ip))) {
          await logRejected("rate.limited", meta);
          return reply.code(429).send({ error: "too_many_requests" });
        }
      },
    },
    async (req, reply) => {
    const meta = requestMeta(req);

    // 1. Umschlag öffnen
    let opened;
    try {
      opened = await openRequest({ envelope: req.body, serverPrivateKeys: deps.serverPrivateKeys });
    } catch (err) {
      await logRejected("envelope.invalid", meta, { reason: err instanceof EnvelopeError ? err.message : "unbekannt" });
      return reply.code(400).send({ error: "bad_request" });
    }
    const payload = opened.payload;

    // 2. Frische und Einmalnummer
    if (!isFresh(payload.ts) || !nonces.remember(payload.deviceId, payload.nonce)) {
      await logRejected("envelope.replay", meta, { deviceId: payload.deviceId });
      return reply.code(400).send({ error: "bad_request" });
    }

    // 3. Gerät und Signatur
    const [device] = await deps.db.select().from(schema.devices).where(eq(schema.devices.id, payload.deviceId));
    let jwk: DevicePublicKeyJwk;
    if (device) {
      jwk = device.publicKey as DevicePublicKeyJwk;
      if (payload.devicePublicKey && (payload.devicePublicKey.x !== jwk.x || payload.devicePublicKey.y !== jwk.y)) {
        await logRejected("signature.invalid", meta, { deviceId: payload.deviceId, reason: "anderer_schluessel" });
        return reply.code(400).send({ error: "bad_request" });
      }
    } else {
      if (!payload.devicePublicKey) {
        await logRejected("signature.invalid", meta, { reason: "schluessel_fehlt" });
        return reply.code(400).send({ error: "bad_request" });
      }
      jwk = payload.devicePublicKey;
    }
    let signatureOk = false;
    try {
      signatureOk = await opened.verifySignature(await importDevicePublicKey(jwk));
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      await logRejected("signature.invalid", meta, { deviceId: payload.deviceId });
      return reply.code(400).send({ error: "bad_request" });
    }

    const respond = async (body: unknown) => reply.send(await opened.sealResponse(body));

    if (device && (device.status === "blocked" || device.status === "rejected")) {
      // Gerät eines gelöschten Kontos: Der Browser verwirft seine Geräteschlüssel und legt neue an (lib/api.ts),
      // z. B. für eine neue Einladung derselben Person. Ein neues Gerät braucht wie jedes andere Passkey und Freigabe.
      if (device.userId) {
        const [owner] = await deps.db.select({ deletedAt: schema.users.deletedAt }).from(schema.users).where(eq(schema.users.id, device.userId));
        if (owner?.deletedAt) {
          await logRejected("device.retired_attempt", meta, { deviceId: device.id });
          return respond({ ok: false, code: "device_retired" });
        }
      }
      await logRejected("device.blocked_attempt", meta, { deviceId: device.id });
      return respond({ ok: false, code: "device_blocked" });
    }

    // Gerät zuletzt gesehen (höchstens einmal pro Minute schreiben)
    if (device && (deviceSeenThrottle.get(device.id) ?? 0) < Date.now() - 60_000) {
      deviceSeenThrottle.set(device.id, Date.now());
      await deps.db
        .update(schema.devices)
        .set({ lastSeenAt: new Date(), lastIp: meta.ip, lastCountry: meta.country })
        .where(eq(schema.devices.id, device.id));
    }

    // 4. Aktion und Zugriffsrechte
    const op = OPS[payload.op];
    if (!op) return respond({ ok: false, code: "unknown_op" });

    const ctx: OpContext = { s, meta, payload, opened, device: device ?? null, devicePublicKey: jwk, session: null, user: null, setCookie: (c) => void reply.header("Set-Cookie", c) };
    if (op.access !== "device") {
      if (!device || device.status !== "approved" || !payload.sessionId) return respond({ ok: false, code: "unauthorized" });
      const session = await s.sessions.validate(payload.sessionId, device.id);
      if (!session) return respond({ ok: false, code: "unauthorized" });
      const [user] = await deps.db.select().from(schema.users).where(eq(schema.users.id, session.userId));
      if (!user || !user.active) return respond({ ok: false, code: "unauthorized" });
      ctx.session = session;
      ctx.user = user;
      const allowed = op.access === "superadmin" ? user.role === "superadmin" : op.access === "admin" ? user.role === "superadmin" || user.role === "admin" : true;
      if (!allowed) {
        // Höchstens ein Eintrag pro Person, Aktion und Minute, damit niemand das Protokoll fluten kann.
        if (logThrottle.allow(`access.forbidden:${user.id}:${payload.op}`)) {
          await securityLog.record({ kind: "access.forbidden", severity: "warn", userId: user.id, deviceId: device.id, ip: meta.ip, country: meta.country, details: { op: payload.op } });
        }
        return respond({ ok: false, code: "forbidden" });
      }
      if (op.reauth) {
        const windowMs = op.reauth === "write" ? deps.config.REAUTH_MINUTES * 60_000 : 30 * 60_000;
        if (!session.reauthAt || Date.now() - session.reauthAt.getTime() > windowMs) {
          return respond({ ok: false, code: "reauth_required" });
        }
      }
    }

    // 5. Eingaben prüfen und ausführen
    const parsed = op.body.safeParse(payload.body ?? {});
    if (!parsed.success) return respond({ ok: false, code: "invalid_input" });
    try {
      const data = await op.run(ctx, parsed.data);
      return respond({ ok: true, data });
    } catch (err) {
      if (err instanceof OpError) return respond({ ok: false, code: err.code, ...(err.extra ?? {}) });
      // Keine Inhalte protokollieren, nur die Art des Fehlers.
      req.log.error({ op: payload.op, err: err instanceof Error ? err.name : "unbekannt" }, "Fehler in Aktion");
      return respond({ ok: false, code: "server_error" });
    }
  });

  app.get("/api/v1/stream", async (req, reply) => {
    const meta = requestMeta(req);
    const t = (req.query as { t?: unknown }).t;
    const ticket = typeof t === "string" ? s.tickets.get(t) : undefined;
    if (typeof t === "string") s.tickets.delete(t);
    if (!ticket || ticket.expires < Date.now()) {
      await logRejected("stream.invalid_ticket", meta);
      return reply.code(401).send({ error: "unauthorized" });
    }
    const key = s.sessions.keyFor(ticket.idHash);
    if (!key) return reply.code(401).send({ error: "unauthorized" });

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    const send = (data: string) => res.write(`data: ${data}\n\n`);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
    const remove = s.broadcaster.add({
      sessionKeyB64: toBase64Url(ticket.idHash),
      sessionId: ticket.sessionId,
      userId: ticket.userId,
      role: ticket.role,
      key,
      send,
      close: () => res.end(),
    });
    send(JSON.stringify(await sealEvent(key, ticket.sessionId, { type: "board.changed" })));
    req.raw.on("close", () => {
      clearInterval(heartbeat);
      remove();
    });
  });

  app.setNotFoundHandler(async (req, reply) => {
    if (SCAN_PATTERN.test(req.url)) {
      await logRejected("scan.path", requestMeta(req), { path: req.url.slice(0, 200) });
    }
    return reply.code(404).send({ error: "not_found" });
  });

  app.setErrorHandler(async (err, req, reply) => {
    const e = err as { name?: string; statusCode?: number };
    req.log.error({ err: e.name ?? "unbekannt" }, "Anfragefehler");
    return reply.code(e.statusCode && e.statusCode < 500 ? e.statusCode : 500).send({ error: "error" });
  });

  return { app, services: s };
}
