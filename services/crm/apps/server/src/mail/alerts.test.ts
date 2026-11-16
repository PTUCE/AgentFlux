/**
 * Mail-Warnungen: welche Warnungen per Mail gehen, Sammeln (20 Sekunden, sofort ab 50), langsamer Takt ab mehr als
 * 10 Mails pro Stunde, nichts geht verloren, Empfänger, ausgeschalteter Mailversand, Fehler beim Versand, keine
 * Geheimnisse im Text.
 * Nie ein echter Versand: Adresse auflösen und Versand sind Attrappen, die Zeit läuft über eine eigene Uhr.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env } from "../testing/harness.ts";
import { ALERT_KINDS, MAIL_ALERT_KINDS, SecurityLog, type AlertInfo, type SecurityEventInput } from "../security/securityLog.ts";
import { updateSection } from "../settings/store.ts";
import { AlertMailer, alertMailSubject, alertMailText, BATCH_DELAY_MS, RETRY_MS, SLOW_DELAY_MS, validRecipients } from "./alerts.ts";
import { setTransportFactoryForTests } from "./smtp.ts";

vi.mock("../settings/connections.ts", async (original) => ({ ...(await original<object>()), resolvePublic: async () => "203.0.113.25" }));

const T0 = Date.UTC(2026, 10, 25, 9, 0, 0); // 25.11.2026 10:00 Schweizer Zeit
const MIN = 60_000;

/** Uhr mit Zeitgebern, die nur beim Vorstellen laufen. */
class Clock {
  t = T0;
  private id = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  set = (fn: () => void, ms: number) => {
    const id = ++this.id;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  };
  clear = (id: unknown) => void this.timers.delete(id as number);
  async advance(ms: number, mailer: AlertMailer) {
    const target = this.t + ms;
    for (;;) {
      await mailer.idle();
      const next = [...this.timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await mailer.idle();
    }
    this.t = target;
  }
}

let env: Env;
let clock: Clock;
let mailer: AlertMailer;
let log: SecurityLog;
let sent: Record<string, unknown>[];
let failNext: number;
let alexId: string;

const smtp = (values: Record<string, unknown> = {}, secrets: Record<string, string | null> = { password: "smtp-geheim" }) =>
  updateSection(env.db, env.services.fieldKey, alexId, "smtp", { enabled: true, host: "smtp.beispiel.test", port: 465, user: "crm@beispiel.test", from: "crm@beispiel.test", recipients: "", ...values }, secrets);

const hostEvent = (kind: string, severity: "warn" | "high", details: Record<string, unknown>, ip: string | null = null): SecurityEventInput => ({
  kind: `host.${kind}`,
  severity,
  ip,
  details: { key: null, op: null, paths: [], count: 1, exe: null, comm: null, cmd: null, user: null, uid: null, pid: null, terminal: null, success: null, detail: null, at: "2026-11-25T09:00:00.000Z", last: null, ...details },
});

/** Anmeldung am Server; ip null = ohne Adresse (Konsole). Warnung nur ohne IP oder erste erfolgreiche von einer Adresse. */
const login = (user: string, ip: string | null, success: boolean, at = "2026-11-25T09:00:00.000Z") =>
  hostEvent("anmeldung", success ? "warn" : "high", { user, success, at, terminal: ip ? "ssh" : "tty1", uid: "1000", pid: 4242 }, ip);

/** Jedes Mal eine noch nie gesehene Adresse (Dokumentationsbereich), damit jede Anmeldung eine Warnung auslöst. */
let ipSeq = 0;
const freshIp = () => `2001:db8::${(++ipSeq).toString(16)}`;

beforeEach(async () => {
  env = await setup();
  await bootstrapSuperadmin(env);
  alexId = (await env.db.select().from(schema.users).where(eq(schema.users.email, "alex@example.org")))[0]!.id;
  sent = [];
  failNext = 0;
  setTransportFactoryForTests(async () => ({
    sendMail: async (m) => {
      if (failNext > 0) {
        failNext--;
        throw Object.assign(new Error("451 später"), { responseCode: 451 });
      }
      sent.push(m);
    },
    close: () => {},
  }));
  clock = new Clock();
  mailer = new AlertMailer({ db: env.db, fieldKey: env.services.fieldKey, origin: "https://crm.test", now: clock.now, setTimer: clock.set, clearTimer: clock.clear });
  log = new SecurityLog(env.db, mailer);
  await smtp();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Sammeln und Betreff", () => {
  it("schickt 20 Sekunden nach der ersten Warnung eine einzige Mail mit allem", async () => {
    await log.record({ kind: "login.new_country", severity: "warn", userId: alexId, ip: "203.0.113.7", country: "DE" });
    await clock.advance(10_000, mailer);
    await log.record(hostEvent("datei", "high", { key: "secrets", op: "lesen", paths: ["/srv/crm-data/secrets/server.env"], exe: "/usr/bin/cat", comm: "cat", cmd: "cat /srv/crm-data/secrets/server.env", user: "admin" }));
    await log.record({ kind: "device.pending", severity: "warn", userId: alexId, ip: "203.0.113.7", country: "CH" });
    await log.record({ kind: "login.ok", severity: "info", userId: alexId }); // keine Warnung
    await clock.advance(9_999, mailer);
    expect(sent).toHaveLength(0);
    await clock.advance(1, mailer);
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m).toMatchObject({ to: ["alex@example.org"], subject: "CRM: 3 Warnungen (1 hoch)", from: { address: "crm@beispiel.test" }, priority: "high" });
    // Keine unsichtbaren Kopfzeilen, die die Mail als automatisch kennzeichnen
    expect(m.headers).toBeUndefined();
    const text = String(m.text);
    expect(text).toContain("Anmeldung aus einem neuen Land");
    expect(text).toContain("Zugriff auf eine geschützte Datei auf dem Server");
    expect(text).toContain("Neues Gerät wartet auf Freigabe");
    expect(text).toContain("Person: Alex");
    expect(text).toContain("Land: DE");
    expect(text).toContain("Ereignis: login.new_country");
    expect(text).toContain("Pfade: /srv/crm-data/secrets/server.env");
    expect(text).toContain("Programm: /usr/bin/cat");
    expect(text).toMatch(/Sicherheitszentrale: https:\/\/crm\.test\/crm\/#\/sicherheit\nDiese Mail wurde automatisch vom AgentFlux CRM erzeugt\.$/);
    expect(mailer.status()).toEqual({ enabled: true, lastSentAt: new Date(T0 + BATCH_DELAY_MS).toISOString(), lastError: null });
    // Danach nichts mehr
    await clock.advance(10 * MIN, mailer);
    expect(sent).toHaveLength(1);
  });

  it("nennt eine einzelne Warnung im Betreff", async () => {
    await log.record(login("admin", "203.0.113.7", true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent[0]).toMatchObject({ subject: "CRM-Warnung: Anmeldung am Server" });
    expect(sent[0]!.priority).toBeUndefined(); // nur bei hoher Stufe dringend
    expect(alertMailSubject([{ severity: "high", title: "A" }, { severity: "warn", title: "B" }])).toBe("CRM: 2 Warnungen (1 hoch)");
    expect(alertMailSubject([{ severity: "warn", title: "A" }, { severity: "warn", title: "B" }])).toBe("CRM: 2 Warnungen (0 hoch)");
  });

  it("schickt sofort, sobald 50 Warnungen warten", async () => {
    for (let i = 0; i < 49; i++) await log.record(login("admin", freshIp(), true));
    await clock.advance(0, mailer);
    expect(sent).toHaveLength(0);
    await log.record(login("root", null, false));
    await clock.advance(0, mailer);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("CRM: 50 Warnungen (1 hoch)");
    expect(String(sent[0]!.text)).toContain("Anmeldungen am Server von einer neuen Adresse oder ohne IP: 50, davon 1 fehlgeschlagen");
  });

  it("listet Anmeldungen am Server kompakt, alle in einer Mail, nur neue Adressen und ohne IP", async () => {
    await log.record(login("admin", "203.0.113.7", true, "2026-11-25T09:00:00.000Z"));
    await log.record(login("root", "192.0.2.66", false, "2026-11-25T09:00:05.000Z")); // fehlgeschlagen: keine Warnung
    await log.record(login("admin", "203.0.113.7", true, "2026-11-25T09:00:09.000Z")); // bekannte Adresse: keine Warnung
    await log.record(login("root", null, false, "2026-11-25T09:00:12.000Z")); // Konsole: Warnung
    await log.record(login("admin", "198.51.100.4", true, "2026-11-25T09:00:15.000Z"));
    await clock.advance(BATCH_DELAY_MS, mailer);
    const text = String(sent[0]!.text);
    expect(sent[0]!.subject).toBe("CRM: 3 Warnungen (1 hoch)");
    expect(text).toContain(
      [
        "Anmeldungen am Server von einer neuen Adresse oder ohne IP: 3, davon 1 fehlgeschlagen",
        "25.11.2026, 10:00:00 · admin · 203.0.113.7 · ok",
        "25.11.2026, 10:00:12 · root · ohne IP · fehlgeschlagen",
        "25.11.2026, 10:00:15 · admin · 198.51.100.4 · ok",
      ].join("\n"),
    );
    // Im Protokoll stehen trotzdem alle fünf
    expect(await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "host.anmeldung"))).toHaveLength(5);
  });
});

