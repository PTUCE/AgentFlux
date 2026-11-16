/**
 * Sitzungen: zufällige Kennung, in der Datenbank nur als Prüfwert;
 * der Sitzungsschlüssel für Live-Updates liegt nur im Arbeitsspeicher.
 * Nach einem Neustart des Servers melden sich alle neu an; das ist gewollt.
 */
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { importSessionKey, randomBytes, toBase64Url, fromBase64Url } from "@crm/crypto";
import type { Db } from "../db.ts";

export interface ActiveSession {
  idHash: Uint8Array;
  userId: string;
  deviceId: string;
  expiresAt: Date;
  reauthAt: Date | null;
  sessionKey: CryptoKey;
}

export async function hashSessionId(sessionId: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64Url(sessionId)));
}

function keyOf(idHash: Uint8Array): string {
  return toBase64Url(idHash);
}

export class SessionManager {
  private readonly keys = new Map<string, CryptoKey>();

  constructor(
    private readonly db: Db,
    private readonly idleMs: number,
    private readonly maxMs: number,
  ) {}

  async create(input: { userId: string; deviceId: string; ip: string | null; sessionKeyBytes: Uint8Array }) {
    const sessionId = toBase64Url(randomBytes(32));
    const idHash = await hashSessionId(sessionId);
    const expiresAt = new Date(Date.now() + this.maxMs);
    await this.db.insert(schema.sessions).values({
      idHash,
      userId: input.userId,
      deviceId: input.deviceId,
      expiresAt,
      ip: input.ip,
      // Die Anmeldung ist selbst eine frische Passkey-Bestätigung; keine zweite Abfrage direkt danach.
      reauthAt: new Date(),
    });
    this.keys.set(keyOf(idHash), await importSessionKey(input.sessionKeyBytes, "encrypt"));
    return { sessionId, expiresAt };
  }

  /** Prüft eine Sitzung; verlängert die Aktivitätszeit. null, wenn ungültig. */
  async validate(sessionId: string, deviceId: string): Promise<ActiveSession | null> {
    let idHash: Uint8Array;
    try {
      idHash = await hashSessionId(sessionId);
    } catch {
      return null;
    }
    const key = this.keys.get(keyOf(idHash));
    if (!key) return null;
    const [row] = await this.db
      .select()
      .from(schema.sessions)
      .where(and(eq(schema.sessions.idHash, idHash), isNull(schema.sessions.endedAt)));
    const now = Date.now();
    if (!row || row.deviceId !== deviceId) return null;
    if (row.expiresAt.getTime() < now) {
      await this.end(idHash, "abgelaufen");
      return null;
    }
    if (now - row.lastActiveAt.getTime() > this.idleMs) {
      await this.end(idHash, "inaktiv");
      return null;
    }
    await this.db.update(schema.sessions).set({ lastActiveAt: new Date(now) }).where(eq(schema.sessions.idHash, idHash));
    return {
      idHash,
      userId: row.userId,
      deviceId: row.deviceId,
      expiresAt: row.expiresAt,
      reauthAt: row.reauthAt,
      sessionKey: key,
    };
  }

  keyFor(idHash: Uint8Array): CryptoKey | undefined {
    return this.keys.get(keyOf(idHash));
  }

  async markReauth(idHash: Uint8Array): Promise<void> {
    await this.db.update(schema.sessions).set({ reauthAt: new Date() }).where(eq(schema.sessions.idHash, idHash));
  }

  async end(idHash: Uint8Array, reason: string): Promise<void> {
    this.keys.delete(keyOf(idHash));
    await this.db
      .update(schema.sessions)
      .set({ endedAt: new Date(), endReason: reason })
      .where(and(eq(schema.sessions.idHash, idHash), isNull(schema.sessions.endedAt)));
  }

  /** Beendet alle Sitzungen eines Geräts oder einer Person, z. B. beim Sperren. */
  async endAllFor(filter: { deviceId?: string; userId?: string }, reason: string): Promise<Uint8Array[]> {
    const cond = filter.deviceId
      ? eq(schema.sessions.deviceId, filter.deviceId)
      : eq(schema.sessions.userId, filter.userId ?? "");
    const rows = await this.db
      .select({ idHash: schema.sessions.idHash })
      .from(schema.sessions)
      .where(and(cond, isNull(schema.sessions.endedAt)));
    for (const r of rows) await this.end(r.idHash, reason);
    return rows.map((r) => r.idHash);
  }

  /** Sitzungen gelten nach einem Neustart nicht mehr (Schlüssel waren nur im Speicher). */
  async endOrphans(): Promise<void> {
    await this.db
      .update(schema.sessions)
      .set({ endedAt: new Date(), endReason: "neustart" })
      .where(isNull(schema.sessions.endedAt));
  }
}
