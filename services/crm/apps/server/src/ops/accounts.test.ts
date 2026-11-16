/** Konten: Liste, Einladen und Widerrufen, Rollen, Grenze von zwei Superadmins. */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, TestDevice, type Env } from "../testing/harness.ts";
import { adminOps } from "./admin.ts";
import { createInvitation } from "./auth.ts";
import type { OpContext } from "./types.ts";

let env: Env;
let admin: TestDevice;
let adminId: string;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
  adminId = (await admin.call("me")).data.user.id;
});

const tokenOf = (link: string) => link.split("/").pop()!;

async function invite(name: string, email: string, role: "superadmin" | "admin" | "mitarbeit") {
  const res = await admin.call("admin.users.invite", { name, email, role });
  expect(res).toMatchObject({ ok: true });
  return tokenOf(res.data.link);
}

/** Einladen, Passkey einrichten, Gerät freigeben, anmelden. */
async function addPerson(
  name: string,
  email: string,
  role: "superadmin" | "admin" | "mitarbeit",
  credentialId: string,
  deviceType: "singleDevice" | "multiDevice" = "singleDevice",
) {
  const dev = await new TestDevice(env).init();
  expect(await dev.register(await invite(name, email, role), credentialId, deviceType)).toMatchObject({ ok: true, data: { status: "pending" } });
  expect((await admin.call("admin.devices.setStatus", { deviceId: dev.id, status: "approved" })).ok).toBe(true);
  const login = await dev.login(credentialId, true, email);
  expect(login).toMatchObject({ ok: true, data: { status: "ok" } });
  return { dev, id: login.data.user.id as string };
}

async function list() {
  const res = await admin.call("admin.users.list");
  expect(res.ok).toBe(true);
  return res.data as {
    users: { id: string; email: string; role: string; active: boolean; devices: { approved: number; pending: number }; passkeys: number; lastLoginAt: string | null; lastLoginCountry: string | null; activeSessions: number }[];
    openInvitations: { id: string; name: string; email: string; role: string; expiresAt: string; createdAt: string }[];
  };
}

async function expireReauth() {
  await env.db.update(schema.sessions).set({ reauthAt: new Date(Date.now() - 31 * 60_000) });
}

