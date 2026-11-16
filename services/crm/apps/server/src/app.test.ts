import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import {
  exportDevicePublicKey,
  generateDeviceKeyPair,
  generateServerKeyMaterial,
  importServerPrivateKey,
  importServerPublicKey,
  randomBytes,
  sealRequest,
  type RequestEnvelope,
} from "@crm/crypto";
import { approveDeviceOnServer, createInvitation } from "./ops/auth.ts";
import { loadConfig } from "./config.ts";
import { emailFor, setup, TestDevice, type Env } from "./testing/harness.ts";

/** Lässt das Fenster der letzten Passkey-Bestätigung ablaufen (wie nach 31 Minuten). */
async function expireReauth() {
  await env.db.update(schema.sessions).set({ reauthAt: new Date(Date.now() - 31 * 60_000) });
}

let env: Env;
let admin: TestDevice;

async function bootstrapAdmin() {
  const token = await createInvitation(env.db, { name: "Alex", email: "alex@example.org", role: "superadmin", createdBy: null, bootstrap: true });
  admin = await new TestDevice(env, "198.51.100.1").init();
  const reg = await admin.register(token, "cred-admin-0000000001");
  expect(reg).toMatchObject({ ok: true, data: { status: "pending", approval: "server" } });
  // Erstes Gerät: Freigabe auf dem Server mit dem Gerätecode vom Bildschirm
  await approveDeviceOnServer(env.db, env.services.securityLog, reg.data.fingerprint.toLowerCase());
  const login = await admin.login("cred-admin-0000000001");
  expect(login).toMatchObject({ ok: true, data: { status: "ok", user: { role: "superadmin" } } });
}

beforeEach(async () => {
  env = await setup();
  await bootstrapAdmin();
});

describe("Einrichtung und Anmeldung", () => {
  it("lässt den ersten Superadmin über die Einrichtungs-Einladung herein", async () => {
    const board = await admin.call("board.get");
    expect(board.ok).toBe(true);
    expect(board.data.stages).toHaveLength(10);
  });

  it("lässt das erste Gerät erst nach der Freigabe auf dem Server herein", async () => {
    const token = await createInvitation(env.db, { name: "Zweite", email: "zwei@example.org", role: "superadmin", createdBy: null, bootstrap: true });
    const dev = await new TestDevice(env).init();
    const reg = await dev.register(token, "cred-zwei-00000000001");
    expect(reg).toMatchObject({ ok: true, data: { status: "pending", approval: "server" } });
    // Wer nur den Link hat, kommt nicht herein
    expect(await dev.login("cred-zwei-00000000001")).toMatchObject({ ok: true, data: { status: "pending" } });
    expect(await dev.call("board.get")).toMatchObject({ ok: false, code: "unauthorized" });

    await expect(approveDeviceOnServer(env.db, env.services.securityLog, "0000-0000-0000-0000")).rejects.toThrow("Kein Gerät");
    await expect(approveDeviceOnServer(env.db, env.services.securityLog, "kein-code")).rejects.toThrow("Form");
    await approveDeviceOnServer(env.db, env.services.securityLog, reg.data.fingerprint);
    await expect(approveDeviceOnServer(env.db, env.services.securityLog, reg.data.fingerprint)).rejects.toThrow("wartet nicht");

    expect(await dev.login("cred-zwei-00000000001")).toMatchObject({ ok: true, data: { status: "ok", user: { role: "superadmin" } } });
    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "device.approved"));
    expect(events.some((e) => (e.details as { via?: string; fingerprint?: string }).via === "server" && (e.details as { fingerprint?: string }).fingerprint === reg.data.fingerprint)).toBe(true);
  });

  it("erlaubt die sofortige Freigabe des ersten Geräts nicht im Betrieb", () => {
    const base = { DATABASE_URL: "x", SERVER_KEYS_FILE: "x", FIELD_KEY_FILE: "x", ORIGIN: "https://crm.test", RP_ID: "crm.test" };
    expect(() => loadConfig({ ...base, NODE_ENV: "production", BOOTSTRAP_APPROVAL: "auto" })).toThrow("nicht erlaubt");
    expect(loadConfig({ ...base, NODE_ENV: "production" }).BOOTSTRAP_APPROVAL).toBe("ssh");
  });

  it("lehnt einen synchronisierten Passkey für Superadmins ab", async () => {
    const token = await createInvitation(env.db, { name: "Zweite", email: "zwei@example.org", role: "superadmin", createdBy: null, bootstrap: true });
    const dev = await new TestDevice(env).init();
    expect(await dev.register(token, "cred-sync-00000000001", "multiDevice")).toMatchObject({ ok: false, code: "passkey_must_be_device_bound" });
  });

  it("verwendet eine Einladung nur einmal", async () => {
    const token = await createInvitation(env.db, { name: "Eva", email: "eva@example.org", role: "mitarbeit", createdBy: null });
    const dev = await new TestDevice(env).init();
    await dev.register(token, "cred-eva-000000000001");
    const other = await new TestDevice(env).init();
    expect(await other.call("invite.check", { token })).toMatchObject({ ok: false, code: "invitation_invalid" });
  });
});

