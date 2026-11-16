/**
 * Verbindungsprotokoll: Zeilen aus dem Zugriffsprotokoll von Caddy lesen, aus einem Ordner übernehmen
 * (auch über das Rollen der Datei hinweg), Aufbewahrung und Erkennung auffällig vieler abgelehnter Anfragen.
 * Alles mit erfundenen Daten in einem temporären Ordner und einer Datenbank im Speicher.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import type { Db } from "../db.ts";
import { SecurityLog } from "./securityLog.ts";
import {
  CONNECTION_SOURCE,
  deleteOldConnections,
  ingestConnections,
  parseCaddyLine,
  runConnectionIngest,
  ScanDetector,
  startConnectionIngest,
  stripQuery,
} from "./connections.ts";

const BASE_TS = Date.UTC(2026, 10, 25, 9, 0, 0) / 1000; // 25.11.2026 09:00 UTC, in Sekunden wie bei Caddy

/** Zeile so, wie Caddy sie schreibt (format filter, wrap json), mit den Kopfzeilen von Cloudflare. */
function caddyLine(o: { ts?: number; ip?: string; country?: string; method?: string; uri?: string; status?: number; size?: number; duration?: number; ua?: string; ray?: string } = {}) {
  return JSON.stringify({
    level: "info",
    ts: o.ts ?? BASE_TS,
    logger: "http.log.access.log0",
    msg: "handled request",
    request: {
      remote_ip: "172.71.0.1",
      remote_port: "41342",
      client_ip: "172.71.0.1",
      proto: "HTTP/2.0",
      method: o.method ?? "GET",
      host: "crm.forms.example.test",
      uri: o.uri ?? "/",
      headers: {
        "Cf-Connecting-Ip": [o.ip ?? "203.0.113.7"],
        "Cf-Ipcountry": [o.country ?? "CH"],
        "Cf-Ray": [o.ray ?? "8e1f2a3b4c5d6e7f-ZRH"],
        "User-Agent": [o.ua ?? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/140.0"],
        Accept: ["*/*"],
      },
      tls: { resumed: false, version: 772, cipher_suite: 4865, proto: "h2", server_name: "crm.forms.example.test" },
    },
    bytes_read: 0,
    user_id: "",
    duration: o.duration ?? 0.0021,
    size: o.size ?? 1234,
    status: o.status ?? 200,
    resp_headers: { "Content-Type": ["text/html; charset=utf-8"], "Cache-Control": ["no-store"] },
  });
}

describe("Zeilen aus dem Zugriffsprotokoll", () => {
  it("liest eine echte Caddy-Zeile", () => {
    const e = parseCaddyLine(caddyLine({ uri: "/api/v1/e", method: "post", status: 200, size: 987, duration: 0.0123 }));
    expect(e).toEqual({
      at: new Date(BASE_TS * 1000),
      ip: "203.0.113.7",
      country: "CH",
      method: "POST",
      host: "crm.forms.example.test",
      path: "/api/v1/e",
      status: 200,
      bytes: 987,
      durationMs: 12,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/140.0",
      cfRay: "8e1f2a3b4c5d6e7f-ZRH",
    });
  });

  it("entfernt den Abfrageteil (Einmal-Ticket, Bexio-Code) vollständig", () => {
    expect(parseCaddyLine(caddyLine({ uri: "/api/v1/stream?t=geheimes-ticket" }))?.path).toBe("/api/v1/stream");
    expect(parseCaddyLine(caddyLine({ uri: "/api/v1/bexio/callback?code=abc&state=xyz" }))?.path).toBe("/api/v1/bexio/callback");
    expect(parseCaddyLine(caddyLine({ uri: "/?" }))?.path).toBe("/");
    expect(stripQuery("/a#b?c")).toBe("/a");
    expect(stripQuery("/ohne")).toBe("/ohne");
  });

  it("findet Kopfzeilen unabhängig von Gross- und Kleinschreibung", () => {
    const raw = JSON.parse(caddyLine());
    raw.request.headers = { "cf-connecting-ip": ["2001:db8::1"], "CF-IPCOUNTRY": "de", "user-agent": ["curl/8.0"] };
    const e = parseCaddyLine(JSON.stringify(raw));
    expect(e).toMatchObject({ ip: "2001:db8::1", country: "DE", userAgent: "curl/8.0", cfRay: null });
  });

  it("kürzt lange Werte und entfernt Steuerzeichen", () => {
    const e = parseCaddyLine(caddyLine({ uri: `/${"a".repeat(800)}`, ua: `${"b".repeat(400)}\u0000` }));
    expect(e?.path).toHaveLength(500);
    expect(e?.userAgent).toHaveLength(300);
    expect(parseCaddyLine(caddyLine({ ua: "x\u0000y\u001b[31m" }))?.userAgent).toBe("xy[31m");
  });

  it("versteht auch andere Zeitformate von Caddy", () => {
    const raw = JSON.parse(caddyLine());
    raw.ts = "2026-11-25T09:00:00.000Z";
    raw.duration = "1.5ms";
    expect(parseCaddyLine(JSON.stringify(raw))).toMatchObject({ at: new Date("2026-11-25T09:00:00.000Z"), durationMs: 2 });
    raw.duration = "2m3s";
    expect(parseCaddyLine(JSON.stringify(raw))?.durationMs).toBe(123_000);
  });

  it("verwirft ungültige, unvollständige und zu lange Zeilen", () => {
    expect(parseCaddyLine("")).toBeNull();
    expect(parseCaddyLine("kein json")).toBeNull();
    expect(parseCaddyLine('{"ts":1764061200,"status":200}')).toBeNull(); // ohne request
    expect(parseCaddyLine("[1,2,3]")).toBeNull();
    const raw = JSON.parse(caddyLine());
    expect(parseCaddyLine(JSON.stringify({ ...raw, status: "200" }))).toBeNull();
    expect(parseCaddyLine(JSON.stringify({ ...raw, ts: 12 }))).toBeNull(); // 1970
    expect(parseCaddyLine(JSON.stringify({ ...raw, request: { ...raw.request, method: "" } }))).toBeNull();
    expect(parseCaddyLine(JSON.stringify({ ...raw, request: { ...raw.request, uri: 5 } }))).toBeNull();
    expect(parseCaddyLine(caddyLine({ ua: "x".repeat(70_000) }))).toBeNull(); // über 64 KB
  });
});

describe("Erkennung", () => {
  it("zählt abgelehnte Antworten je Adresse innert 10 Minuten", () => {
    const d = new ScanDetector();
    const t0 = new Date(BASE_TS * 1000);
    for (let i = 0; i < 39; i++) d.add("a", new Date(t0.getTime() + i * 1000));
    expect(d.add("a", t0)).toBe(40);
    // 11 Minuten später sind die alten Einträge aus dem Fenster
    expect(d.add("a", new Date(t0.getTime() + 11 * 60_000))).toBe(1);
    // Gleichmässig über 20 Minuten verteilt: nie 40 im Fenster
    const slow = new ScanDetector();
    let max = 0;
    for (let i = 0; i < 60; i++) max = Math.max(max, slow.add("b", new Date(t0.getTime() + i * 20_000)));
    expect(max).toBeLessThan(40);
  });

  it("begrenzt den Arbeitsspeicher", () => {
    const d = new ScanDetector(40, 10, 100);
    const t0 = new Date(BASE_TS * 1000);
    for (let i = 0; i < 1000; i++) d.add(`198.51.100.${i}`, t0);
    expect(d.size).toBeLessThanOrEqual(100);
    // Zuletzt gesehene Adressen bleiben
    expect(d.add("198.51.100.999", t0)).toBe(2);
    for (let i = 0; i < 1000; i++) d.markAlerted(`a${i}`, 0);
    expect(d.recentlyAlerted("a999", 1000)).toBe(true);
    expect(d.recentlyAlerted("a999", 3600_000)).toBe(false);
  });
});

describe("Übernahme aus dem Ordner", () => {
  let pg: PGlite;
  let s: { db: Db; securityLog: SecurityLog };
  let dir: string;
  let detector: ScanDetector;

  beforeEach(async () => {
    pg = new PGlite();
    await runMigrations({
      exec: (sql) => pg.exec(sql),
      appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    });
    const db = drizzle(pg, { schema }) as unknown as Db;
    s = { db, securityLog: new SecurityLog(db, { notify: async () => {} }) };
    dir = await mkdtemp(join(tmpdir(), "crm-verbindungen-"));
    detector = new ScanDetector();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await pg.close();
  });

  const file = () => join(dir, "access.log");
  const rows = () => s.db.select().from(schema.connections).orderBy(asc(schema.connections.id));
  const state = async () => (await s.db.select().from(schema.sourceState).where(eq(schema.sourceState.source, CONNECTION_SOURCE)))[0];

  it("übernimmt neue Zeilen ab der gespeicherten Stelle, unvollständige erst, wenn sie fertig sind", async () => {
    const lines = [caddyLine({ uri: "/" }), "kaputt{", caddyLine({ uri: "/assets/app.js?v=1" }), "", caddyLine({ uri: "/login", status: 404 })];
    await writeFile(file(), `${lines.join("\n")}\n${caddyLine({ uri: "/halb" }).slice(0, 40)}`);
    expect(await ingestConnections(s, dir, detector)).toEqual({ inserted: 3, skipped: 1, alerts: 0 });
    expect((await rows()).map((r) => r.path)).toEqual(["/", "/assets/app.js", "/login"]);

    // Nichts Neues: nichts doppelt
    expect(await ingestConnections(s, dir, detector)).toEqual({ inserted: 0, skipped: 0, alerts: 0 });

    // Die halbe Zeile wird fertig geschrieben
    await appendFile(file(), `${caddyLine({ uri: "/halb" }).slice(40)}\n`);
    expect((await ingestConnections(s, dir, detector)).inserted).toBe(1);
    const all = await rows();
    expect(all.map((r) => r.path)).toEqual(["/", "/assets/app.js", "/login", "/halb"]);
    expect(all[2]).toMatchObject({ ip: "203.0.113.7", country: "CH", method: "GET", status: 404, bytes: 1234, durationMs: 2, cfRay: "8e1f2a3b4c5d6e7f-ZRH" });

    const st = await state();
    const size = (await stat(file())).size;
    expect(st?.cursor).toMatchObject({ offset: size, skip: false, lastLineAt: new Date(BASE_TS * 1000).toISOString() });
    expect(typeof (st?.cursor as { ino?: unknown }).ino).toBe("string");
  });

  it("liest beim Rollen zuerst den Rest der alten Datei, dann die neue von vorne", async () => {
    await writeFile(file(), `${caddyLine({ uri: "/eins" })}\n`);
    expect((await ingestConnections(s, dir, detector)).inserted).toBe(1);

    // Noch nicht übernommene Zeilen, dann rollt Caddy: umbenennen, neue Datei
    await appendFile(file(), `${caddyLine({ uri: "/zwei" })}\n${caddyLine({ uri: "/drei" })}`); // letzte Zeile ohne Zeilenende
    await rename(file(), join(dir, "access-2026-11-25T09-00-00.000.log"));
    await writeFile(join(dir, "access-2026-11-24T09-00-00.000.log"), `${caddyLine({ uri: "/alt-fremd" })}\n`); // andere Inode: bleibt liegen
    await writeFile(file(), `${caddyLine({ uri: "/vier" })}\n${caddyLine({ uri: "/fuenf" })}\n`);

    expect(await ingestConnections(s, dir, detector)).toEqual({ inserted: 4, skipped: 0, alerts: 0 });
    expect((await rows()).map((r) => r.path)).toEqual(["/eins", "/zwei", "/drei", "/vier", "/fuenf"]);
    const ino = (await stat(file(), { bigint: true })).ino.toString();
    expect((await state())?.cursor).toMatchObject({ ino, offset: (await stat(file())).size });

    // Gekürzt statt gerollt: wieder von vorne
    await writeFile(file(), `${caddyLine({ uri: "/sechs" })}\n`);
    expect((await ingestConnections(s, dir, detector)).inserted).toBe(1);
    expect((await rows()).at(-1)?.path).toBe("/sechs");
  });

  it("überspringt überlange Zeilen, auch über eine Portion von 1 MiB hinaus", async () => {
    const huge = `{"ts":${BASE_TS},"x":"${"y".repeat(1_200_000)}"}`;
    await writeFile(file(), `${caddyLine({ uri: "/vorher" })}\n${huge}\n${caddyLine({ uri: "/nachher" })}\n`);
    let total = { inserted: 0, skipped: 0 };
    for (let i = 0; i < 3; i++) {
      const r = await ingestConnections(s, dir, detector);
      total = { inserted: total.inserted + r.inserted, skipped: total.skipped + r.skipped };
    }
    expect(total).toEqual({ inserted: 2, skipped: 1 });
    expect((await rows()).map((r) => r.path)).toEqual(["/vorher", "/nachher"]);
  });

  it("meldet einen fehlenden Ordner oder eine fehlende Datei im Lebenszeichen, ohne abzubrechen", async () => {
    const r = await runConnectionIngest(s, dir, detector);
    expect(r.error).toMatch(/access\.log/);
    expect(await state()).toMatchObject({ lastError: expect.stringMatching(/access\.log/) });
    expect((await runConnectionIngest(s, join(dir, "fehlt"), detector)).error).toMatch(/nicht gefunden/);

    await writeFile(file(), `${caddyLine()}\n`);
    expect(await runConnectionIngest(s, dir, detector)).toMatchObject({ inserted: 1 });
    const st = await state();
    expect(st?.lastError).toBeNull();
    expect(st?.lastRunAt).toBeInstanceOf(Date);
  });

  it("meldet auffällig viele abgelehnte Anfragen einer Adresse höchstens einmal pro Stunde", async () => {
    const scan = Array.from({ length: 45 }, (_, i) => caddyLine({ ts: BASE_TS + i, ip: "192.0.2.66", country: "NL", uri: `/wp-login.php?i=${i}`, status: 404, ua: "sqlmap/1.8" }));
    const normal = Array.from({ length: 50 }, (_, i) => caddyLine({ ts: BASE_TS + i, ip: "203.0.113.8", status: 200 }));
    const few = Array.from({ length: 39 }, (_, i) => caddyLine({ ts: BASE_TS + i, ip: "203.0.113.9", status: 403 }));
    await writeFile(file(), `${[...scan, ...normal, ...few].join("\n")}\n`);
    expect(await ingestConnections(s, dir, detector)).toMatchObject({ inserted: 134, alerts: 1 });

    const events = await s.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "scan.suspected"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ severity: "warn", ip: "192.0.2.66", country: "NL", userAgent: "sqlmap/1.8", details: { count: 45, minutes: 10 } });
    const alerts = await s.db.select().from(schema.alerts).where(eq(schema.alerts.securityEventId, events[0]!.id));
    expect(alerts[0]?.title).toBe("Auffällig viele abgelehnte Anfragen von einer Adresse");

    // Weiter gescannt: keine zweite Meldung innert einer Stunde, auch nicht nach einem Neustart (neuer Zähler)
    await appendFile(file(), `${scan.join("\n")}\n`);
    expect((await ingestConnections(s, dir, new ScanDetector())).alerts).toBe(0);
    expect(await s.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "scan.suspected"))).toHaveLength(1);
  });

  it("löscht nach 90 Tagen und vermerkt die Löschung", async () => {
    const now = new Date("2026-11-25T12:00:00Z");
    const day = 86_400_000;
    const base = { method: "GET", path: "/", status: 200 };
    await s.db.insert(schema.connections).values([
      { ...base, at: new Date(now.getTime() - 91 * day) },
      { ...base, at: new Date(now.getTime() - 90 * day - 1000) },
      { ...base, at: new Date(now.getTime() - 89 * day) },
      { ...base, at: new Date(now.getTime() - day) },
    ]);
    expect(await deleteOldConnections(s, now)).toBe(2);
    expect(await rows()).toHaveLength(2);
    const [event] = await s.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "connections.retention"));
    expect(event?.details).toEqual({ deleted: 2, olderThan: new Date(now.getTime() - 90 * day).toISOString() });
    // Nichts mehr zu löschen: kein weiterer Vermerk
    expect(await deleteOldConnections(s, now)).toBe(0);
    expect(await s.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "connections.retention"))).toHaveLength(1);
    // Ausserhalb des Aufbewahrungsvorgangs bleibt Löschen verboten
    await expect(pg.query("DELETE FROM connections")).rejects.toThrow(/nur ergänzbar/);
  });

  it("läuft regelmässig und hält beim Stoppen sauber an", async () => {
    await writeFile(file(), `${caddyLine({ uri: "/a" })}\n`);
    const stop = startConnectionIngest(s, dir, { intervalMs: 10 });
    await vi.waitFor(async () => expect(await rows()).toHaveLength(1), { timeout: 5000 });
    await appendFile(file(), `${caddyLine({ uri: "/b" })}\n`);
    await vi.waitFor(async () => expect(await rows()).toHaveLength(2), { timeout: 5000 });
    await stop();
    await appendFile(file(), `${caddyLine({ uri: "/c" })}\n`);
    await new Promise((r) => setTimeout(r, 100));
    expect(await rows()).toHaveLength(2);
  });
});