describe("Kontenliste", () => {
  it("zeigt Geräte, Passkeys, letzte Anmeldung und Sitzungen pro Konto", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    // Zweites Gerät mit demselben Passkey: wartet auf Freigabe
    const second = await new TestDevice(env).init();
    expect(await second.login("cred-eva-000000000001")).toMatchObject({ ok: true, data: { status: "pending" } });
    await invite("Zoe", "zoe@example.org", "admin");

    const data = await list();
    const alex = data.users.find((u) => u.id === adminId)!;
    expect(alex).toMatchObject({ email: "alex@example.org", role: "superadmin", active: true, devices: { approved: 1, pending: 0 }, passkeys: 1, lastLoginCountry: "CH", activeSessions: 1 });
    expect(typeof alex.lastLoginAt).toBe("string");
    expect(data.users.find((u) => u.id === eva.id)).toMatchObject({ role: "mitarbeit", devices: { approved: 1, pending: 1 }, passkeys: 1, activeSessions: 1 });

    expect(data.openInvitations).toHaveLength(1);
    expect(data.openInvitations[0]).toMatchObject({ name: "Zoe", email: "zoe@example.org", role: "admin" });
    expect(Object.keys(data.openInvitations[0]!).sort()).toEqual(["createdAt", "email", "expiresAt", "id", "name", "role"]);
  });

  it("zeigt ein Konto im Detail, ohne Passkey-Kennungen", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    const res = await admin.call("admin.users.detail", { userId: eva.id });
    expect(res.ok).toBe(true);
    expect(res.data.user).toMatchObject({ name: "Eva", role: "mitarbeit", active: true });
    expect(res.data.devices).toHaveLength(1);
    expect(res.data.devices[0]).toMatchObject({ status: "approved", name: "Test-PC" });
    expect(res.data.passkeys).toEqual([expect.objectContaining({ deviceType: "singleDevice", blocked: false })]);
    expect(res.data.sessions).toHaveLength(1);
    const kinds = res.data.events.map((e: { kind: string }) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["login.ok", "invite.used", "device.approved"]));
    expect(res.data.events.find((e: { kind: string }) => e.kind === "device.approved").actor).toBe("Alex");
    expect(JSON.stringify(res.data)).not.toContain("cred-eva");
    expect(await admin.call("admin.users.detail", { userId: crypto.randomUUID() })).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("Einladungen", () => {
  it("lassen sich widerrufen; der Link gilt danach nicht mehr", async () => {
    const token = await invite("Zoe", "zoe@example.org", "mitarbeit");
    const dev = await new TestDevice(env).init();
    expect((await dev.call("invite.check", { token })).ok).toBe(true);
    expect((await dev.call("invite.registerOptions", { token })).ok).toBe(true);

    const id = (await list()).openInvitations.find((i) => i.email === "zoe@example.org")!.id;
    expect(await admin.call("admin.invitations.revoke", { id })).toMatchObject({ ok: true });

    expect(await dev.call("invite.complete", { token, response: { ok: true, id: "cred-zoe-000000000001" }, deviceName: "Test-PC" })).toMatchObject({ ok: false, code: "invitation_invalid" });
    const other = await new TestDevice(env).init();
    expect(await other.call("invite.check", { token })).toMatchObject({ ok: false, code: "invitation_invalid" });
    expect((await list()).openInvitations).toHaveLength(0);
    expect(await admin.call("admin.invitations.revoke", { id })).toMatchObject({ ok: false, code: "not_found" });

    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "invite.revoked"));
    expect(events).toHaveLength(1);
    expect(events[0]!.details).toMatchObject({ invitationId: id, role: "mitarbeit" });
    expect(await env.db.select().from(schema.users).where(eq(schema.users.email, "zoe@example.org"))).toHaveLength(0);
  });

  it("gibt pro Adresse nur einen gültigen Link und keinen für bestehende Konten", async () => {
    await invite("Zoe", "zoe@example.org", "mitarbeit");
    expect(await admin.call("admin.users.invite", { name: "Zoe", email: "Zoe@Example.org", role: "admin" })).toMatchObject({ ok: false, code: "invitation_exists" });
    const id = (await list()).openInvitations[0]!.id;
    await admin.call("admin.invitations.revoke", { id });
    await invite("Zoe", "zoe@example.org", "admin");
    expect(await admin.call("admin.users.invite", { name: "Alex", email: "alex@example.org", role: "admin" })).toMatchObject({ ok: false, code: "user_exists" });
  });

  it("verlangen für Änderungen eine frische Passkey-Bestätigung", async () => {
    await invite("Zoe", "zoe@example.org", "mitarbeit");
    const id = (await list()).openInvitations[0]!.id;
    await expireReauth();
    expect(await admin.call("admin.invitations.revoke", { id })).toMatchObject({ ok: false, code: "reauth_required" });
    expect(await admin.call("admin.users.detail", { userId: adminId })).toMatchObject({ ok: false, code: "reauth_required" });
    expect((await admin.reauth("cred-admin-0000000001")).ok).toBe(true);
    expect(await admin.call("admin.invitations.revoke", { id })).toMatchObject({ ok: true });
  });
});