describe("Geräte-Freigabe", () => {
  it("braucht für neue Geräte die Freigabe durch den Superadmin, mit erneuter Bestätigung", async () => {
    // Einladung erstellen: Direkt nach der Anmeldung gilt sie als Bestätigung; nach Ablauf des Fensters nicht mehr.
    await expireReauth();
    expect(await admin.call("admin.users.invite", { name: "Eva", email: "eva@example.org", role: "mitarbeit" })).toMatchObject({ code: "reauth_required" });
    expect((await admin.reauth("cred-admin-0000000001")).ok).toBe(true);
    const invite = await admin.call("admin.users.invite", { name: "Eva", email: "eva@example.org", role: "mitarbeit" });
    expect(invite.ok).toBe(true);
    const token = String(invite.data.link).split("/").pop()!;

    const eva = await new TestDevice(env).init();
    expect(await eva.register(token, "cred-eva-000000000001")).toMatchObject({ ok: true, data: { status: "pending" } });
    expect(await eva.login("cred-eva-000000000001")).toMatchObject({ ok: true, data: { status: "pending" } });
    expect(await eva.call("board.get")).toMatchObject({ ok: false, code: "unauthorized" });

    const devices = await admin.call("admin.devices.list");
    const pending = devices.data.find((d: any) => d.id === eva.id);
    expect(pending.status).toBe("pending");
    expect(pending.fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect((await admin.call("admin.devices.setStatus", { deviceId: eva.id, status: "approved" })).ok).toBe(true);

    expect(await eva.login("cred-eva-000000000001")).toMatchObject({ ok: true, data: { status: "ok" } });
    expect((await eva.call("board.get")).ok).toBe(true);
    // Mitarbeit erreicht keine Superadmin-Funktion
    expect(await eva.call("admin.overview")).toMatchObject({ ok: false, code: "forbidden" });

    // Sperren beendet die Sitzung sofort
    expect((await admin.call("admin.devices.setStatus", { deviceId: eva.id, status: "blocked" })).ok).toBe(true);
    expect(await eva.call("board.get")).toMatchObject({ ok: false, code: "device_blocked" });
  });

  it("nützt ein gestohlener Passkey auf einem fremden Gerät nichts", async () => {
    const thief = await new TestDevice(env, "192.0.2.66").init();
    // Passkey des Superadmins auf einem neuen Gerät: Gerät bleibt in Freigabe
    expect(await thief.login("cred-admin-0000000001")).toMatchObject({ ok: true, data: { status: "pending" } });
    expect(await thief.call("board.get")).toMatchObject({ ok: false, code: "unauthorized" });
    const alerts = await env.db.select().from(schema.alerts);
    expect(alerts.some((a) => a.title.includes("Neues Gerät"))).toBe(true);
  });
});

describe("Angriffsversuche", () => {
  it("weist wiederholte Umschläge ab", async () => {
    const sealed = await admin.seal("board.get");
    expect((await admin.post(sealed.envelope)).statusCode).toBe(200);
    expect((await admin.post(sealed.envelope)).statusCode).toBe(400);
    const replays = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "envelope.replay"));
    expect(replays).toHaveLength(1);
  });

  it("weist eine fremde Signatur für ein bekanntes Gerät ab", async () => {
    const other = await generateDeviceKeyPair();
    const sealed = await admin.seal("board.get", {}, other.privateKey);
    expect((await admin.post(sealed.envelope)).statusCode).toBe(400);
  });

  it("weist unverschlüsselte und kaputte Anfragen ab", async () => {
    const res = await env.app.inject({ method: "POST", url: "/api/v1/e", payload: { op: "board.get" } });
    expect(res.statusCode).toBe(400);
  });

  it("lässt ohne gültige Sitzung nichts zu", async () => {
    const dev = await new TestDevice(env).init();
    dev.sessionId = "A".repeat(43);
    expect(await dev.call("board.get")).toMatchObject({ ok: false, code: "unauthorized" });
  });

  it("bremst nach fünf fehlgeschlagenen Anmeldungen", async () => {
    const attacker = await new TestDevice(env, "192.0.2.99").init();
    for (let i = 0; i < 5; i++) expect(await attacker.login("cred-admin-0000000001", false)).toMatchObject({ code: "login_failed" });
    expect(await attacker.login("cred-admin-0000000001", true)).toMatchObject({ code: "rate_limited" });
  });

  it("protokolliert Suchen nach typischen Angriffsadressen", async () => {
    const res = await env.app.inject({ method: "GET", url: "/wp-login.php", headers: { "cf-connecting-ip": "192.0.2.5" } });
    expect(res.statusCode).toBe(404);
    const scans = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "scan.path"));
    expect(scans).toHaveLength(1);
  });
});

