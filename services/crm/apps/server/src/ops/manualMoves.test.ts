/** Warnung bei auffällig vielen Verschiebungen von Hand (ops/manualMoves.ts, Architektur 9.7). */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";
import { checkManualMoves, MANUAL_MOVES_ALERT, MANUAL_MOVES_KIND } from "./manualMoves.ts";
import { alertMailText } from "../mail/alerts.ts";
import type { AlertInfo } from "../security/securityLog.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

const warnings = () => env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, MANUAL_MOVES_KIND));

async function newDeal(i: number) {
  const res = await admin.call("customers.create", { name: `Person ${i}`, email: `p${i}@example.org`, createDeal: true });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return (res.data as { dealId: string }).dealId;
}

async function moveByHand(dealId: string, toStageId: number) {
  const [deal] = await env.db.select().from(schema.deals).where(eq(schema.deals.id, dealId));
  const res = await admin.call("deal.move", { id: dealId, version: deal!.version, toStageId });
  expect(res.ok, JSON.stringify(res)).toBe(true);
}

describe("Viel von Hand verschoben", () => {
  it("warnt ab der 10. Verschiebung von Hand in 7 Tagen, einmal, mit Konten und Zielspalten, ohne Kundinnen", async () => {
    const stages = await env.db.select().from(schema.stages).orderBy(schema.stages.position);
    const ids: string[] = [];
    for (let i = 0; i < MANUAL_MOVES_ALERT + 1; i++) ids.push(await newDeal(i));
    for (const id of ids.slice(0, MANUAL_MOVES_ALERT - 1)) await moveByHand(id, stages[1]!.id);
    expect(await warnings()).toHaveLength(0);

    await moveByHand(ids[MANUAL_MOVES_ALERT - 1]!, stages[9]!.id);
    const [w, ...more] = await warnings();
    expect(more).toHaveLength(0);
    expect(w!.details).toMatchObject({ count: 10, days: 7, limit: 10, byAccount: "Alex 10", byStage: `${stages[1]!.name} 9, ${stages[9]!.name} 1` });

    // Höchstens einmal in 7 Tagen
    await moveByHand(ids[MANUAL_MOVES_ALERT]!, stages[1]!.id);
    expect(await warnings()).toHaveLength(1);

    // Text der Mail: Zahlen, Konto und Spalten, keine Namen oder Adressen von Kundinnen
    const alert = { id: 1, severity: "warn", title: "Auffällig viele Karten von Hand verschoben", createdAt: w!.createdAt, event: { id: w!.id, kind: w!.kind, userId: null, ip: null, country: null, details: w!.details as Record<string, unknown> } } satisfies AlertInfo;
    const text = alertMailText([alert], { origin: "https://crm.test" });
    expect(text).toContain("In 7 Tagen wurden 10 Karten von Hand in eine andere Spalte verschoben (Warnung ab 10).");
    expect(text).toContain("Nach Konto: Alex 10");
    expect(text).toContain(`Nach Zielspalte: ${stages[1]!.name} 9, ${stages[9]!.name} 1`);
    expect(text).not.toMatch(/Person \d|example\.org/);
  }, 60_000);

  it("zählt Bewegungen durch den Abgleich nicht", async () => {
    const stages = await env.db.select().from(schema.stages).orderBy(schema.stages.position);
    const dealId = await newDeal(1);
    await env.db.insert(schema.events).values(Array.from({ length: 20 }, () => ({ dealId, kind: "verschoben", toStage: stages[5]!.id, actorSystem: "abgleich" })));
    expect(await checkManualMoves({ db: env.db, securityLog: env.services.securityLog })).toBe(false);
    expect(await warnings()).toHaveLength(0);
  });
});
