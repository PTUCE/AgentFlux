/**
 * Server-Überwachung: Zeilen des Weiterleiters prüfen, aus dem Ordner übernehmen (auch über das Rollen hinweg),
 * Lebenszeichen, Wächter (host.stumm), Flutschutz (host.flut), Stufen, wann eine Warnung entsteht (Anmeldung nur
 * neu oder ohne IP, Datei nicht im Container). Alles mit erfundenen Daten in einem temporären Ordner und einer
 * Datenbank im Speicher.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import type { Db } from "../db.ts";
import { SecurityLog, type AlertInfo } from "./securityLog.ts";
import {
  checkHostWatchdog,
  createHostAuditRuntime,
  FloodGate,
  HOST_SOURCE,
  hostSeverity,
  ingestHostAudit,
  parseHostLine,
  redactSecrets,
  runHostAudit,
  SILENT_AFTER_MS,
  startHostAudit,
  type HostAuditRuntime,
} from "./hostAudit.ts";

const NOW = Date.UTC(2026, 10, 25, 9, 0, 0);
const MIN = 60_000;

/** Zeile genau im Format des Weiterleiters (v1). */
function hostLine(o: Record<string, unknown> = {}) {
  return JSON.stringify({
    v: 1,
    at: "2026-11-25T08:59:00.000Z",
    last: null,
    kind: "datei",
    key: "secrets",
    op: "lesen",
    paths: ["/srv/crm-data/secrets/server.env"],
    count: 1,
    exe: "/usr/bin/cat",
    comm: "cat",
    cmd: "cat /srv/crm-data/secrets/server.env",
    user: "admin",
    uid: "1000",
    pid: 4242,
    ip: null,
    terminal: "pts/0",
    success: true,
    detail: null,
    ...o,
  });
}
const heartbeat = (at: string) => hostLine({ kind: "lebenszeichen", at, key: null, op: null, paths: [], exe: null, comm: null, cmd: null, user: null, uid: null, pid: null, terminal: null, success: null });
const sshLogin = (user: string, ip: string, success: boolean, at = "2026-11-25T08:59:30.000Z") =>
  hostLine({ kind: "anmeldung", at, key: null, op: null, paths: [], exe: "/usr/sbin/sshd", comm: "sshd", cmd: null, user, ip, terminal: "ssh", success });