describe("Board", () => {
  it("speichert heikle Felder verschlüsselt und protokolliert das Öffnen", async () => {
    const created = await admin.call("deal.create", { name: "Anna Test", email: "anna@example.org", phone: "+41 79 000 00 00", concern: "Vertrauliches Anliegen" });
    expect(created.ok).toBe(true);
    const raw = await env.pg.query<{ c: string }>("SELECT concat(d.concern_enc::text, c.phone_enc::text) AS c FROM deals d JOIN contacts c ON c.id = d.contact_id");
    expect(raw.rows[0]!.c).not.toContain(Buffer.from("Vertrauliches").toString("hex"));

    const deal = await admin.call("deal.get", { id: created.data.id });
    expect(deal.data).toMatchObject({ name: "Anna Test", phone: "+41 79 000 00 00", concern: "Vertrauliches Anliegen" });
    const access = await env.db.select().from(schema.accessLog);
    expect(access).toHaveLength(1);

    const note = await admin.call("deal.addNote", { id: created.data.id, body: "Erstgespräch gut" });
    expect(note.ok).toBe(true);
    expect((await admin.call("deal.get", { id: created.data.id })).data.notes[0].body).toBe("Erstgespräch gut");
  });

  it("verschiebt Karten und erkennt gleichzeitige Änderungen", async () => {
    const a = (await admin.call("deal.create", { name: "A" })).data.id;
    const board = await admin.call("board.get");
    const target = board.data.stages[1].id;
    const card = board.data.deals.find((d: any) => d.id === a);
    const moved = await admin.call("deal.move", { id: a, version: card.version, toStageId: target });
    expect(moved.ok).toBe(true);
    expect(moved.data.version).toBe(card.version + 1);
    // Zweite Bewegung mit veralteter Version
    expect((await admin.call("deal.move", { id: a, version: card.version, toStageId: target })).data).toMatchObject({ conflict: true });
    const history = (await admin.call("deal.get", { id: a })).data.history;
    expect(history.map((h: any) => h.kind)).toEqual(["angelegt", "verschoben"]);
  });

  it("weist ungültige Eingaben ab", async () => {
    expect(await admin.call("deal.create", { name: "" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("deal.create", { name: "x", unbekannt: 1 })).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("Sicherheitsprotokoll", () => {
  it("ist verkettet, prüfbar und nicht änderbar", async () => {
    // Die Datenbank ordnet JSON-Schlüssel um; die Prüfsumme darf davon nicht abhängen.
    await env.services.securityLog.record({ kind: "test.reihenfolge", severity: "info", details: { zeta: 1, targetDevice: "a", via: "x", inner: { b: 2, a: [1, { y: 1, x: 2 }] } } });
    await admin.reauth("cred-admin-0000000001");
    const chain = await admin.call("admin.chain.verify");
    expect(chain.data.ok).toBe(true);
    expect(chain.data.checked).toBeGreaterThan(3);
    await expect(env.pg.query("UPDATE security_events SET kind = 'gefaelscht'")).rejects.toThrow(/nur ergänzbar/);
    const overview = await admin.call("admin.overview");
    expect(overview.data.loginsOk24h).toBeGreaterThanOrEqual(1);
  });
});

describe("Anmeldung als Bestätigung", () => {
  it("fragt direkt nach der Anmeldung nicht noch einmal nach dem Passkey", async () => {
    expect((await admin.call("admin.overview")).ok).toBe(true);
    expect((await admin.call("admin.settings.update", { section: "general", values: { staleDays: 30 } })).ok).toBe(true);
  });
});

describe("Einstellungen", () => {
  it("verlangen eine erneute Bestätigung und sind nur für Superadmins", async () => {
    // Direkt nach der Anmeldung keine zweite Abfrage …
    expect((await admin.call("admin.settings.get")).ok).toBe(true);
    // … nach Ablauf des Fensters schon
    await expireReauth();
    expect(await admin.call("admin.settings.get")).toMatchObject({ ok: false, code: "reauth_required" });
    const token = await createInvitation(env.db, { name: "Eva", email: "eva@example.org", role: "mitarbeit", createdBy: null });
    const eva = await new TestDevice(env).init();
    await eva.register(token, "cred-eva-000000000002");
    expect(await eva.call("admin.settings.get")).toMatchObject({ ok: false });
  });

  it("speichern Zugangsdaten nur verschlüsselt und geben sie nie zurück", async () => {
    expect((await admin.reauth("cred-admin-0000000001")).ok).toBe(true);
    const save = await admin.call("admin.settings.update", {
      section: "imap",
      values: { enabled: true, host: "imap.example.org", port: 993, user: "lese@example.org", inboxFolder: "INBOX", sentFolder: "Gesendet" },
      secrets: { password: "Geheim-Passwort-123" },
    });
    expect(save).toMatchObject({ ok: true, data: { secretsSet: ["password"] } });

    const view = await admin.call("admin.settings.get");
    expect(view.data.sections.imap.values).toMatchObject({ host: "imap.example.org", user: "lese@example.org", port: 993 });
    expect(view.data.sections.imap.secrets.password).toMatchObject({ set: true, updatedBy: "Alex" });
    expect(JSON.stringify(view)).not.toContain("Geheim-Passwort-123");

    const [row] = await env.db.select().from(schema.settingSecrets).where(eq(schema.settingSecrets.name, "imap.password"));
    expect(new TextDecoder().decode(row!.valueEnc)).not.toContain("Geheim-Passwort-123");

    // Protokoll ohne Wert, dazu eine Warnung
    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "settings.secret_changed"));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.details)).not.toContain("Geheim");
    const alerts = await env.db.select().from(schema.alerts);
    expect(alerts.some((a) => a.title.includes("Zugangsdaten"))).toBe(true);

    // Alle Warnungen auf einmal erledigen
    expect(await admin.call("admin.alerts.resolveAll")).toMatchObject({ ok: true });
    expect((await env.db.select().from(schema.alerts)).every((a) => a.status === "erledigt")).toBe(true);

    // Löschen mit null
    const cleared = await admin.call("admin.settings.update", { section: "imap", values: view.data.sections.imap.values, secrets: { password: null } });
    expect(cleared).toMatchObject({ ok: true, data: { secretsCleared: ["password"] } });
    expect((await admin.call("admin.settings.get")).data.sections.imap.secrets.password).toEqual({ set: false });

    // Anderer Server ohne neues Passwort: das gespeicherte Passwort wird verworfen
    await admin.call("admin.settings.update", { section: "imap", values: view.data.sections.imap.values, secrets: { password: "Neu-Passwort-456" } });
    const moved = await admin.call("admin.settings.update", { section: "imap", values: { ...view.data.sections.imap.values, host: "anderer.example.org" }, secrets: {} });
    expect(moved).toMatchObject({ ok: true, data: { secretsCleared: ["password"] } });
    expect((await admin.call("admin.settings.get")).data.sections.imap.secrets.password).toEqual({ set: false });
  });

  it("prüfen Eingaben und lehnen unbekannte Zugangsangaben ab", async () => {
    await admin.reauth("cred-admin-0000000001");
    expect(await admin.call("admin.settings.update", { section: "imap", values: { host: "kein host" } })).toMatchObject({ ok: false, code: "settings_invalid" });
    expect(await admin.call("admin.settings.update", { section: "imap", values: {}, secrets: { token: "x" } })).toMatchObject({ ok: false, code: "settings_invalid" });
    expect(await admin.call("admin.settings.update", { section: "general", values: { staleDays: 2 } })).toMatchObject({ ok: false, code: "settings_invalid" });
    expect(await admin.call("admin.settings.update", { section: "smtp", values: { recipients: "a@example.org, kaputt" } })).toMatchObject({ ok: false, code: "settings_invalid" });
  });

  it("geben die Frist für Karten ohne nächsten Schritt an das Board weiter", async () => {
    expect((await admin.call("board.get")).data.settings.staleDays).toBe(30);
    await admin.reauth("cred-admin-0000000001");
    await admin.call("admin.settings.update", { section: "general", values: { staleDays: 21 } });
    expect((await admin.call("board.get")).data.settings.staleDays).toBe(21);
  });

  it("testen Verbindungen nur mit vollständigen Angaben", async () => {
    await admin.reauth("cred-admin-0000000001");
    const r = await admin.call("admin.settings.test", { section: "calendly" });
    expect(r).toMatchObject({ ok: true, data: { ok: false } });
    expect(r.data.message).toContain("Zugangsschlüssel");
    const view = await admin.call("admin.settings.get");
    expect(view.data.sections.calendly.lastTest).toMatchObject({ ok: false });
  });
});

describe("Schutz der Verbindungstests", () => {
  it("erkennt interne Adressen", async () => {
    const { isPrivateAddress } = await import("./settings/connections.ts");
    for (const ip of ["10.1.2.3", "127.0.0.1", "172.20.0.5", "192.168.1.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "2001:4860:4860::8888", "2606:4700::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe("Anmeldung mit E-Mail-Adresse", () => {
  it("bietet nur die Passkeys des Kontos an und verrät unbekannte Adressen nicht", async () => {
    const dev = await new TestDevice(env).init();
    const known = await dev.call("auth.loginOptions", { email: "Alex@Example.org " });
    expect(known.data.options.allowCredentials).toEqual([{ id: "cred-admin-0000000001" }]);

    const unknown1 = await dev.call("auth.loginOptions", { email: "niemand@example.org" });
    const unknown2 = await dev.call("auth.loginOptions", { email: "niemand@example.org" });
    expect(unknown1.data.options.allowCredentials).toHaveLength(1);
    expect(unknown1.data.options.allowCredentials[0].id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // stets dieselbe erfundene Kennung, damit sich unbekannte Adressen nicht durch Wechsel verraten
    expect(unknown2.data.options.allowCredentials).toEqual(unknown1.data.options.allowCredentials);
    expect(Object.keys(unknown1.data.options).sort()).toEqual(Object.keys(known.data.options).sort());

    expect(await dev.call("auth.login", { response: { ok: true, id: unknown1.data.options.allowCredentials[0].id } })).toMatchObject({ ok: false, code: "login_failed" });
  });

  it("lehnt den Passkey eines anderen Kontos ab", async () => {
    const token = await createInvitation(env.db, { name: "Eva", email: "eva@example.org", role: "mitarbeit", createdBy: null });
    const eva = await new TestDevice(env).init();
    await eva.register(token, "cred-eva-000000000003");
    // Adresse von Eva, aber Passkey des Superadmins
    expect(await eva.login("cred-admin-0000000001", true, "eva@example.org")).toMatchObject({ ok: false, code: "login_failed" });
    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "login.failed"));
    expect(events.some((e) => JSON.stringify(e.details).includes("passkey_anderes_konto"))).toBe(true);
  });

  it("verlangt eine gültige Adresse", async () => {
    const dev = await new TestDevice(env).init();
    expect(await dev.call("auth.loginOptions", { email: "keine-adresse" })).toMatchObject({ ok: false });
    expect(await dev.call("auth.loginOptions", {})).toMatchObject({ ok: false });
  });
});

describe("Bexio-Verbindung (OAuth, nur lesend)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("startet die Anmeldung nur mit gespeicherten App-Zugangsdaten und nur lesenden Berechtigungen", async () => {
    await admin.reauth("cred-admin-0000000001");
    expect(await admin.call("admin.bexio.authStart")).toMatchObject({ ok: false, code: "settings_invalid" });
    await admin.call("admin.settings.update", { section: "bexio", values: { enabled: true, clientId: "app-123" }, secrets: { clientSecret: "geheimes-secret" } });
    const r = await admin.call("admin.bexio.authStart");
    expect(r.ok).toBe(true);
    const url = new URL(r.data.url);
    expect(url.origin + url.pathname).toBe("https://auth.bexio.com/realms/bexio/protocol/openid-connect/auth");
    expect(url.searchParams.get("client_id")).toBe("app-123");
    expect(url.searchParams.get("redirect_uri")).toBe("https://crm.test/crm/api/v1/bexio/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")!.split(" ").filter((s) => /edit/.test(s))).toEqual([]);
    expect(url.toString()).not.toContain("geheimes-secret");
  });

  it("speichert die Tokens verschlüsselt, gibt sie nie heraus und trennt bei neuen App-Daten", async () => {
    await admin.reauth("cred-admin-0000000001");
    await admin.call("admin.settings.update", { section: "bexio", values: { enabled: true, clientId: "app-123" }, secrets: { clientSecret: "geheimes-secret" } });
    // Ohne laufende Anmeldung gibt es die Rückleitung nicht (wie eine unbekannte Adresse)
    expect((await env.app.inject({ method: "GET", url: "/api/v1/bexio/callback?state=x&code=y" })).statusCode).toBe(404);
    const state = new URL((await admin.call("admin.bexio.authStart")).data.url).searchParams.get("state")!;
    const cookie = admin.lastSetCookie!;
    expect(cookie).toMatch(/^crm_bexio=[A-Za-z0-9_-]{43}; Path=\/crm\/api\/v1\/bexio\/callback; Max-Age=60; HttpOnly; Secure; SameSite=Lax$/);
    const binding = cookie.split(";")[0]!;

    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ access_token: "zugang-AAA", refresh_token: "erneuern-BBB", expires_in: 300, scope: "openid offline_access kb_invoice_show" }), { status: 200 });
    });
    const bad = await env.app.inject({ method: "GET", url: "/api/v1/bexio/callback?state=falsch&code=x" });
    expect(bad.statusCode).toBe(400);
    // richtiger state, aber anderer Browser (ohne Bindungs-Cookie): abgelehnt, state verbraucht
    const state2 = new URL((await admin.call("admin.bexio.authStart")).data.url).searchParams.get("state")!;
    expect((await env.app.inject({ method: "GET", url: `/api/v1/bexio/callback?state=${state2}&code=x` })).statusCode).toBe(400);
    const ok = await env.app.inject({ method: "GET", url: `/api/v1/bexio/callback?state=${state}&code=einmal-code`, headers: { cookie: binding } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("Mit Bexio verbunden");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://auth.bexio.com/realms/bexio/protocol/openid-connect/token");
    expect(calls[0]!.body).toContain("code_verifier=");
    // derselbe state ein zweites Mal: keine Anmeldung mehr offen, die Adresse gibt es nicht mehr
    expect((await env.app.inject({ method: "GET", url: `/api/v1/bexio/callback?state=${state}&code=einmal-code`, headers: { cookie: binding } })).statusCode).toBe(404);

    const view = await admin.call("admin.settings.get");
    expect(view.data.sections.bexio.connection).toMatchObject({ connected: true, by: "Alex" });
    expect(JSON.stringify(view)).not.toMatch(/zugang-AAA|erneuern-BBB|geheimes-secret/);
    const [row] = await env.db.select().from(schema.settingSecrets).where(eq(schema.settingSecrets.name, "bexio.refreshToken"));
    expect(new TextDecoder().decode(row!.valueEnc)).not.toContain("erneuern-BBB");

    await admin.call("admin.settings.update", { section: "bexio", values: { enabled: true, clientId: "andere-app" } });
    expect((await admin.call("admin.settings.get")).data.sections.bexio.connection).toEqual({ connected: false });
  });
});