describe("Rollen", () => {
  it("ändert die Rolle, beendet die Sitzungen der Person und protokolliert alt und neu", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    expect((await eva.dev.call("board.get")).ok).toBe(true);

    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "admin" })).toMatchObject({ ok: true, data: { changed: true } });
    expect(await eva.dev.call("board.get")).toMatchObject({ ok: false, code: "unauthorized" });
    expect((await list()).users.find((u) => u.id === eva.id)).toMatchObject({ role: "admin", activeSessions: 0 });

    const [event] = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "user.role_changed"));
    expect(event).toMatchObject({ severity: "warn", userId: adminId, details: { targetUser: eva.id, from: "mitarbeit", to: "admin" } });

    // Gleiche Rolle: nichts zu tun
    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "admin" })).toMatchObject({ ok: true, data: { changed: false } });
    expect(await admin.call("admin.users.setRole", { userId: crypto.randomUUID(), role: "admin" })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("lässt die eigene Rolle nicht ändern und schützt den letzten Superadmin", async () => {
    expect(await admin.call("admin.users.setRole", { userId: adminId, role: "admin" })).toMatchObject({ ok: false, code: "cannot_change_own_role" });
    expect(await admin.call("admin.users.setActive", { userId: adminId, active: false })).toMatchObject({ ok: false, code: "cannot_deactivate_self" });

    // Über die Schnittstelle zählt die handelnde Person immer selbst als aktiver Superadmin. Die Schutzregel
    // greift deshalb erst, wenn sie fehlt: direkt aufgerufen mit einer Person, die selbst nicht mitzählt.
    const ghost = { id: crypto.randomUUID(), name: "Niemand", email: "x@example.org", role: "superadmin", active: true, createdAt: new Date() };
    const ctx = { s: env.services, meta: { ip: null, country: null, userAgent: "" }, payload: { deviceId: "test" }, user: ghost } as unknown as OpContext;
    await expect(adminOps["admin.users.setRole"]!.run(ctx, { userId: adminId, role: "admin" })).rejects.toMatchObject({ code: "last_superadmin" });
    await expect(adminOps["admin.users.setActive"]!.run(ctx, { userId: adminId, active: false })).rejects.toMatchObject({ code: "last_superadmin" });
    const [alex] = await env.db.select().from(schema.users).where(eq(schema.users.id, adminId));
    expect(alex).toMatchObject({ role: "superadmin", active: true });

    // Mit zwei Superadmins darf der eine den anderen zurückstufen
    const eva = await addPerson("Eva", "eva@example.org", "superadmin", "cred-eva-000000000001");
    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "admin" })).toMatchObject({ ok: true, data: { changed: true } });
  });

  it("zählt offene Superadmin-Einladungen zur Grenze von zwei Superadmins", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    await invite("Zoe", "zoe@example.org", "superadmin");

    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "superadmin" })).toMatchObject({ ok: false, code: "max_two_superadmins" });
    expect(await admin.call("admin.users.invite", { name: "Zwei", email: "zwei@example.org", role: "superadmin" })).toMatchObject({ ok: false, code: "max_two_superadmins" });

    const id = (await list()).openInvitations.find((i) => i.email === "zoe@example.org")!.id;
    expect((await admin.call("admin.invitations.revoke", { id })).ok).toBe(true);
    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "superadmin" })).toMatchObject({ ok: true, data: { changed: true } });
    expect(await admin.call("admin.users.invite", { name: "Zwei", email: "zwei@example.org", role: "superadmin" })).toMatchObject({ ok: false, code: "max_two_superadmins" });

    // Wieder aktivieren zählt ebenso: Eva deaktiviert, Platz durch eine Einladung belegt
    expect((await admin.call("admin.users.setActive", { userId: eva.id, active: false })).ok).toBe(true);
    await invite("Zwei", "zwei@example.org", "superadmin");
    expect(await admin.call("admin.users.setActive", { userId: eva.id, active: true })).toMatchObject({ ok: false, code: "max_two_superadmins" });
    const zwei = (await list()).openInvitations.find((i) => i.email === "zwei@example.org")!.id;
    await admin.call("admin.invitations.revoke", { id: zwei });
    expect(await admin.call("admin.users.setActive", { userId: eva.id, active: true })).toMatchObject({ ok: true });
  });

  it("macht niemanden ohne gerätegebundenen Passkey zum Superadmin", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "admin", "cred-eva-000000000001", "multiDevice");
    expect(await admin.call("admin.users.setRole", { userId: eva.id, role: "superadmin" })).toMatchObject({ ok: false, code: "superadmin_needs_device_bound_passkey" });
    expect((await list()).users.find((u) => u.id === eva.id)?.role).toBe("admin");
  });
});

describe("Einladung einlösen", () => {
  it("wird abgewiesen, wenn es danach mehr als zwei aktive Superadmins gäbe", async () => {
    // Einladungen vom Server (invite:bootstrap) laufen an der Grenze beim Einladen vorbei; das Einlösen prüft erneut.
    const first = await createInvitation(env.db, { name: "Eva", email: "eva@example.org", role: "superadmin", createdBy: null, bootstrap: true });
    const second = await createInvitation(env.db, { name: "Zwei", email: "zwei@example.org", role: "superadmin", createdBy: null, bootstrap: true });
    expect(await (await new TestDevice(env).init()).register(first, "cred-eva-000000000001")).toMatchObject({ ok: true });
    expect(await (await new TestDevice(env).init()).register(second, "cred-zwei-00000000001")).toMatchObject({ ok: false, code: "max_two_superadmins" });
    expect(await env.db.select().from(schema.users).where(eq(schema.users.email, "zwei@example.org"))).toHaveLength(0);
    expect((await list()).users.filter((u) => u.role === "superadmin" && u.active)).toHaveLength(2);
  });
});

describe("Zugriff", () => {
  it("ist nur für Superadmins", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "admin", "cred-eva-000000000001");
    const invitationId = crypto.randomUUID();
    for (const [op, body] of [
      ["admin.users.list", {}],
      ["admin.users.detail", { userId: adminId }],
      ["admin.users.invite", { name: "X", email: "x@example.org", role: "superadmin" }],
      ["admin.users.setRole", { userId: eva.id, role: "superadmin" }],
      ["admin.users.setActive", { userId: adminId, active: false }],
      ["admin.invitations.revoke", { id: invitationId }],
    ] as const) {
      expect(await eva.dev.call(op, body)).toMatchObject({ ok: false, code: "forbidden" });
    }
    const [alex] = await env.db.select().from(schema.users).where(eq(schema.users.id, adminId));
    expect(alex).toMatchObject({ role: "superadmin", active: true });
  });
});

