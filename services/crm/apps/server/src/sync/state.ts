/** Fortschritt, Lebenszeichen und Sperre je Quelle (Tabelle source_state). */
import { hostname } from "node:os";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import type { Db } from "../db.ts";

type S = Pick<Services, "db">;

export async function getState(s: S, source: string): Promise<Record<string, unknown>> {
  const [row] = await s.db.select().from(schema.sourceState).where(eq(schema.sourceState.source, source));
  return (row?.cursor as Record<string, unknown>) ?? {};
}

export async function setState(s: S, source: string, cursor: Record<string, unknown>) {
  await s.db
    .insert(schema.sourceState)
    .values({ source, cursor, updatedAt: new Date() })
    .onConflictDoUpdate({ target: schema.sourceState.source, set: { cursor, updatedAt: new Date() } });
}

export async function markRun(s: S, source: string, result: { ok: boolean; error?: string | null }) {
  const now = new Date();
  const set = result.ok ? { lastRunAt: now, lastOkAt: now, lastError: null, updatedAt: now } : { lastRunAt: now, lastError: (result.error ?? "Fehler").slice(0, 300), updatedAt: now };
  await s.db
    .insert(schema.sourceState)
    .values({ source, ...set })
    .onConflictDoUpdate({ target: schema.sourceState.source, set });
}

// ---------------------------------------------------------------- Sperre je Quelle

/**
 * Sperre je Quelle: Nie verarbeiten zwei Läufe dieselbe Quelle gleichzeitig, auch nicht ein Befehl auf der
 * Kommandozeile (sync:run, sync:probe, sync:import) und der Abgleich im Server. Sie steht in einer eigenen Zeile
 * „lease:<quelle>“, damit eine Transaktion des Abgleichs (z. B. der zurückgerollte Probelauf, der den Fortschritt
 * einer Quelle schreibt) sie nie blockiert. Verglichen wird mit der Uhr der Datenbank. Sie verfällt nach
 * 15 Minuten von selbst (z. B. nach einem Absturz); lange Läufe verlängern sie.
 */
export const LEASE_MINUTES = 15;
/** Lange Läufe verlängern die Sperre höchstens einmal pro Minute. */
const RENEW_EVERY_MS = 60_000;

export interface Lease {
  readonly source: string;
  readonly owner: string;
  /** Verlängert die Sperre (höchstens einmal pro Minute, ausser force); wirft LeaseLost, wenn ein anderer Lauf sie hat. */
  renew(force?: boolean): Promise<void>;
  release(): Promise<void>;
}

/** Was ein Abgleich von der Sperre braucht. */
export type LeaseRenewer = Pick<Lease, "renew">;

export class LeaseLost extends Error {}

export const leaseKey = (source: string) => `lease:${source}`;

/** Kennung des Sperrenden: Art, Rechner, Prozess und Zufall (ohne Personendaten). */
export function leaseOwner(kind: "server" | "cli"): string {
  return `${kind}:${hostname().slice(0, 60)}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
}

/** Nimmt die Sperre einer Quelle; null, wenn ein anderer Lauf sie hält und sie noch nicht verfallen ist. */
export async function acquireLease(db: Db, source: string, owner: string): Promise<Lease | null> {
  const key = leaseKey(source);
  await db.insert(schema.sourceState).values({ source: key }).onConflictDoNothing();
  const until = sql.raw(`now() + interval '${Number(LEASE_MINUTES)} minutes'`);
  const got = await db
    .update(schema.sourceState)
    .set({ leaseUntil: until, leaseOwner: owner })
    .where(and(eq(schema.sourceState.source, key), or(isNull(schema.sourceState.leaseUntil), lt(schema.sourceState.leaseUntil, sql`now()`))))
    .returning({ source: schema.sourceState.source });
  if (!got.length) return null;
  const mine = and(eq(schema.sourceState.source, key), eq(schema.sourceState.leaseOwner, owner));
  let renewedAt = Date.now();
  return {
    source,
    owner,
    async renew(force = false) {
      if (!force && Date.now() - renewedAt < RENEW_EVERY_MS) return;
      const r = await db.update(schema.sourceState).set({ leaseUntil: until }).where(mine).returning({ source: schema.sourceState.source });
      if (!r.length) throw new LeaseLost(`Sperre für ${source} verloren: ein anderer Lauf hat übernommen`);
      renewedAt = Date.now();
    },
    async release() {
      await db.update(schema.sourceState).set({ leaseUntil: null, leaseOwner: null }).where(mine);
    },
  };
}

/** Nimmt die Sperren mehrerer Quellen oder keine (gibt die schon genommenen bei einem Fehlschlag wieder frei). */
export async function acquireLeases(db: Db, sources: string[], owner: string): Promise<{ leases: Lease[]; busy: string | null }> {
  const leases: Lease[] = [];
  for (const source of sources) {
    const lease = await acquireLease(db, source, owner);
    if (!lease) {
      await Promise.all(leases.map((l) => l.release().catch(() => {})));
      return { leases: [], busy: source };
    }
    leases.push(lease);
  }
  return { leases, busy: null };
}

/** Eine Verlängerung für mehrere Sperren (z. B. Probelauf über alle Quellen). */
export function renewAll(leases: Lease[]): LeaseRenewer {
  return { renew: async (force?: boolean) => void (await Promise.all(leases.map((l) => l.renew(force)))) };
}
