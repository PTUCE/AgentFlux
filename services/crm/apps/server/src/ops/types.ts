import type { ZodType } from "zod";
import type { DevicePublicKeyJwk, OpenedRequest, RequestPayload } from "@crm/crypto";
import type { schema } from "@crm/db";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import type { ChallengeStore, PasskeyService } from "../auth/passkeys.ts";
import type { ActiveSession, SessionManager } from "../auth/sessions.ts";
import type { SecurityLog } from "../security/securityLog.ts";
import type { FailureLimiter } from "../security/limits.ts";
import type { Broadcaster } from "../broadcast.ts";
import type { PendingAuth } from "../integrations/bexio.ts";

export type UserRow = typeof schema.users.$inferSelect;
export type DeviceRow = typeof schema.devices.$inferSelect;

export interface StreamTicket {
  idHash: Uint8Array;
  sessionId: string;
  userId: string;
  role: string;
  expires: number;
}

export interface Services {
  db: Db;
  config: Config;
  fieldKey: CryptoKey;
  decoyKey: CryptoKey | Promise<CryptoKey>;
  passkeys: PasskeyService;
  challenges: ChallengeStore;
  sessions: SessionManager;
  securityLog: SecurityLog;
  broadcaster: Broadcaster;
  loginByIp: FailureLimiter;
  loginByAccount: FailureLimiter;
  tickets: Map<string, StreamTicket>;
  /** Laufende Bexio-Anmeldungen (state → wer, PKCE-Prüfwert), 10 Minuten gültig. */
  bexioPending: Map<string, PendingAuth>;
}

export interface RequestMeta {
  ip: string | null;
  country: string | null;
  userAgent: string;
}

export interface OpContext {
  s: Services;
  meta: RequestMeta;
  payload: RequestPayload;
  opened: OpenedRequest;
  /** Gerät aus der Datenbank, falls schon bekannt. */
  device: DeviceRow | null;
  /** Öffentlicher Schlüssel, mit dem die Signatur dieser Anfrage geprüft wurde. */
  devicePublicKey: DevicePublicKeyJwk;
  session: ActiveSession | null;
  user: UserRow | null;
  /** Setzt einen Cookie in der Antwort (nur für die Bindung der Bexio-Anmeldung an diesen Browser). */
  setCookie?: (cookie: string) => void;
}

/**
 * - device:     jedes nicht gesperrte Gerät, auch ein noch unbekanntes (Einladung, Anmeldung)
 * - session:    gültige Sitzung auf einem freigegebenen Gerät
 * - admin:      Sitzung mit Rolle Admin oder Superadmin (z. B. Eingangskorb, Architektur 9.6)
 * - superadmin: Sitzung mit Rolle Superadmin
 */
export type Access = "device" | "session" | "admin" | "superadmin";

export interface OpDef<B = unknown> {
  access: Access;
  /** Erneute Bestätigung mit Passkey nötig: "write" innert REAUTH_MINUTES, "read" innert 30 Minuten. */
  reauth?: "read" | "write";
  body: ZodType<B>;
  run(ctx: OpContext, body: B): Promise<unknown>;
}

export class OpError extends Error {
  constructor(
    public readonly code: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(code);
  }
}

export function defineOp<B>(def: OpDef<B>): OpDef<B> {
  return def;
}

export function requireUser(ctx: OpContext): UserRow {
  if (!ctx.user) throw new OpError("unauthorized");
  return ctx.user;
}

export function requireSession(ctx: OpContext): ActiveSession {
  if (!ctx.session) throw new OpError("unauthorized");
  return ctx.session;
}