describe("Konto löschen", () => {
  it("entfernt Passkeys, sperrt Geräte, beendet Sitzungen und gibt die Adresse für eine neue Einladung frei", async () => {
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    expect((await eva.dev.call("board.get")).ok).toBe(true);

    expect(await admin.call("admin.users.delete", { userId: eva.id })).toMatchObject({ ok: true });
    expect((await list()).users.map((u) => u.id)).not.toContain(eva.id);

    // Die Zeile bleibt für Verlauf und Protokoll, aber ohne Zugang und ohne die echte Adresse
    const [row] = await env.db.select().from(schema.users).where(eq(schema.users.id, eva.id));
    expect(row).toMatchObject({ name: "Eva", active: false, email: `geloescht-${eva.id}@konto.invalid` });
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(await env.db.select().from(schema.passkeys).where(eq(schema.passkeys.userId, eva.id))).toHaveLength(0);
    expect((await env.db.select().from(schema.devices).where(eq(schema.devices.userId, eva.id))).map((d) => d.status)).toEqual(["blocked"]);
    const live = await env.db.select().from(schema.sessions).where(eq(schema.sessions.userId, eva.id));
    expect(live.every((s) => s.endedAt !== null)).toBe(true);

    // Der Browser des gelöschten Kontos soll neue Geräteschlüssel anlegen; anmelden geht nirgends mehr
    expect(await eva.dev.call("board.get")).toMatchObject({ ok: false, code: "device_retired" });
    expect(await eva.dev.call("invite.check", { token: "x".repeat(43) })).toMatchObject({ ok: false, code: "device_retired" });
    const other = await new TestDevice(env).init();
    expect((await other.login("cred-eva-000000000001", true, "eva@example.org")).ok).toBe(false);

    // Weitere Änderungen am gelöschten Konto gibt es nicht
    expect(await admin.call("admin.users.delete", { userId: eva.id })).toMatchObject({ ok: false, code: "not_found" });
    expect(await admin.call("admin.users.setActive", { userId: eva.id, active: true })).toMatchObject({ ok: false, code: "not_found" });
    expect(await admin.call("admin.users.detail", { userId: eva.id })).toMatchObject({ ok: false, code: "not_found" });

    // Dieselbe Adresse lässt sich neu einladen, auf einem neuen Gerät (neue Geräteschlüssel)
    const fresh = await new TestDevice(env).init();
    expect(await fresh.register(await invite("Eva", "eva@example.org", "mitarbeit"), "cred-eva-000000000002")).toMatchObject({ ok: true, data: { status: "pending" } });
    expect((await list()).users.filter((u) => u.email === "eva@example.org")).toHaveLength(1);

    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "user.deleted"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: adminId, details: { targetUser: eva.id, targetName: "Eva", role: "mitarbeit" } });

    // Das gesperrte Gerät lässt sich nicht wieder freigeben und erscheint nicht mehr in der Geräteliste
    expect(await admin.call("admin.devices.setStatus", { deviceId: eva.dev.id, status: "approved" })).toMatchObject({ ok: false, code: "not_found" });
    expect(((await admin.call("admin.devices.list")).data as { id: string }[]).map((d) => d.id)).not.toContain(eva.dev.id);
    expect((await env.db.select().from(schema.alerts)).some((a) => a.title === "Konto gelöscht")).toBe(true);
  });

  it("macht offene Einladungen ungültig, die das gelöschte Konto erstellt hat", async () => {
    const zoe = await addPerson("Zoe", "zoe@example.org", "superadmin", "cred-zoe-000000000001");
    await zoe.dev.reauth("cred-zoe-000000000001");
    const res = await zoe.dev.call("admin.users.invite", { name: "Mia", email: "mia@example.org", role: "admin" });
    expect(res.ok).toBe(true);
    expect(await admin.call("admin.users.delete", { userId: zoe.id })).toMatchObject({ ok: true });
    expect((await list()).openInvitations.map((i) => i.email)).not.toContain("mia@example.org");
    const dev = await new TestDevice(env).init();
    expect(await dev.call("invite.check", { token: tokenOf(res.data.link) })).toMatchObject({ ok: false, code: "invitation_invalid" });
  });

  it("verweigert das eigene Konto und verlangt eine frische Passkey-Bestätigung", async () => {
    expect(await admin.call("admin.users.delete", { userId: adminId })).toMatchObject({ ok: false, code: "cannot_delete_self" });
    const eva = await addPerson("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001");
    await expireReauth();
    expect(await admin.call("admin.users.delete", { userId: eva.id })).toMatchObject({ ok: false, code: "reauth_required" });
    const [row] = await env.db.select().from(schema.users).where(eq(schema.users.id, eva.id));
    expect(row).toMatchObject({ active: true, deletedAt: null });
  });
});