describe("Zeilen des Weiterleiters", () => {
  it("liest eine gültige Zeile", () => {
    expect(parseHostLine(hostLine())).toEqual({
      kind: "datei",
      at: "2026-11-25T08:59:00.000Z",
      last: null,
      key: "secrets",
      op: "lesen",
      paths: ["/srv/crm-data/secrets/server.env"],
      count: 1,
      exe: "/usr/bin/cat",
      comm: "cat",
      cmd: "cat /srv/crm-data/secrets/server.env",
      user: "admin",
      uid: "1000",
      pid: 4242,
      ip: null,
      terminal: "pts/0",
      success: true,
      detail: null,
    });
    expect(parseHostLine(hostLine({ at: "2026-11-25T10:00:00+01:00", last: "2026-11-25T09:10:00Z" }))).toMatchObject({ at: "2026-11-25T09:00:00.000Z", last: "2026-11-25T09:10:00.000Z" });
  });

  it("verwirft alles, was nicht genau dem Format entspricht", () => {
    const bad = [
      "",
      "kein json",
      "[1]",
      hostLine({ v: 2 }),
      hostLine({ kind: "unbekannt" }),
      hostLine({ op: "loeschen" }),
      hostLine({ extra: 1 }),
      hostLine({ at: "gestern" }),
      hostLine({ at: "1999-01-01T00:00:00Z" }),
      hostLine({ last: "kaputt" }),
      hostLine({ count: -1 }),
      hostLine({ count: 1.5 }),
      hostLine({ pid: "42" }),
      hostLine({ success: "ja" }),
      hostLine({ paths: Array.from({ length: 11 }, (_, i) => `/p${i}`) }),
      hostLine({ paths: [1] }),
      hostLine({ user: 5 }),
      hostLine({ cmd: "x".repeat(70_000) }),
    ];
    for (const line of bad) expect(parseHostLine(line), line.slice(0, 80)).toBeNull();
    const missing = JSON.parse(hostLine());
    delete missing.detail;
    expect(parseHostLine(JSON.stringify(missing))).toBeNull();
  });

  it("kürzt Texte, entfernt Steuerzeichen, prüft die IP und schwärzt Geheimnisse", () => {
    const e = parseHostLine(
      hostLine({
        paths: [`/${"a".repeat(800)}`, "", "/etc/\u0000shadow"],
        comm: "c".repeat(100),
        user: "evil\u202e\r\nuser",
        ip: "nicht-ip",
        cmd: "mysql --password=geheim -u root https://u:p@x.ch/cb?token=abc",
        detail: "SECRET_KEY=abcdef",
      }),
    );
    expect(e?.paths).toHaveLength(2);
    expect(e?.paths[0]).toHaveLength(500);
    expect(e?.paths[1]).toBe("/etc/ shadow");
    expect(e?.comm).toHaveLength(64);
    expect(e?.user).toBe("evil  user");
    expect(e?.ip).toBeNull();
    expect(e?.cmd).toBe("mysql --password=*** -u root https://***@x.ch/cb?***");
    expect(e?.detail).toBe("SECRET_KEY=***");
    expect(parseHostLine(hostLine({ ip: "2001:db8::1" }))?.ip).toBe("2001:db8::1");
  });

  it("schwärzt typische Zugangsdaten in Befehlszeilen", () => {
    expect(redactSecrets("curl -H 'Authorization: Bearer abc.def-ghi' x")).toBe("curl -H 'Authorization: Bearer ***' x");
    expect(redactSecrets("cryptsetup open --key-file /root/k /srv/crm.img crm")).toBe("cryptsetup open --key-file *** /srv/crm.img crm");
    expect(redactSecrets("export DB_PASSWORD='a b c'")).toBe("export DB_PASSWORD=***");
    expect(redactSecrets(`docker login -u x ${"A".repeat(40)}`)).toBe("docker login -u x ***");
    expect(redactSecrets("ls -la /srv/crm-data")).toBe("ls -la /srv/crm-data");
  });
});

describe("Stufen", () => {
  const base = { key: "secrets", user: "admin", exe: "/usr/bin/cat", comm: "cat", success: null };
  it("geschützte Datei hoch, ausser das System öffnet den Container mit cryptsetup", () => {
    expect(hostSeverity({ ...base, kind: "datei" })).toBe("high");
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: null, exe: "/usr/sbin/cryptsetup", comm: "cryptsetup" })).toBe("warn");
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: null, exe: "/sbin/cryptsetup", comm: "cryptsetup" })).toBe("warn");
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: null, exe: null, comm: "cryptsetup" })).toBe("warn");
    // von einer angemeldeten Person, mit anderem Programm oder nur dem Namen nach cryptsetup: hoch
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: "admin", exe: "/usr/sbin/cryptsetup", comm: "cryptsetup" })).toBe("high");
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: null, exe: "/tmp/cryptsetup", comm: "cryptsetup" })).toBe("high");
    expect(hostSeverity({ ...base, kind: "datei", key: "crm_container", user: null, exe: "/usr/bin/dd", comm: "cryptsetup" })).toBe("high");
    expect(hostSeverity({ ...base, kind: "datei", key: "secrets", user: null, exe: "/usr/sbin/cryptsetup", comm: "cryptsetup" })).toBe("high");
  });

  it("Anmeldung Warnung, fehlgeschlagen hoch; Überwachung hoch", () => {
    expect(hostSeverity({ ...base, kind: "anmeldung", success: true })).toBe("warn");
    expect(hostSeverity({ ...base, kind: "anmeldung", success: null })).toBe("warn");
    expect(hostSeverity({ ...base, kind: "anmeldung", success: false })).toBe("high");
    expect(hostSeverity({ ...base, kind: "ueberwachung" })).toBe("high");
    expect(hostSeverity({ ...base, kind: "befehl" })).toBe("warn");
  });
});

