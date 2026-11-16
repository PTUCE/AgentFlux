import { and, count, eq, gte, isNotNull } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import type { SecurityLog } from "../security/securityLog.ts";

export const MANUAL_MOVES_DAYS = 7;
export const MANUAL_MOVES_ALERT = 10;
export const MANUAL_MOVES_KIND = "board.manual_moves";
const DAY_MS = 86_400_000;

const summary = (m: Map<string, number>) =>
  [...m]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "de"))
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");

/** Zählt die Verschiebungen von Hand der letzten Tage und meldet sie, wenn es auffällig viele sind. true = gemeldet. */
export async function checkManualMoves(s: { db: Db; securityLog: SecurityLog }, now = new Date()): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - MANUAL_MOVES_DAYS * DAY_MS);
    const rows = await s.db
      .select({ account: schema.users.name, stage: schema.stages.name, n: count() })
      .from(schema.events)
      .leftJoin(schema.users, eq(schema.users.id, schema.events.actorUser))
      .leftJoin(schema.stages, eq(schema.stages.id, schema.events.toStage))
      .where(and(eq(schema.events.kind, "verschoben"), isNotNull(schema.events.actorUser), isNotNull(schema.events.toStage), gte(schema.events.createdAt, since)))
      .groupBy(schema.users.name, schema.stages.name);
    const total = rows.reduce((sum, r) => sum + Number(r.n), 0);
    if (total < MANUAL_MOVES_ALERT) return false;
    const [already] = await s.db
      .select({ id: schema.securityEvents.id })
      .from(schema.securityEvents)
      .where(and(eq(schema.securityEvents.kind, MANUAL_MOVES_KIND), gte(schema.securityEvents.createdAt, since)))
      .limit(1);
    if (already) return false;
    const byAccount = new Map<string, number>();
    const byStage = new Map<string, number>();
    for (const r of rows) {
      const account = r.account ?? "Konto gelöscht";
      const stage = r.stage ?? "?";
      byAccount.set(account, (byAccount.get(account) ?? 0) + Number(r.n));
      byStage.set(stage, (byStage.get(stage) ?? 0) + Number(r.n));
    }
    await s.securityLog.record({
      kind: MANUAL_MOVES_KIND,
      severity: "warn",
      details: { count: total, days: MANUAL_MOVES_DAYS, limit: MANUAL_MOVES_ALERT, byAccount: summary(byAccount), byStage: summary(byStage) },
    });
    return true;
  } catch (err) {
    console.error(`Prüfung „viel von Hand verschoben“ fehlgeschlagen (${err instanceof Error ? err.name : "Fehler"})`);
    return false;
  }
}
