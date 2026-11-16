import { describe, expect, it, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import * as schema from "./schema.ts";
import { runMigrations } from "./migrate.ts";

let pg: PGlite;
let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
  pg = new PGlite();
  const applied = await runMigrations({
    exec: (sql) => pg.exec(sql),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  expect(applied).toEqual(["0001_init", "0002_settings", "0003_sync", "0004_connections", "0005_contact_index", "0006_sync_lease", "0007_invoice_name_match", "0008_timeline", "0009_nachfassen", "0010_zoom_attendance", "0011_attendance_abgesagt", "0012_invoice_contact", "0013_inbox_selfcheck", "0014_card_note", "0015_user_deleted", "0016_spalten_nachgefasst_nicht_erschienen", "0017_erinnerungen", "0018_erinnerungen_tage", "0019_achtung"]);
  db = drizzle(pg, { schema });
});

describe("Migrationen", () => {
  it("legen die Spalten des Boards in der richtigen Reihenfolge an", async () => {
    const rows = await db.select().from(schema.stages).orderBy(asc(schema.stages.position));
    expect(rows.map((r) => r.name)).toEqual([
      "Neue Anfrage",
      "Kennenlerngespräch gebucht",
      "Nicht erschienen",
      "Kennenlerngespräch geführt",
      "Angebot verschickt",
      "Nachfassen",
      "Nachgefasst",
      "Gewonnen / Auftrag bestätigt",
      "Bezahlt",
      "Verloren",
    ]);
  });

  it("wenden nichts doppelt an", async () => {
    const again = await runMigrations({
      exec: (sql) => pg.exec(sql),
      appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    });
    expect(again).toEqual([]);
  });
});

describe("Einstellungen", () => {
  it("speichern Werte als JSON und Zugangsdaten nur als Bytes", async () => {
    await db.insert(schema.settings).values({ section: "imap", value: { host: "mail.example.org", port: 993 } });
    await db.insert(schema.settingSecrets).values({ name: "imap.password", valueEnc: new Uint8Array([1, 2, 3]) });
    const [row] = await db.select().from(schema.settings).where(eq(schema.settings.section, "imap"));
    expect(row?.value).toEqual({ host: "mail.example.org", port: 993 });
    await expect(pg.query("INSERT INTO settings (section) VALUES ('unbekannt')")).rejects.toThrow();
    await expect(pg.query("INSERT INTO setting_secrets (name, value_enc) VALUES ('kein Name', '\x01')")).rejects.toThrow();
  });
});

describe("Schema", () => {
  it("speichert Personen, Geräte und Sitzungen", async () => {
    const [user] = await db.insert(schema.users).values({ name: "Test", email: "test@example.org", role: "superadmin" }).returning();
    expect(user?.id).toBeTruthy();
    await db.insert(schema.devices).values({
      id: "dev-1",
      userId: user!.id,
      publicKey: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      fingerprint: "AAAA-BBBB-CCCC-DDDD",
      status: "pending",
    });
    await db.insert(schema.sessions).values({
      idHash: new Uint8Array([1, 2, 3]),
      userId: user!.id,
      deviceId: "dev-1",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.deviceId, "dev-1"));
    expect(Array.from(session!.idHash)).toEqual([1, 2, 3]);
  });

  it("lehnt unbekannte Rollen ab", async () => {
    await expect(pg.query("INSERT INTO users (name, email, role) VALUES ('x', 'x@example.org', 'gott')")).rejects.toThrow();
  });
});

describe("Abgleich", () => {
  it("hat eine Sperre je Quelle und prüft das Feld der Absenderprüfung", async () => {
    await db.insert(schema.sourceState).values({ source: "postfach", leaseUntil: new Date(Date.now() + 60_000), leaseOwner: "test:1" });
    const [row] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, "postfach"));
    expect(row).toMatchObject({ leaseOwner: "test:1" });
    const email = { messageId: "<m1@x>", folder: "INBOX", direction: "ein" as const, receivedAt: new Date(), kind: "eingang", status: "ignoriert" as const };
    await db.insert(schema.emails).values({ ...email, senderCheck: "eigen:cyon" });
    await db.insert(schema.emails).values({ ...email, messageId: "<m2@x>", senderCheck: null });
    await expect(pg.query("INSERT INTO emails (message_id, folder, direction, received_at, kind, status, sender_check) VALUES ('<m3@x>', 'INBOX', 'ein', now(), 'x', 'ignoriert', 'eigen:vielleicht')")).rejects.toThrow();
  });
});

describe("Protokolle sind nur ergänzbar", () => {
  async function insertEvent() {
    const res = await pg.query<{ id: number }>(
      "INSERT INTO security_events (kind, severity, prev_hash, hash) VALUES ('test', 'info', '\\x00', gen_random_uuid()::text::bytea) RETURNING id",
    );
    return res.rows[0]!.id;
  }

  it("verbieten Ändern und Löschen", async () => {
    const id = await insertEvent();
    await expect(pg.query("UPDATE security_events SET kind = 'x' WHERE id = $1", [id])).rejects.toThrow(/nur ergänzbar/);
    await expect(pg.query("DELETE FROM security_events WHERE id = $1", [id])).rejects.toThrow(/nur ergänzbar/);
    await expect(pg.query("UPDATE events SET kind = 'x'")).resolves.toBeDefined(); // leer, kein Treffer
  });

  it("erlauben Löschen nur im ausdrücklichen Aufbewahrungsvorgang", async () => {
    const id = await insertEvent();
    await pg.exec(`BEGIN; SET LOCAL crm.retention = 'on'; DELETE FROM security_events WHERE id = ${Number(id)}; COMMIT;`);
    const res = await pg.query("SELECT 1 FROM security_events WHERE id = $1", [id]);
    expect(res.rows).toHaveLength(0);
    // Ausserhalb des Vorgangs gilt das Verbot weiter
    const id2 = await insertEvent();
    await expect(pg.query("DELETE FROM security_events WHERE id = $1", [id2])).rejects.toThrow(/nur ergänzbar/);
  });

  it("gilt auch für das Verbindungsprotokoll", async () => {
    const [row] = await db
      .insert(schema.connections)
      .values({ at: new Date("2026-11-25T10:00:00Z"), ip: "203.0.113.7", country: "CH", method: "GET", path: "/", status: 200, bytes: 5_000_000_000, durationMs: 12 })
      .returning();
    expect(row).toMatchObject({ method: "GET", path: "/", status: 200, bytes: 5_000_000_000, durationMs: 12, host: null, userAgent: null, cfRay: null });
    await expect(pg.query("UPDATE connections SET path = '/x' WHERE id = $1", [row!.id])).rejects.toThrow(/nur ergänzbar/);
    await expect(pg.query("DELETE FROM connections WHERE id = $1", [row!.id])).rejects.toThrow(/nur ergänzbar/);
    await pg.exec(`BEGIN; SET LOCAL crm.retention = 'on'; DELETE FROM connections WHERE id = ${Number(row!.id)}; COMMIT;`);
    expect((await pg.query("SELECT 1 FROM connections WHERE id = $1", [row!.id])).rows).toHaveLength(0);
    // Pflichtfelder
    await expect(pg.query("INSERT INTO connections (at, method, status) VALUES (now(), 'GET', 200)")).rejects.toThrow();
  });
});