describe("Flutschutz", () => {
  it("lässt 60 je Minute durch und zählt den Rest je Art", () => {
    const g = new FloodGate();
    let passed = 0;
    for (let i = 0; i < 100; i++) if (g.take(i % 4 === 0 ? "befehl" : "datei", NOW + i)) passed++;
    expect(passed).toBe(60);
    expect(g.roll(NOW + MIN - 1)).toBeNull();
    expect(g.roll(NOW + MIN)).toEqual({ count: 40, kinds: { datei: 30, befehl: 10 }, since: new Date(NOW).toISOString(), until: new Date(NOW + MIN).toISOString() });
    expect(g.roll(NOW + 2 * MIN)).toBeNull();
    expect(g.take("datei", NOW + 2 * MIN)).toBe(true);
  });
});

describe("Übernahme aus dem Ordner", () => {
  let pg: PGlite;
  let s: { db: Db; securityLog: SecurityLog };
  let dir: string;
  let clock: number;
  let rt: HostAuditRuntime;
  let alerts: AlertInfo[];

  beforeEach(async () => {
    pg = new PGlite();
    await runMigrations({
      exec: (sql) => pg.exec(sql),
      appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    });
    const db = drizzle(pg, { schema }) as unknown as Db;
    alerts = [];
    s = { db, securityLog: new SecurityLog(db, { notify: async (a) => void alerts.push(a) }) };
    dir = await mkdtemp(join(tmpdir(), "crm-server-ueberwachung-"));
    clock = NOW;
    rt = createHostAuditRuntime(() => clock);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await pg.close();
  });

  const file = () => join(dir, "events.log");
  const events = () => s.db.select().from(schema.securityEvents).orderBy(asc(schema.securityEvents.id));
  const hostEvents = async () => (await events()).filter((e) => e.kind.startsWith("host."));
  const state = async () => (await s.db.select().from(schema.sourceState).where(eq(schema.sourceState.source, HOST_SOURCE)))[0];

  it("macht aus jeder Zeile ein Ereignis, Lebenszeichen nur als Zeit, Warnungen für Datei, neue Anmeldung und Überwachung", async () => {
    const lines = [
      heartbeat("2026-11-25T08:58:00.000Z"),
      hostLine(),
      "kaputt{",
      sshLogin("admin", "203.0.113.7", true),
      sshLogin("root", "192.0.2.66", false),
      hostLine({ kind: "ueberwachung", key: null, op: null, paths: [], exe: "/usr/sbin/auditctl", comm: "auditctl", cmd: "auditctl -D", user: "admin", detail: "Regeln gelöscht" }),
      hostLine({ kind: "befehl", key: null, op: "ausfuehren", paths: [], cmd: "systemctl restart caddy" }),
      hostLine({ kind: "docker", key: null, op: null, paths: [], exe: "/usr/bin/docker", comm: "docker", cmd: "docker ps" }),
      hostLine({ key: "crm_container", op: "lesen", paths: ["/srv/crm.img"], exe: "/usr/sbin/cryptsetup", comm: "cryptsetup", cmd: "cryptsetup open /srv/crm.img crm", user: null, uid: null, terminal: null }),
      heartbeat("2026-11-25T08:59:50.000Z"),
    ];
    await writeFile(file(), `${lines.join("\n")}\n${heartbeat("2026-11-25T09:00:00.000Z").slice(0, 30)}`);
    expect(await ingestHostAudit(s, dir, rt)).toEqual({ recorded: 7, heartbeats: 2, skipped: 1, flooded: 0 });

    const rows = await hostEvents();
    expect(rows.map((r) => [r.kind, r.severity])).toEqual([
      ["host.datei", "high"],
      ["host.anmeldung", "warn"],
      ["host.anmeldung", "high"],
      ["host.ueberwachung", "high"],
      ["host.befehl", "warn"],
      ["host.docker", "warn"],
      ["host.datei", "warn"],
    ]);
    expect(rows[0]!.details).toEqual({
      key: "secrets",
      op: "lesen",
      paths: ["/srv/crm-data/secrets/server.env"],
      count: 1,
      exe: "/usr/bin/cat",
      comm: "cat",
      cmd: "cat /srv/crm-data/secrets/server.env",
      user: "admin",
      uid: "1000",
      pid: 4242,
      terminal: "pts/0",
      success: true,
      detail: null,
      at: "2026-11-25T08:59:00.000Z",
      last: null,
    });
    expect(rows[2]).toMatchObject({ ip: "192.0.2.66", details: { user: "root", success: false } });
    // Warnungen (Mail): nicht für befehl und docker, nicht für die fehlgeschlagene Anmeldung (nur im Protokoll)
    expect(alerts.map((a) => [a.event.kind, a.severity, a.title])).toEqual([
      ["host.datei", "high", "Zugriff auf eine geschützte Datei auf dem Server"],
      ["host.anmeldung", "warn", "Anmeldung am Server"],
      ["host.ueberwachung", "high", "Server-Überwachung geändert oder gestoppt"],
      ["host.datei", "warn", "Zugriff auf eine geschützte Datei auf dem Server"],
    ]);
    expect(alerts[1]!.event).toMatchObject({ ip: "203.0.113.7", details: { user: "admin", success: true } });
    expect((await s.db.select().from(schema.alerts)).map((a) => a.severity)).toEqual(["high", "warn", "high", "warn"]);

    const cursor = (await state())?.cursor as Record<string, unknown>;
    expect(cursor).toMatchObject({ lastHeartbeatAt: "2026-11-25T08:59:50.000Z", lastEventAt: "2026-11-25T08:59:30.000Z", skipped: 1, skip: false });

    // Nichts Neues: nichts doppelt; die halbe Zeile wird fertig geschrieben
    expect(await ingestHostAudit(s, dir, rt)).toEqual({ recorded: 0, heartbeats: 0, skipped: 0, flooded: 0 });
    await appendFile(file(), `${heartbeat("2026-11-25T09:00:00.000Z").slice(30)}\n`);
    expect(await ingestHostAudit(s, dir, rt)).toMatchObject({ heartbeats: 1, recorded: 0 });
    expect(((await state())?.cursor as Record<string, unknown>).lastHeartbeatAt).toBe("2026-11-25T09:00:00.000Z");
    expect(await hostEvents()).toHaveLength(7);
  });

  it("nimmt Zeiten aus der Zukunft höchstens bis jetzt", async () => {
    await writeFile(file(), `${heartbeat("2099-01-01T00:00:00.000Z")}\n`);
    await ingestHostAudit(s, dir, rt);
    expect(((await state())?.cursor as Record<string, unknown>).lastHeartbeatAt).toBe(new Date(NOW).toISOString());
  });

  it("liest beim Rollen zuerst den Rest der alten Datei, dann die neue von vorne", async () => {
    await writeFile(file(), `${hostLine({ paths: ["/eins"] })}\n`);
    expect((await ingestHostAudit(s, dir, rt)).recorded).toBe(1);
    await appendFile(file(), `${hostLine({ paths: ["/zwei"] })}\n${hostLine({ paths: ["/drei"] })}`); // letzte Zeile ohne Zeilenende
    await rename(file(), join(dir, "events.log.1"));
    await writeFile(join(dir, "events.log.2.gz"), "gepackt"); // wird nie gelesen
    await writeFile(file(), `${hostLine({ paths: ["/vier"] })}\n${hostLine({ paths: ["/vier-b"] })}\n`);
    expect(await ingestHostAudit(s, dir, rt)).toMatchObject({ recorded: 4, skipped: 0 });
    expect((await hostEvents()).map((e) => (e.details as { paths: string[] }).paths[0])).toEqual(["/eins", "/zwei", "/drei", "/vier", "/vier-b"]);

    // Gekürzt statt gerollt: wieder von vorne
    await writeFile(file(), `${hostLine({ paths: ["/fuenf"] })}\n`);
    expect((await ingestHostAudit(s, dir, rt)).recorded).toBe(1);
    expect(((await hostEvents()).at(-1)?.details as { paths: string[] }).paths).toEqual(["/fuenf"]);
  });

  it("bleibt nach einem Fehler vor der Zeile stehen und nimmt sie beim nächsten Mal (nichts doppelt)", async () => {
    await writeFile(file(), `${hostLine({ paths: ["/a"] })}\n${hostLine({ paths: ["/b"] })}\n${hostLine({ paths: ["/c"] })}\n`);
    const original = s.securityLog.record.bind(s.securityLog);
    let calls = 0;
    const spy = vi.spyOn(s.securityLog, "record").mockImplementation(async (input) => {
      if (++calls === 2) throw new Error("Datenbank weg");
      return original(input);
    });
    expect((await runHostAudit(s, dir, rt)).error).toBe("Datenbank weg");
    expect((await state())?.lastError).toBe("Datenbank weg");
    spy.mockRestore();
    expect(await runHostAudit(s, dir, rt)).toMatchObject({ recorded: 2 });
    expect((await hostEvents()).map((e) => (e.details as { paths: string[] }).paths[0])).toEqual(["/a", "/b", "/c"]);
    expect((await state())?.lastError).toBeNull();
  });

  it("meldet eine fehlende Datei im Zustand, ohne abzubrechen", async () => {
    const r = await runHostAudit(s, dir, rt);
    expect(r.error).toMatch(/events\.log/);
    expect((await runHostAudit(s, join(dir, "fehlt"), rt)).error).toMatch(/nicht gefunden/);
    expect(await state()).toMatchObject({ lastError: expect.stringMatching(/nicht gefunden/) });
  });

  it("Anmeldung am Server: Warnung nur ohne IP oder als erste erfolgreiche von einer Adresse", async () => {
    const consoleLogin = (success: boolean) =>
      hostLine({ kind: "anmeldung", key: null, op: null, paths: [], exe: "/usr/bin/login", comm: "login", cmd: null, user: "root", ip: null, terminal: "tty1", success });
    const lines = [
      sshLogin("admin", "203.0.113.7", true, "2026-11-25T08:59:00.000Z"), // neu: Warnung
      sshLogin("admin", "203.0.113.7", true, "2026-11-25T08:59:10.000Z"), // bekannt: nur Protokoll
      sshLogin("root", "192.0.2.66", false, "2026-11-25T08:59:20.000Z"), // fehlgeschlagen: nur Protokoll
      sshLogin("admin", "192.0.2.66", true, "2026-11-25T08:59:30.000Z"), // erste erfolgreiche von dort: Warnung
      consoleLogin(true), // ohne IP: Warnung
      consoleLogin(false), // ohne IP, fehlgeschlagen: Warnung
      sshLogin("admin", "2001:db8::7", true, "2026-11-25T08:59:40.000Z"), // neu (IPv6): Warnung
    ];
    await writeFile(file(), `${lines.join("\n")}\n`);
    expect(await ingestHostAudit(s, dir, rt)).toMatchObject({ recorded: 7 });
    expect((await hostEvents()).filter((e) => e.kind === "host.anmeldung")).toHaveLength(7);
    expect(alerts.map((a) => [a.event.ip, a.event.details.success, a.severity])).toEqual([
      ["203.0.113.7", true, "warn"],
      ["192.0.2.66", true, "warn"],
      [null, true, "warn"],
      [null, false, "high"],
      ["2001:db8::7", true, "warn"],
    ]);
    expect(await s.db.select().from(schema.alerts)).toHaveLength(5);

    // Später wieder von denselben Adressen: keine Warnung mehr, auch nach einem Neustart (das Wissen steht im Protokoll)
    await appendFile(file(), `${sshLogin("admin", "203.0.113.7", true)}\n${sshLogin("admin", "192.0.2.66", true)}\n`);
    expect(await ingestHostAudit(s, dir, createHostAuditRuntime(() => clock))).toMatchObject({ recorded: 2 });
    expect(alerts).toHaveLength(5);
    expect(await s.securityLog.verifyChain()).toMatchObject({ ok: true, checked: 9 });
  });

  it("Anmeldung am Server: eine Adresse gilt 90 Tage nach der letzten erfolgreichen Anmeldung wieder als neu", async () => {
    const day = 86_400_000;
    const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
    at(NOW - 91 * day);
    await writeFile(file(), `${sshLogin("admin", "203.0.113.7", true)}\n`);
    await ingestHostAudit(s, dir, rt);
    vi.restoreAllMocks();
    expect(alerts).toHaveLength(1);

    at(NOW - 89 * day);
    await appendFile(file(), `${sshLogin("admin", "198.51.100.9", true)}\n`);
    await ingestHostAudit(s, dir, rt);
    vi.restoreAllMocks();
    expect(alerts).toHaveLength(2);

    // Heute: 203.0.113.7 (vor 91 Tagen) wieder neu, 198.51.100.9 (vor 89 Tagen) noch bekannt
    at(NOW);
    await appendFile(file(), `${sshLogin("admin", "203.0.113.7", true)}\n${sshLogin("admin", "198.51.100.9", true)}\n`);
    await ingestHostAudit(s, dir, rt);
    vi.restoreAllMocks();
    expect(alerts.map((a) => a.event.ip)).toEqual(["203.0.113.7", "198.51.100.9", "203.0.113.7"]);
  });

  it("geschützte Datei: im Container nur im Protokoll, direkt auf dem Server eine Warnung", async () => {
    const service = { user: null, uid: "1000", terminal: null, cmd: null };
    const lines = [
      hostLine({ ...service, paths: ["/run/crm/field.key"], exe: "/usr/local/bin/node", comm: "node", detail: "im Container" }),
      hostLine({ ...service, paths: ["/run/secrets/postgres_password"], exe: "/usr/local/bin/docker-entrypoint.sh", comm: "docker-entrypoi", detail: "im Container" }),
      hostLine({ ...service, paths: ["/certs/origin.key"], exe: "/usr/bin/caddy", comm: "caddy", detail: "im Container" }),
      hostLine({ ...service, paths: ["/run/crm/field.key"], exe: "/usr/bin/cat", comm: "cat", success: false, detail: "im Container, Zugriff verweigert" }),
      hostLine({ ...service, uid: "root", paths: ["/srv/crm-data/secrets/server.env"], exe: "/usr/bin/cat", comm: "cat" }),
    ];
    await writeFile(file(), `${lines.join("\n")}\n`);
    expect(await ingestHostAudit(s, dir, rt)).toMatchObject({ recorded: 5 });
    expect((await hostEvents()).filter((e) => e.kind === "host.datei")).toHaveLength(5);
    expect(alerts.map((a) => [(a.event.details.paths as string[])[0], a.event.details.detail])).toEqual([
      ["/run/crm/field.key", "im Container, Zugriff verweigert"],
      ["/srv/crm-data/secrets/server.env", null],
    ]);
    expect((await s.db.select().from(schema.alerts)).map((a) => [a.severity, a.title])).toEqual([
      ["high", "Zugriff auf eine geschützte Datei auf dem Server"],
      ["high", "Zugriff auf eine geschützte Datei auf dem Server"],
    ]);
    // Die Kette bleibt heil: ob eine Warnung entsteht, ändert nichts am Protokoll
    expect(await s.securityLog.verifyChain()).toMatchObject({ ok: true, checked: 5 });
  });

  it("erfasst höchstens 60 Ereignisse pro Minute einzeln, Anmeldungen und Überwachung immer", async () => {
    const lines = [
      ...Array.from({ length: 100 }, (_, i) => hostLine({ paths: [`/f${i}`] })),
      ...Array.from({ length: 70 }, (_, i) => sshLogin(`skript${i}`, "203.0.113.7", true)),
      hostLine({ kind: "ueberwachung", key: null, op: null, paths: [], detail: "auditd gestoppt" }),
      ...Array.from({ length: 5 }, () => hostLine({ kind: "befehl", key: null, op: "ausfuehren", paths: [], cmd: "id" })),
    ];
    await writeFile(file(), `${lines.join("\n")}\n`);
    expect(await ingestHostAudit(s, dir, rt)).toEqual({ recorded: 131, heartbeats: 0, skipped: 0, flooded: 45 });
    const rows = await hostEvents();
    expect(rows.filter((r) => r.kind === "host.datei")).toHaveLength(60);
    expect(rows.filter((r) => r.kind === "host.anmeldung")).toHaveLength(70);
    expect(rows.filter((r) => r.kind === "host.ueberwachung")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "host.flut")).toHaveLength(0);
    // Alle 70 Anmeldungen kamen von derselben Adresse: nur die erste ist eine Warnung
    expect(alerts.filter((a) => a.event.kind === "host.anmeldung")).toHaveLength(1);

    // Nach Ablauf der Minute: eine Meldung mit der Zahl
    clock = NOW + MIN;
    await runHostAudit(s, dir, rt);
    const flood = (await hostEvents()).filter((r) => r.kind === "host.flut");
    expect(flood).toHaveLength(1);
    expect(flood[0]).toMatchObject({ severity: "high", details: { count: 45, kinds: { datei: 40, befehl: 5 }, since: new Date(NOW).toISOString(), until: new Date(NOW + MIN).toISOString() } });
    expect(alerts.filter((a) => a.event.kind === "host.flut")).toHaveLength(1);
    await runHostAudit(s, dir, rt);
    expect((await hostEvents()).filter((r) => r.kind === "host.flut")).toHaveLength(1);
  });

  it("meldet einmal, wenn 5 Minuten lang nichts kommt, und wieder, sobald Lebenszeichen kommen", async () => {
    await writeFile(file(), `${heartbeat("2026-11-25T09:00:00.000Z")}\n`);
    await runHostAudit(s, dir, rt);
    clock = NOW + SILENT_AFTER_MS - 1000;
    await runHostAudit(s, dir, rt);
    expect((await hostEvents()).filter((e) => e.kind === "host.stumm")).toHaveLength(0);

    clock = NOW + SILENT_AFTER_MS;
    await runHostAudit(s, dir, rt);
    clock = NOW + 20 * MIN;
    await runHostAudit(s, dir, rt);
    // auch nach einem Neustart (neuer Zustand im Arbeitsspeicher) nicht doppelt
    await checkHostWatchdog(s, createHostAuditRuntime(() => clock));
    const stumm = (await hostEvents()).filter((e) => e.kind === "host.stumm");
    expect(stumm).toHaveLength(1);
    expect(stumm[0]).toMatchObject({ severity: "high", details: { lastSeenAt: "2026-11-25T09:00:00.000Z", minutes: 5 } });
    expect(alerts.filter((a) => a.event.kind === "host.stumm").map((a) => a.title)).toEqual(["Server-Überwachung meldet sich nicht"]);

    // Ein altes Lebenszeichen (Rückstand) zählt nicht als „wieder da“, ein aktuelles schon
    await appendFile(file(), `${heartbeat("2026-11-25T09:02:00.000Z")}\n`);
    await runHostAudit(s, dir, rt);
    expect((await hostEvents()).filter((e) => e.kind === "host.wieder_da")).toHaveLength(0);
    await appendFile(file(), `${heartbeat(new Date(clock).toISOString())}\n`);
    await runHostAudit(s, dir, rt);
    const back = (await hostEvents()).filter((e) => e.kind === "host.wieder_da");
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ severity: "info", details: { silentSince: "2026-11-25T09:00:00.000Z" } });
    expect(alerts.filter((a) => a.event.kind === "host.wieder_da")).toHaveLength(0);
    expect(((await state())?.cursor as Record<string, unknown>).silentSince).toBeNull();

    // Wieder still: neue Meldung
    clock += SILENT_AFTER_MS;
    await runHostAudit(s, dir, rt);
    expect((await hostEvents()).filter((e) => e.kind === "host.stumm")).toHaveLength(2);
  });

  it("meldet auch, wenn von Anfang an nichts kommt", async () => {
    clock = NOW + SILENT_AFTER_MS;
    await runHostAudit(s, dir, rt);
    const stumm = (await hostEvents()).filter((e) => e.kind === "host.stumm");
    expect(stumm).toHaveLength(1);
    expect(stumm[0]!.details).toEqual({ lastSeenAt: null, minutes: 5 });
  });

  it("läuft regelmässig und hält beim Stoppen sauber an", async () => {
    await writeFile(file(), `${hostLine({ paths: ["/a"] })}\n`);
    const stop = startHostAudit(s, dir, { intervalMs: 10 });
    await vi.waitFor(async () => expect(await hostEvents()).toHaveLength(1), { timeout: 5000 });
    await appendFile(file(), `${hostLine({ paths: ["/b"] })}\n`);
    await vi.waitFor(async () => expect(await hostEvents()).toHaveLength(2), { timeout: 5000 });
    await stop();
    await appendFile(file(), `${hostLine({ paths: ["/c"] })}\n`);
    await new Promise((r) => setTimeout(r, 100));
    expect(await hostEvents()).toHaveLength(2);
  });
});
