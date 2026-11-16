import { beforeEach, describe, expect, it } from "vitest";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, TestDevice, type Env } from "../testing/harness.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

const ok = <T,>(r: unknown) => (r as { ok: true; data: T }).data;
type List = {
  attention: { dealId: string; name: string; stage: string; note: string | null; byMe: boolean; byName: string | null; at: string }[];
};

/** Einladen, Passkey einrichten, Gerät freigeben, anmelden (wie in den Konten-Tests). */
async function addMitarbeit() {
  const res = await admin.call("admin.users.invite", { name: "Eva", email: "eva@example.org", role: "mitarbeit" });
  const token = String(res.data.link).split("/").pop()!;
  const dev = await new TestDevice(env).init();
  expect(await dev.register(token, "cred-eva-000000000001", "singleDevice")).toMatchObject({ ok: true });
  expect((await admin.call("admin.devices.setStatus", { deviceId: dev.id, status: "approved" })).ok).toBe(true);
  expect(await dev.login("cred-eva-000000000001", true, "eva@example.org")).toMatchObject({ ok: true, data: { status: "ok" } });
  return dev;
}

describe("Glocke", () => {
  it("zeigt Karten mit Achtung mit Spalte, Text und wer sie gesetzt hat", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Alma Achtung" }));
    await admin.call("deal.create", { name: "Ohne Markierung" });
    expect(ok<List>(await admin.call("notifications.list", {})).attention).toEqual([]);

    await admin.call("deal.setAttention", { id, active: true, note: "Rechnung fehlt", previous: { active: false, note: null } });
    const list = ok<List>(await admin.call("notifications.list", {}));
    expect(list.attention).toHaveLength(1);
    expect(list.attention[0]).toMatchObject({ dealId: id, name: "Alma Achtung", stage: "Neue Anfrage", note: "Rechnung fehlt", byMe: true });
    expect(list.attention[0]!.byName).toBeTruthy();

    // Erledigt: verschwindet aus der Glocke
    await admin.call("deal.setAttention", { id, active: false, note: null, previous: { active: true, note: "Rechnung fehlt" } });
    expect(ok<List>(await admin.call("notifications.list", {})).attention).toEqual([]);
  });

  it("zeigt auch Superadmins keine Warnungen der Sicherheitszentrale", async () => {
    await env.db.insert(schema.alerts).values([
      { severity: "high", title: "Neues Land", status: "offen" },
      { severity: "warn", title: "Viel von Hand verschoben", status: "gesehen" },
    ]);
    const list = ok<List>(await admin.call("notifications.list", {}));
    expect(Object.keys(list)).toEqual(["attention"]);
  });

  it("zeigt Mitarbeitenden die Karten mit Achtung", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Bea Muster" }));
    await admin.call("deal.setAttention", { id, active: true, note: null, previous: { active: false, note: null } });
    await env.db.insert(schema.alerts).values({ severity: "high", title: "Neues Land", status: "offen" });
    const eva = await addMitarbeit();
    const list = ok<List>(await eva.call("notifications.list", {}));
    expect(Object.keys(list)).toEqual(["attention"]);
    expect(list.attention).toMatchObject([{ dealId: id, name: "Bea Muster", note: null, byMe: false }]);
  });
});
