/**
 * Sicherheitszentrale: Kennzahlen, Verbindungsprotokoll, Detailansicht einer IP-Adresse, Suche im
 * Sicherheitsprotokoll. Antwortformen, Filter, seitenweises Blättern, nur für Superadmins.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { and, count, eq, gte, isNull } from "drizzle-orm";
import { schema } from "@crm/db";
import { approveDeviceOnServer, createInvitation } from "./auth.ts";
import { markRun, setState } from "../sync/state.ts";
import { CONNECTION_SOURCE } from "../security/connections.ts";
import { HOST_SOURCE } from "../security/hostAudit.ts";
import { updateSection } from "../settings/store.ts";
import { bucketStarts, startOfZurichDay } from "./security.ts";
import { bootstrapSuperadmin, setup, TestDevice, type Env } from "../testing/harness.ts";

const ADMIN_IP = "198.51.100.1";
const SCANNER = "192.0.2.66";
const MIN = 60_000;
const DAY = 86_400_000;

let env: Env;
let admin: TestDevice;
let eva: TestDevice;
let zwei: TestDevice;
let alexId: string;
const now = Date.now();

async function createUser(name: string, email: string, role: "admin" | "mitarbeit", credentialId: string, ip: string) {
  const token = await createInvitation(env.db, { name, email, role, createdBy: null });
  const dev = await new TestDevice(env, ip).init();
  const reg = await dev.register(token, credentialId);
  expect(reg).toMatchObject({ ok: true, data: { status: "pending" } });
  await approveDeviceOnServer(env.db, env.services.securityLog, reg.data.fingerprint);
  expect(await dev.login(credentialId)).toMatchObject({ ok: true, data: { status: "ok" } });
  return dev;
}

type Conn = typeof schema.connections.$inferInsert;
function conn(ago: number, o: Partial<Conn> = {}): Conn {
  return { at: new Date(now - ago), method: "GET", host: "crm.test", path: "/", status: 200, bytes: 100, durationMs: 5, country: "CH", userAgent: "UA-A", cfRay: null, ...o };
}

beforeAll(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env, "cred-admin-0000000001", ADMIN_IP);
  eva = await createUser("Eva", "eva@example.org", "mitarbeit", "cred-eva-000000000001", "203.0.113.50");
  zwei = await createUser("Zwei", "zwei@example.org", "admin", "cred-zwei-00000000001", "203.0.113.51");
  alexId = (await env.db.select().from(schema.users).where(eq(schema.users.email, "alex@example.org")))[0]!.id;

  // Verbindungen in zeitlicher Reihenfolge (Kennung wächst mit der Zeit wie bei der Übernahme)
  const rows: Conn[] = [
    conn(100 * DAY, { ip: "203.0.113.30" }),
    conn(20 * DAY, { ip: "203.0.113.30" }),
    conn(3 * DAY, { ip: "203.0.113.30", userAgent: "UA-B" }),
    conn(3 * DAY - MIN, { ip: "203.0.113.30", userAgent: "UA-B" }),
    ...[0, 1, 2].map((i) => conn(60 * MIN - i * 1000, { ip: "203.0.113.20", country: "US", method: "POST", path: "/api/v1/e", status: 500 })),
    ...Array.from({ length: 30 }, (_, i) => conn((40 - i) * MIN, { ip: SCANNER, country: "NL", path: "/wp-login.php", status: 404, userAgent: "sqlmap/1.8" })),
    conn(6 * MIN, { ip: ADMIN_IP, method: "POST", path: "/api/v1/e" }),
    conn(5 * MIN, { ip: SCANNER, country: "NL" }),
    conn(4 * MIN, { ip: SCANNER, country: "DE" }),
    conn(4 * MIN - 1000, { ip: ADMIN_IP, method: "POST", path: "/api/v1/e" }),
    conn(3 * MIN, { ip: null, country: null, userAgent: null }),
    conn(2 * MIN, { ip: ADMIN_IP, method: "POST", path: "/api/v1/e", status: 429 }),
    ...[0, 1, 2].map((i) => conn(MIN - i * 1000, { ip: ADMIN_IP, method: "POST", path: "/api/v1/e", cfRay: `ray-${i}` })),
  ];
  await env.db.insert(schema.connections).values(rows);
  for (let i = 0; i < 2; i++) await env.services.securityLog.record({ kind: "login.failed", severity: "warn", ip: SCANNER, country: "NL", details: { reason: "unbekannt" } });
});

describe("admin.security.stats", () => {
  it("liefert Kennzahlen, Verlauf, häufigste Adressen, Länder und Pfade für 24 Stunden", async () => {
    const res = await admin.call("admin.security.stats", { range: "24h" });
    expect(res.ok).toBe(true);
    const d = res.data;
    expect(d.range).toBe("24h");
    expect(d.bucket).toBe("hour");
    expect(Date.parse(d.to) - Date.parse(d.from)).toBe(24 * 3600_000);

    const [{ value: loginsOk } = { value: 0 }] = await env.db.select({ value: count() }).from(schema.securityEvents).where(eq(schema.securityEvents.kind, "login.ok"));
    const [{ value: openAlerts } = { value: 0 }] = await env.db.select({ value: count() }).from(schema.alerts).where(eq(schema.alerts.status, "offen"));
    const [{ value: activeSessions } = { value: 0 }] = await env.db
      .select({ value: count() })
      .from(schema.sessions)
      .where(and(isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, new Date())));
    expect(d.totals).toEqual({
      requests: 42,
      uniqueIps: 3,
      countries: 4,
      rejected: 34,
      rateLimited: 1,
      serverErrors: 3,
      loginsOk,
      loginsFailed: 2,
      openAlerts,
      activeSessions,
      pendingDevices: 0,
    });
    expect(loginsOk).toBeGreaterThanOrEqual(3);
    expect(activeSessions).toBeGreaterThanOrEqual(3);

    // Jede Stunde, mit Nullen aufgefüllt, älteste zuerst
    expect(d.series).toHaveLength(25);
    expect(d.series.reduce((a: number, b: { requests: number }) => a + b.requests, 0)).toBe(42);
    expect(d.series.reduce((a: number, b: { rejected: number }) => a + b.rejected, 0)).toBe(34);
    for (const [i, p] of d.series.entries()) {
      expect(Date.parse(p.at) % 3600_000).toBe(0);
      if (i) expect(Date.parse(p.at) - Date.parse(d.series[i - 1].at)).toBe(3600_000);
      expect(Object.keys(p).sort()).toEqual(["at", "rejected", "requests", "uniqueIps"]);
    }
    expect(Date.parse(d.series[0].at)).toBeLessThanOrEqual(Date.parse(d.from));
    expect(Date.parse(d.series.at(-1).at)).toBeLessThanOrEqual(Date.parse(d.to));
    expect(d.series.filter((p: { requests: number }) => p.requests === 0).length).toBeGreaterThan(20);

    expect(d.topIps.map((r: { ip: string }) => r.ip)).toEqual([SCANNER, ADMIN_IP, "203.0.113.20"]);
    expect(d.topIps[0]).toEqual({
      ip: SCANNER,
      country: "DE", // Land der letzten Anfrage
      requests: 32,
      rejected: 30,
      loginsFailed: 2,
      lastSeen: new Date(now - 4 * MIN).toISOString(),
      users: [],
    });
    expect(d.topIps[1]).toMatchObject({ ip: ADMIN_IP, country: "CH", requests: 6, rejected: 1, loginsFailed: 0, users: ["Alex"] });

    expect(d.topCountries).toEqual([
      { country: "NL", requests: 31, uniqueIps: 1 },
      { country: "CH", requests: 6, uniqueIps: 1 },
      { country: "US", requests: 3, uniqueIps: 1 },
      { country: "DE", requests: 1, uniqueIps: 1 },
      { country: null, requests: 1, uniqueIps: 0 },
    ]);
    expect(d.topPaths).toEqual([
      { path: "/wp-login.php", requests: 30, rejected: 30 },
      { path: "/api/v1/e", requests: 9, rejected: 4 },
      { path: "/", requests: 3, rejected: 0 },
    ]);

    // Letzte Warnungen: nur echte Warnungen (alerts) mit Grund und Einzelheiten, keine blossen Protokollzeilen
    expect(d.recent.length).toBeLessThanOrEqual(15);
    for (const r of d.recent) {
      expect(Object.keys(r).sort()).toEqual(["country", "createdAt", "facts", "id", "ip", "kind", "severity", "status", "title", "user", "why"]);
      expect(r.why.length).toBeGreaterThan(0);
    }
    expect(d.recent.map((r: { id: number }) => r.id)).toEqual([...d.recent.map((r: { id: number }) => r.id)].sort((a, b) => b - a));
    expect(d.recent.some((r: { kind: string }) => r.kind === "login.failed")).toBe(false);

    expect(d.ingest).toEqual({ enabled: false, lastLineAt: null, lastRunAt: null, lastError: null, retentionDays: 90 });
  });

  it("fasst 7 Tage in Stunden und 30 Tage in Tagen (Mitternacht Schweizer Zeit) zusammen", async () => {
    const week = (await admin.call("admin.security.stats", { range: "7d" })).data;
    expect(week.bucket).toBe("hour");
    expect(week.series).toHaveLength(169);
    expect(week.totals.requests).toBe(44);
    expect(week.series.reduce((a: number, b: { requests: number }) => a + b.requests, 0)).toBe(44);

    const month = (await admin.call("admin.security.stats", { range: "30d" })).data;
    expect(month.bucket).toBe("day");
    // 31 Kalendertage (30, wenn die Zeitumstellung genau dazwischen den Tag verschiebt)
    expect(month.series).toHaveLength(bucketStarts(new Date(month.from), new Date(month.to), "day").length);
    expect([30, 31]).toContain(month.series.length);
    expect(month.totals.requests).toBe(45);
    expect(month.series.reduce((a: number, b: { requests: number }) => a + b.requests, 0)).toBe(45);
    const clock = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    for (const p of month.series) expect(clock.format(new Date(p.at))).toBe("00:00");
  });

  it("zeigt den Zustand der Übernahme", async () => {
    await setState(env, CONNECTION_SOURCE, { ino: "1", offset: 10, skip: false, lastLineAt: "2026-11-25T09:00:00.000Z" });
    await markRun(env, CONNECTION_SOURCE, { ok: false, error: "Keine Leseberechtigung für das Zugriffsprotokoll" });
    const config = env.services.config as { CONNECTION_LOG_DIR?: string };
    config.CONNECTION_LOG_DIR = "/run/crm-logs";
    try {
      const { ingest } = (await admin.call("admin.security.stats", { range: "24h" })).data;
      expect(ingest).toMatchObject({ enabled: true, lastLineAt: "2026-11-25T09:00:00.000Z", lastError: "Keine Leseberechtigung für das Zugriffsprotokoll", retentionDays: 90 });
      expect(Date.parse(ingest.lastRunAt)).toBeGreaterThan(now - MIN);
    } finally {
      delete config.CONNECTION_LOG_DIR;
    }
  });

  it("zeigt den Zustand der Server-Überwachung", async () => {
    const before = (await admin.call("admin.security.stats", { range: "24h" })).data;
    expect(before.host).toEqual({ enabled: false, lastHeartbeatAt: null, lastEventAt: null, lastError: null });

    await setState(env, HOST_SOURCE, { ino: "7", offset: 99, skip: false, lastHeartbeatAt: "2026-11-25T09:00:00.000Z", lastEventAt: "2026-11-25T08:59:30.000Z", silentSince: null, skipped: 0 });
    await markRun(env, HOST_SOURCE, { ok: false, error: "Keine Leseberechtigung für die Ereignisdatei der Server-Überwachung" });
    const config = env.services.config as { HOST_AUDIT_DIR?: string };
    config.HOST_AUDIT_DIR = "/run/crm-audit";
    try {
      const { host, ingest } = (await admin.call("admin.security.stats", { range: "24h" })).data;
      expect(host).toEqual({
        enabled: true,
        lastHeartbeatAt: "2026-11-25T09:00:00.000Z",
        lastEventAt: "2026-11-25T08:59:30.000Z",
        lastError: "Keine Leseberechtigung für die Ereignisdatei der Server-Überwachung",
      });
      expect(ingest.enabled).toBe(false); // unabhängig vom Verbindungsprotokoll
    } finally {
      delete config.HOST_AUDIT_DIR;
    }
  });

  it("zeigt den Zustand der Mail-Warnungen", async () => {
    // In Tests laufen keine Mail-Warnungen (Notifier ohne Zustand): aus
    expect((await admin.call("admin.security.stats", { range: "24h" })).data.mail).toEqual({ enabled: false, lastSentAt: null, lastError: null });

    const status = vi.spyOn(env.services.securityLog, "notifierStatus").mockReturnValue({ enabled: true, lastSentAt: "2026-11-25T09:05:00.000Z", lastError: "Der Mailserver antwortet nicht." });
    try {
      // Mail-Warnungen laufen, aber der Mailversand ist nicht eingerichtet: aus
      expect((await admin.call("admin.security.stats", { range: "24h" })).data.mail).toEqual({ enabled: false, lastSentAt: "2026-11-25T09:05:00.000Z", lastError: "Der Mailserver antwortet nicht." });

      const smtp = { enabled: true, host: "smtp.beispiel.test", port: 465, user: "crm@beispiel.test", from: "", recipients: "" };
      await updateSection(env.db, env.services.fieldKey, alexId, "smtp", smtp, { password: "smtp-geheim" });
      const on = (await admin.call("admin.security.stats", { range: "24h" })).data.mail;
      expect(on).toEqual({ enabled: true, lastSentAt: "2026-11-25T09:05:00.000Z", lastError: "Der Mailserver antwortet nicht." });
      expect(JSON.stringify(on)).not.toContain("smtp-geheim");

      await updateSection(env.db, env.services.fieldKey, alexId, "smtp", { ...smtp, enabled: false }, {});
      expect((await admin.call("admin.security.stats", { range: "24h" })).data.mail.enabled).toBe(false);
      await updateSection(env.db, env.services.fieldKey, alexId, "smtp", smtp, { password: null });
      expect((await admin.call("admin.security.stats", { range: "24h" })).data.mail.enabled).toBe(false);
    } finally {
      status.mockRestore();
    }
  });

  it("prüft die Eingaben", async () => {
    for (const body of [{}, { range: "1y" }, { range: "24h", extra: 1 }]) {
      expect(await admin.call("admin.security.stats", body)).toMatchObject({ ok: false, code: "invalid_input" });
    }
  });
});

describe("Zeitfächer", () => {
  it("rechnen Tage nach Schweizer Zeit, auch über die Zeitumstellung", () => {
    expect(startOfZurichDay(new Date("2026-11-25T12:00:00Z")).toISOString()).toBe("2026-11-24T23:00:00.000Z");
    expect(startOfZurichDay(new Date("2026-11-24T23:30:00Z")).toISOString()).toBe("2026-11-24T23:00:00.000Z");
    expect(startOfZurichDay(new Date("2026-07-01T12:00:00Z")).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    const days = bucketStarts(new Date("2026-03-28T12:00:00Z"), new Date("2026-03-30T12:00:00Z"), "day").map((d) => d.toISOString());
    expect(days).toEqual(["2026-03-27T23:00:00.000Z", "2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"]);
    expect(bucketStarts(new Date("2026-11-25T10:30:00Z"), new Date("2026-11-25T12:00:00Z"), "hour").map((d) => d.toISOString())).toEqual([
      "2026-11-25T10:00:00.000Z",
      "2026-11-25T11:00:00.000Z",
      "2026-11-25T12:00:00.000Z",
    ]);
  });
});

describe("admin.connections.list", () => {
  const list = async (body: Record<string, unknown> = {}) => {
    const res = await admin.call("admin.connections.list", body);
    expect(res.ok).toBe(true);
    return res.data as { items: any[]; nextBefore: number | null };
  };

  it("liefert alle Einträge, neueste zuerst, in der vereinbarten Form", async () => {
    const d = await list();
    expect(d.items).toHaveLength(46);
    expect(d.nextBefore).toBeNull();
    const ids = d.items.map((i) => i.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(d.items[0]).toEqual({
      id: expect.any(Number),
      at: new Date(now - MIN + 2000).toISOString(),
      ip: ADMIN_IP,
      country: "CH",
      method: "POST",
      path: "/api/v1/e",
      status: 200,
      bytes: 100,
      durationMs: 5,
      userAgent: "UA-A",
      cfRay: "ray-2",
    });
  });

  it("filtert nach Adresse, Land, Status, Methode, Pfad und Zeit", async () => {
    expect((await list({ ip: SCANNER })).items).toHaveLength(32);
    expect((await list({ ip: ` ${SCANNER} ` })).items).toHaveLength(32);
    expect((await list({ country: "nl" })).items).toHaveLength(31);
    expect((await list({ status: "4xx" })).items).toHaveLength(31);
    expect((await list({ status: "5xx" })).items.every((i) => i.status >= 500)).toBe(true);
    expect((await list({ status: "2xx" })).items).toHaveLength(46 - 31 - 3);
    expect((await list({ status: "3xx" })).items).toHaveLength(0);
    expect((await list({ method: "post" })).items).toHaveLength(9);
    expect((await list({ path: "WP-LOGIN" })).items).toHaveLength(30);
    expect((await list({ path: "%" })).items).toHaveLength(0); // kein Platzhalter
    const window = await list({ from: new Date(now - 90 * MIN).toISOString(), to: new Date(now - 50 * MIN).toISOString() });
    expect(window.items.map((i) => i.ip)).toEqual(["203.0.113.20", "203.0.113.20", "203.0.113.20"]);
    expect((await list({ from: "2026-01-01T00:00:00+01:00", ip: "203.0.113.30" })).items).toHaveLength(4);
    expect((await list({ ip: SCANNER, status: "2xx", country: "DE" })).items).toHaveLength(1);
  });

  it("blättert seitenweise über die Kennung", async () => {
    const seen: number[] = [];
    let before: number | null | undefined;
    let pages = 0;
    do {
      const d = await list({ ip: SCANNER, limit: 10, ...(before ? { before } : {}) });
      seen.push(...d.items.map((i) => i.id));
      before = d.nextBefore;
      pages++;
      if (before) expect(before).toBe(d.items.at(-1).id);
    } while (before && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toHaveLength(32);
    expect(new Set(seen).size).toBe(32);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
  });

  it("prüft die Eingaben", async () => {
    for (const body of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { country: "CHE" },
      { status: "6xx" },
      { method: "VERYLONGMETHOD" },
      { ip: "x".repeat(65) },
      { path: "a".repeat(201) },
      { from: "gestern" },
      { to: "2026-11-25" },
      { before: -1 },
      { before: "5" },
      { unbekannt: 1 },
    ]) {
      expect(await admin.call("admin.connections.list", body)).toMatchObject({ ok: false, code: "invalid_input" });
    }
  });
});

describe("admin.ip.detail", () => {
  it("zeigt alles zu einer Adresse: Anfragen, Ereignisse, Personen, Geräte", async () => {
    const res = await admin.call("admin.ip.detail", { ip: ADMIN_IP });
    expect(res.ok).toBe(true);
    const d = res.data;
    expect(d).toMatchObject({
      ip: ADMIN_IP,
      firstSeen: new Date(now - 6 * MIN).toISOString(),
      lastSeen: new Date(now - MIN + 2000).toISOString(),
      requests: 6,
      rejected: 1,
      countries: [{ country: "CH", requests: 6 }],
      userAgents: [{ userAgent: "UA-A", requests: 6 }],
      statuses: [
        { status: 200, requests: 5 },
        { status: 429, requests: 1 },
      ],
      paths: [{ path: "/api/v1/e", requests: 6 }],
    });
    expect(d.events.length).toBeGreaterThan(0);
    expect(d.events.length).toBeLessThanOrEqual(100);
    expect(d.events.some((e: any) => e.kind === "login.ok" && e.user === "Alex")).toBe(true);
    for (const e of d.events) expect(Object.keys(e).sort()).toEqual(["createdAt", "details", "id", "kind", "severity", "user"]);
    expect(d.users).toEqual([{ id: alexId, name: "Alex", lastSeen: expect.any(String) }]);
    expect(d.devices).toEqual([{ id: admin.id, name: "Test-PC", user: "Alex", status: "approved", lastSeenAt: expect.any(String) }]);
    expect(d.recent).toHaveLength(6);
    expect(Object.keys(d.recent[0]).sort()).toEqual(["at", "bytes", "cfRay", "country", "durationMs", "id", "ip", "method", "path", "status", "userAgent"]);
  });

  it("liefert für eine unbekannte Adresse leere Angaben", async () => {
    const d = (await admin.call("admin.ip.detail", { ip: "192.0.2.200" })).data;
    expect(d).toEqual({
      ip: "192.0.2.200",
      firstSeen: null,
      lastSeen: null,
      requests: 0,
      rejected: 0,
      countries: [],
      userAgents: [],
      statuses: [],
      paths: [],
      events: [],
      users: [],
      devices: [],
      recent: [],
    });
  });

  it("zeigt Browser und Ereignisse einer auffälligen Adresse", async () => {
    const d = (await admin.call("admin.ip.detail", { ip: SCANNER })).data;
    expect(d.userAgents).toEqual([
      { userAgent: "sqlmap/1.8", requests: 30 },
      { userAgent: "UA-A", requests: 2 },
    ]);
    expect(d.countries[0]).toEqual({ country: "NL", requests: 31 });
    expect(d.events.map((e: any) => e.kind)).toEqual(["login.failed", "login.failed"]);
    expect(d.events[0].details).toEqual({ reason: "unbekannt" });
  });

  it("prüft die Eingaben", async () => {
    for (const body of [{}, { ip: "" }, { ip: "x".repeat(65) }, { ip: 5 }, { ip: ADMIN_IP, extra: true }]) {
      expect(await admin.call("admin.ip.detail", body)).toMatchObject({ ok: false, code: "invalid_input" });
    }
  });
});

describe("admin.security.search", () => {
  const search = async (body: Record<string, unknown> = {}) => {
    const res = await admin.call("admin.security.search", body);
    expect(res.ok).toBe(true);
    return res.data as { items: any[]; nextBefore: number | null; kinds: string[] };
  };

  it("liefert Ereignisse neueste zuerst und alle vorkommenden Arten", async () => {
    const d = await search({ limit: 500 });
    const all = await env.db.select().from(schema.securityEvents);
    expect(d.items).toHaveLength(all.length);
    expect(d.nextBefore).toBeNull();
    expect(d.items.map((i) => i.id)).toEqual(all.map((e) => e.id).sort((a, b) => b - a));
    expect(d.kinds).toEqual([...new Set(all.map((e) => e.kind))].sort());
    expect(d.kinds).toContain("login.ok");
    expect(Object.keys(d.items[0]).sort()).toEqual(["country", "createdAt", "details", "deviceId", "id", "ip", "kind", "severity", "user", "userAgent", "userId"]);
  });

  it("filtert nach Art, Anfang der Art, Stufe, Adresse, Person und Zeit", async () => {
    const ok = await search({ kind: "login.ok" });
    expect(ok.items.length).toBeGreaterThanOrEqual(3);
    expect(ok.items.every((i) => i.kind === "login.ok")).toBe(true);
    const logins = await search({ kindPrefix: "login." });
    expect(logins.items.every((i) => i.kind.startsWith("login."))).toBe(true);
    expect(logins.items.filter((i) => i.kind === "login.ok")).toHaveLength(ok.items.length);
    expect(logins.items.filter((i) => i.kind === "login.failed")).toHaveLength(2);
    expect((await search({ kindPrefix: "%" })).items).toHaveLength(0); // kein Platzhalter
    expect((await search({ severity: "warn" })).items.every((i) => i.severity === "warn")).toBe(true);
    const scanner = await search({ ip: SCANNER });
    expect(scanner.items.map((i) => i.kind)).toEqual(["login.failed", "login.failed"]);
    expect(scanner.items[0]).toMatchObject({ ip: SCANNER, country: "NL", userId: null, user: null, details: { reason: "unbekannt" } });
    const alex = await search({ userId: alexId });
    expect(alex.items.length).toBeGreaterThan(0);
    expect(alex.items.every((i) => i.userId === alexId && i.user === "Alex")).toBe(true);
    expect((await search({ from: new Date(Date.now() + DAY).toISOString() })).items).toHaveLength(0);
    expect((await search({ to: "2020-01-01T00:00:00Z" })).items).toHaveLength(0);
    expect((await search({ kind: "login.failed", severity: "warn", ip: SCANNER, from: new Date(now - DAY).toISOString() })).items).toHaveLength(2);
  });

  it("blättert seitenweise über die Kennung", async () => {
    const all = (await search({ limit: 500 })).items.map((i) => i.id);
    const seen: number[] = [];
    let before: number | null = null;
    for (let i = 0; i < 100; i++) {
      const d = await search({ limit: 3, ...(before ? { before } : {}) });
      seen.push(...d.items.map((x) => x.id));
      before = d.nextBefore;
      if (!before) break;
    }
    expect(seen).toEqual(all);
  });

  it("prüft die Eingaben", async () => {
    for (const body of [
      { kind: "x".repeat(65) },
      { kindPrefix: "x".repeat(33) },
      { kind: "" },
      { severity: "critical" },
      { userId: "keine-uuid" },
      { ip: "x".repeat(65) },
      { from: "heute" },
      { limit: 1000 },
      { before: 0 },
      { andere: 1 },
    ]) {
      expect(await admin.call("admin.security.search", body)).toMatchObject({ ok: false, code: "invalid_input" });
    }
  });
});

describe("Warnungen", () => {
  it("Anmeldung eines Superadmins: steht unter den Anmeldungen, ist aber keine Warnung", async () => {
    const res = await admin.call("admin.security.search", { kindPrefix: "login.", userId: alexId });
    expect(res.ok).toBe(true);
    const superLogins = (res.data.items as { id: number; kind: string }[]).filter((i) => i.kind === "login.superadmin");
    expect(superLogins.length).toBeGreaterThanOrEqual(1);
    const alerts = await env.db.select().from(schema.alerts);
    expect(alerts.filter((a) => superLogins.some((e) => e.id === a.securityEventId))).toEqual([]);
    const list = await admin.call("admin.alerts.list");
    expect(list.ok).toBe(true);
    expect((list.data as { title: string }[]).some((a) => a.title.includes("Superadmin"))).toBe(false);
  });
});

describe("Zugriff", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["admin.security.stats", { range: "24h" }],
    ["admin.connections.list", {}],
    ["admin.ip.detail", { ip: ADMIN_IP }],
    ["admin.security.search", {}],
  ];

  it("nur für Superadmins", async () => {
    for (const [op, body] of calls) {
      expect(await eva.call(op, body)).toMatchObject({ ok: false, code: "forbidden" });
      expect(await zwei.call(op, body)).toMatchObject({ ok: false, code: "forbidden" });
      const anonymous = await new TestDevice(env, "192.0.2.10").init();
      expect(await anonymous.call(op, body)).toMatchObject({ ok: false, code: "unauthorized" });
    }
  });

  it("verlangt eine Passkey-Bestätigung innert 30 Minuten", async () => {
    await env.db.update(schema.sessions).set({ reauthAt: new Date(Date.now() - 31 * 60_000) });
    for (const [op, body] of calls) expect(await admin.call(op, body)).toMatchObject({ ok: false, code: "reauth_required" });
    expect((await admin.reauth("cred-admin-0000000001")).ok).toBe(true);
    for (const [op, body] of calls) expect((await admin.call(op, body)).ok).toBe(true);
  });
});