describe("Welche Warnungen per Mail gehen", () => {
  const alertsOf = async (kind: string) =>
    (await env.db.select({ title: schema.alerts.title }).from(schema.alerts).innerJoin(schema.securityEvents, eq(schema.securityEvents.id, schema.alerts.securityEventId)).where(eq(schema.securityEvents.kind, kind))).map((r) => r.title);

  it("die Liste der Arten mit Mail ist festgelegt", () => {
    expect([...MAIL_ALERT_KINDS].sort()).toEqual(
      [
        "access.bulk",
        "account.locked",
        "app.signature_invalid",
        "board.manual_moves",
        "chain.broken",
        "device.pending",
        "host.anmeldung",
        "host.datei",
        "host.flut",
        "host.stumm",
        "host.ueberwachung",
        "login.new_country",
        "passkey.counter_regression",
        "recovery.used",
        "user.deleted",
        "user.role_changed",
      ].sort(),
    );
    expect(ALERT_KINDS.filter((k) => !MAIL_ALERT_KINDS.includes(k)).sort()).toEqual(["bexio.connected", "scan.suspected", "settings.secret_changed"]);
    expect(ALERT_KINDS).not.toContain("login.superadmin");
  });

  it("Anmeldung eines Superadmins am CRM: keine Warnung; Zugangsdaten, Bexio, Scan: Warnung ohne Mail", async () => {
    await log.record({ kind: "login.superadmin", severity: "info", userId: alexId, ip: "203.0.113.7", country: "CH" });
    await log.record({ kind: "settings.secret_changed", severity: "warn", userId: alexId, details: { section: "smtp", secrets: ["password"] } });
    await log.record({ kind: "bexio.connected", severity: "warn", userId: alexId });
    await log.record({ kind: "scan.suspected", severity: "warn", ip: "192.0.2.66", details: { count: 45, minutes: 10 } });
    expect(await alertsOf("login.superadmin")).toEqual([]);
    expect(await alertsOf("settings.secret_changed")).toEqual(["Zugangsdaten in den Einstellungen geändert"]);
    expect(await alertsOf("bexio.connected")).toEqual(["Bexio-Verbindung hergestellt"]);
    expect(await alertsOf("scan.suspected")).toEqual(["Auffällig viele abgelehnte Anfragen von einer Adresse"]);
    expect(mailer.pending).toBe(0);
    await clock.advance(10 * MIN, mailer);
    expect(sent).toHaveLength(0);
  });

  it("SSH: erste Anmeldung von einer Adresse mit Mail, dieselbe Adresse und fehlgeschlagene nur im Protokoll", async () => {
    await log.record(login("admin", "203.0.113.7", true));
    expect(mailer.pending).toBe(1);
    await log.record(login("admin", "203.0.113.7", true));
    await log.record(login("root", "192.0.2.66", false));
    await log.record(login("root", "192.0.2.66", false));
    expect(mailer.pending).toBe(1);
    expect(await alertsOf("host.anmeldung")).toHaveLength(1);
    expect(await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "host.anmeldung"))).toHaveLength(4);
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("CRM-Warnung: Anmeldung am Server");
    expect(String(sent[0]!.text)).not.toContain("192.0.2.66");
  });

  it("Datei: im Container keine Warnung, direkt auf dem Server Warnung mit Mail", async () => {
    await log.record(hostEvent("datei", "high", { key: "secrets", op: "lesen", paths: ["/run/crm/field.key"], exe: "/usr/local/bin/node", comm: "node", uid: "1000", detail: "im Container" }));
    expect(await alertsOf("host.datei")).toEqual([]);
    expect(mailer.pending).toBe(0);
    await log.record(hostEvent("datei", "high", { key: "secrets", op: "lesen", paths: ["/srv/crm-data/secrets/server.env"], exe: "/usr/bin/cat", comm: "cat", uid: "0" }));
    expect(await alertsOf("host.datei")).toEqual(["Zugriff auf eine geschützte Datei auf dem Server"]);
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.text)).toContain("Pfade: /srv/crm-data/secrets/server.env");
    expect(String(sent[0]!.text)).not.toContain("/run/crm/field.key");
  });
});

