/**
 * Knopf „Nicht erschienen“: Karte nach „Nicht erschienen“, Markierung, Verlauf mit Person, Termin als nicht erschienen.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";
import { stageIdsByPos, STAGE } from "../sync/rules.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

describe("deal.markNoShow", () => {
  it("bringt die Karte nach Nicht erschienen, markiert sie und den letzten Termin", async () => {
    const [gebucht, nichtErschienen] = await stageIdsByPos(env.services, [STAGE.gebucht, STAGE.nicht_erschienen]);
    const created = await admin.call("deal.create", { name: "Anna Beispiel", email: "anna@example.org", stageId: gebucht });
    const id = created.data.id as string;
    const db = env.services.db;
    await db.insert(schema.bookings).values({ calendlyUri: "u1", kind: "kennenlernen", startAt: new Date(Date.now() - 3600_000), endAt: new Date(Date.now() - 1800_000), status: "gebucht", dealId: id, meetingId: "999" });

    const r = await admin.call("deal.markNoShow", { id, version: 1 });
    expect(r).toMatchObject({ ok: true, data: { version: 2 } });
    const [d] = await db.select().from(schema.deals).where(eq(schema.deals.id, id));
    expect(d).toMatchObject({ stageId: nichtErschienen, flags: ["nicht erschienen"], version: 2 });
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.dealId, id));
    expect(b).toMatchObject({ attendance: "nicht_erschienen", seenPast: true });
    const events = await db.select().from(schema.events).where(eq(schema.events.dealId, id));
    expect(events.find((e) => e.kind === "verschoben")).toMatchObject({ toStage: nichtErschienen, details: { signal: "nicht_erschienen" } });
    expect(events.find((e) => e.kind === "verschoben")!.actorUser).not.toBeNull();

    // Veraltete Version: Konflikt, nichts geändert
    expect((await admin.call("deal.markNoShow", { id, version: 1 })).data).toMatchObject({ conflict: true });
  });
});