describe("Text der Mail", () => {
  const alert = (id: number, kind: string, severity: "info" | "warn" | "high", title: string, event: Partial<AlertInfo["event"]> = {}): AlertInfo => ({
    id,
    severity,
    title,
    createdAt: new Date("2026-11-25T09:01:30.000Z"),
    event: { id: id + 100, kind, userId: null, ip: null, country: null, details: {}, ...event },
  });

  it("hat eine feste, lesbare Form (Beispiel)", () => {
    const text = alertMailText(
      [
        alert(1, "host.datei", "high", "Zugriff auf eine geschützte Datei auf dem Server", {
          details: { key: "secrets", op: "lesen", paths: ["/srv/crm-data/secrets/server.env", "/srv/crm-data/secrets/database_url"], count: 2, exe: "/usr/bin/cat", comm: "cat", cmd: "cat /srv/crm-data/secrets/server.env", user: "admin", at: "2026-11-25T09:00:12.000Z" },
        }),
        alert(2, "login.new_country", "warn", "Anmeldung aus einem neuen Land", { userId: "u1", ip: "203.0.113.7", country: "DE", details: { reason: "x" } }),
        alert(3, "host.anmeldung", "warn", "Anmeldung am Server", { ip: "203.0.113.7", details: { user: "admin", success: true, count: 1, at: "2026-11-25T09:00:03.000Z" } }),
        alert(4, "host.anmeldung", "high", "Anmeldung am Server", { ip: null, details: { user: "root", success: false, count: 5, at: "2026-11-25T09:00:40.000Z" } }),
        alert(5, "host.stumm", "high", "Server-Überwachung meldet sich nicht", { details: { lastSeenAt: "2026-11-25T08:55:00.000Z", minutes: 5 } }),
      ],
      { origin: "https://crm.forms.example.test/", names: new Map([["u1", "Alex"]]) },
    );
    expect(text).toBe(
      [
        "Das AgentFlux CRM meldet 5 Warnungen (3 hoch).",
        "",
        "[hoch] Zugriff auf eine geschützte Datei auf dem Server",
        "Warum: Zugriff auf eine geschützte Datei direkt auf dem Server, nicht durch das CRM selbst.",
        "Zeit: 25.11.2026, 10:00:12",
        "Was: Datei, lesen",
        "Pfade: /srv/crm-data/secrets/server.env, /srv/crm-data/secrets/database_url",
        "Programm: /usr/bin/cat",
        "Befehl: cat /srv/crm-data/secrets/server.env",
        "Person: admin",
        "Anzahl: 2",
        "",
        "[Warnung] Anmeldung aus einem neuen Land",
        "Warum: Anmeldung aus einem Land, aus dem sich dieses Konto bisher nicht angemeldet hat.",
        "Zeit: 25.11.2026, 10:01:30",
        "Ereignis: login.new_country",
        "Person: Alex",
        "IP: 203.0.113.7",
        "Land: DE",
        "",
        "[hoch] Server-Überwachung meldet sich nicht",
        "Warum: Die Server-Überwachung meldet sich seit 5 Minuten nicht mehr.",
        "Zeit: 25.11.2026, 10:01:30",
        "Was: Überwachung stumm",
        "Letztes Lebenszeichen: 25.11.2026, 09:55:00",
        "",
        "Anmeldungen am Server von einer neuen Adresse oder ohne IP: 2, davon 1 fehlgeschlagen",
        "25.11.2026, 10:00:03 · admin · 203.0.113.7 · ok",
        "25.11.2026, 10:00:40 · root · ohne IP · fehlgeschlagen (5×)",
        "",
        "Sicherheitszentrale: https://crm.forms.example.test/crm/#/sicherheit",
        "Diese Mail wurde automatisch vom AgentFlux CRM erzeugt.",
      ].join("\n"),
    );
  });

  it("enthält keine Kundendaten, Tokens oder Zugangsdaten", async () => {
    const cmd =
      "mysql --password=geheim123 -h db; curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl' https://user:pw@crm.test/api/v1/stream?t=ticket-geheim; API_TOKEN=tok_9f8e7d6c5b4a3210fedcba9876543210 ./x";
    await log.record(hostEvent("datei", "high", { cmd, detail: "secret=hunter2", paths: ["/etc/shadow"], user: "admin" }));
    await log.record({
      kind: "access.bulk",
      severity: "high",
      userId: alexId,
      ip: "203.0.113.7",
      details: { deal: "Kundin Muster", email: "kundin@beispiel.test", link: "https://crm.test/crm/#/einladung/TOKEN123", token: "abc-geheim" },
    });
    await clock.advance(BATCH_DELAY_MS, mailer);
    const all = `${String(sent[0]!.subject)}\n${String(sent[0]!.text)}`;
    for (const secret of ["geheim123", "eyJhbGciOiJIUzI1NiJ9", "c2lnbmF0dXJl", "user:pw", "ticket-geheim", "tok_9f8e7d6c5b4a3210", "hunter2", "Kundin", "kundin@", "TOKEN123", "abc-geheim", "smtp-geheim", "einladung"]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain("Befehl: mysql --password=*** -h db; curl -H 'Authorization: Bearer ***");
    expect(all).toContain("https://***@crm.test/api/v1/stream?***");
    expect(all).toContain("Auffällig viele geöffnete Karten in kurzer Zeit");
  });

  it("entfernt Steuer- und Richtungszeichen", () => {
    const text = alertMailText([alert(1, "host.datei", "high", "T", { details: { user: "evil\r\nBcc: x@y.ch", cmd: "ls \u202eexe.txt", paths: [] } })], { origin: "https://crm.test" });
    expect(text).toContain("Person: evil  Bcc: x@y.ch");
    expect(text).not.toMatch(/[\r\u202e]/);
  });
});

describe("Empfänger", () => {
  it("prüft jede Adresse der Liste einzeln", () => {
    expect(validRecipients(["a@beispiel.test", "kaputt", "A@beispiel.test", "x@y.ch\r\nBcc: z@q.ch", "b@beispiel.test", "<c@d.ch>"])).toEqual(["a@beispiel.test", "b@beispiel.test"]);
  });

  it("nimmt die Liste aus den Einstellungen", async () => {
    await smtp({ recipients: "sicherheit@beispiel.test, it@beispiel.test;sicherheit@beispiel.test" });
    await log.record(login("admin", "203.0.113.7", true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent[0]!.to).toEqual(["sicherheit@beispiel.test", "it@beispiel.test"]);
  });

  it("sonst alle aktiven Superadmins, keine anderen Konten", async () => {
    await env.db.insert(schema.users).values([
      { name: "Zora", email: "zora@example.org", role: "superadmin", active: true },
      { name: "Alt", email: "alt@example.org", role: "superadmin", active: false },
      { name: "Ada", email: "ada@example.org", role: "admin", active: true },
    ]);
    await log.record(login("admin", "203.0.113.7", true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect([...(sent[0]!.to as string[])].sort()).toEqual(["alex@example.org", "zora@example.org"]);
  });
});

describe("Mailversand aus oder unvollständig", () => {
  it("schickt nichts und meldet es nur auf der Konsole", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await smtp({ enabled: false }, {});
    await log.record(login("admin", "203.0.113.7", true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/ausgeschaltet/));
    expect(mailer.pending).toBe(0);
    expect(mailer.status().lastError).toBeNull();

    await smtp({ enabled: true }, { password: null });
    await log.record(login("admin", freshIp(), true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/nicht eingerichtet/));
  });
});

describe("Viele Warnungen", () => {
  it("schickt ab mehr als 10 Mails pro Stunde nur noch alle 5 Minuten, ohne etwas wegzulassen", async () => {
    for (let i = 0; i < 11; i++) {
      await log.record(login("skript", freshIp(), true));
      await clock.advance(BATCH_DELAY_MS + 1000, mailer);
    }
    expect(sent).toHaveLength(11);
    expect(mailer.isSlow()).toBe(true);
    const lastSent = clock.t - 1000;

    // Langsamer Takt: alles sammelt sich bis 5 Minuten nach der letzten Mail
    for (let i = 0; i < 30; i++) {
      await log.record(login("skript", freshIp(), true));
      await clock.advance(5_000, mailer);
    }
    await log.record(login("root", null, false));
    await log.record(hostEvent("datei", "high", { paths: ["/etc/shadow"], user: "root" }));
    expect(sent).toHaveLength(11);
    await clock.advance(lastSent + SLOW_DELAY_MS - clock.t - 1, mailer);
    expect(sent).toHaveLength(11);
    await clock.advance(1, mailer);
    expect(sent).toHaveLength(12);
    expect(sent[11]!.subject).toBe("CRM: 32 Warnungen (2 hoch)");
    const text = String(sent[11]!.text);
    expect(text).toContain("Mails kommen höchstens alle 5 Minuten");
    expect(text).toContain("Anmeldungen am Server von einer neuen Adresse oder ohne IP: 31, davon 1 fehlgeschlagen");
    expect(text.match(/ · skript · /g)).toHaveLength(30);

    // Nach einer ruhigen Stunde wieder der normale Takt
    await clock.advance(61 * MIN, mailer);
    expect(mailer.isSlow()).toBe(false);
    await log.record(login("admin", freshIp(), true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(13);
    expect(String(sent[12]!.text)).not.toContain("höchstens alle 5 Minuten");
  });
});

describe("Fehler beim Versand", () => {
  it("wirft nie in record(), meldet den Fehler und verschickt später alles", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    failNext = 1;
    await expect(log.record(login("admin", "203.0.113.7", true))).resolves.toBeTypeOf("number");
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(0);
    expect(mailer.status()).toEqual({ enabled: true, lastSentAt: null, lastError: "Der Mailserver hat die Mail nicht angenommen (451)." });
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/in 5 Minuten erneut/));
    expect(mailer.pending).toBe(1);

    await log.record(login("root", null, false));
    await clock.advance(RETRY_MS - 1, mailer);
    expect(sent).toHaveLength(0);
    await clock.advance(1, mailer);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("CRM: 2 Warnungen (1 hoch)");
    expect(mailer.status()).toMatchObject({ lastError: null, lastSentAt: new Date(clock.t).toISOString() });
  });

  it("eine Warnung, die der Notifier nicht annimmt, hält das Protokoll nicht auf", async () => {
    const broken = new SecurityLog(env.db, {
      notify: () => {
        throw new Error("kaputt");
      },
    });
    await expect(broken.record({ kind: "chain.broken", severity: "high" })).resolves.toBeTypeOf("number");
  });
});

describe("Herunterfahren", () => {
  it("verschickt Wartendes sofort und nimmt danach nichts mehr an", async () => {
    await log.record(login("admin", "203.0.113.7", true));
    await mailer.close(5_000);
    expect(sent).toHaveLength(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await log.record(login("admin", freshIp(), true));
    await clock.advance(BATCH_DELAY_MS, mailer);
    expect(sent).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Mail-Warnungen schon beendet/));
  });
});
