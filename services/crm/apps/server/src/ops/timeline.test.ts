/**
 * Lesbarer Verlauf: Mails mit Betreff, Termine, Rechnungen und Bewegungen in einer Zeile je Ereignis –
 * mit erfundenen Daten, ohne Netz. Die Ereignisse entstehen über dieselben Regeln wie im Betrieb.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import { senderGroup, type MailInput } from "@crm/parsers";
import type { Db } from "../db.ts";
import { encryptField } from "../fieldCrypto.ts";
import { ingestMail } from "../sync/ingest.ts";
import { applyBooking } from "../sync/signals.ts";
import { closeStale, dealById, moveDeal, STAGE } from "../sync/rules.ts";
import { bootstrapSuperadmin, setup } from "../testing/harness.ts";
import { buildTimeline, fmtAmount, fmtAppointment, type TimelineEntry } from "./timeline.ts";

type S = Parameters<typeof ingestMail>[0];
let s: S;
let db: Db;
let userId: string;

beforeEach(async () => {
  const pg = new PGlite();
  await runMigrations({
    exec: (sql) => pg.exec(sql),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  db = drizzle(pg, { schema }) as unknown as Db;
  const fieldKey = await crypto.subtle.importKey("raw", randomBytes(32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  s = { db, fieldKey, broadcaster: { publish: async () => {} } as unknown as S["broadcaster"] };
  const [u] = await db.insert(schema.users).values({ name: "Alex", email: "alex@example.org", role: "superadmin" }).returning();
  userId = u!.id;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

const d = (iso: string) => new Date(iso);
const NOW = d("2026-06-01T12:00:00Z");
const mail = (over: Partial<MailInput>): MailInput => ({
  messageId: `<${crypto.randomUUID()}@x>`,
  date: d("2026-03-02T10:00:00Z"),
  from: "",
  to: ["info@team.example.test"],
  cc: [],
  subject: "",
  text: "",
  attachments: [],
  auth: { group: senderGroup(over.from ?? ""), trusted: true, via: "dmarc" },
  ...over,
});
const form = (email: string, name: string, date: string) =>
  mail({
    date: d(date),
    from: "info@forms.example.test",
    subject: "New message from AgentFlux",
    text: `${name}\n${email}\n${email}\n079 111 22 33\nDeine Nachricht an mich: Ich suche Klarheit.\nquiz_budget: 1500_3500\n---\nPage URL: https://forms.example.test/`,
  });
const ingest = (m: MailInput) => ingestMail(s, m, null, { folder: m.from.startsWith("info@team.example.test") ? "Sent" : "INBOX", uid: null, direction: m.from.startsWith("info@team.example.test") ? "aus" : "ein", calendlyApiActive: true });

async function dealId() {
  const [row] = await db.select({ id: schema.deals.id }).from(schema.deals);
  return row!.id;
}
let uri = 0;
async function booking(at: string, over: Partial<typeof schema.bookings.$inferInsert> & { startAt: Date; kind: "kennenlernen" | "coaching" }) {
  const [b] = await db
    .insert(schema.bookings)
    .values({ calendlyUri: `https://calendly.test/${++uri}`, status: "gebucht", endAt: new Date(over.startAt.getTime() + 30 * 60_000), dealId: await dealId(), createdAt: d(at), ...over })
    .returning();
  return b!;
}
const line = (e: TimelineEntry) => `${e.title}${e.quote ? `: «${e.quote}»` : ""}${e.note ? ` (${e.note})` : ""}${e.move ? ` → ${e.move.toName}` : ""} [${e.source}]`;
const timeline = async (limit?: number) => buildTimeline(s, { dealIds: [await dealId()], now: NOW, ...(limit ? { limit } : {}) });

describe("Verlauf einer Karte", () => {
  it("erzählt den Weg von der Anfrage bis zur Zahlung, eine Zeile je Ereignis, neueste zuerst", async () => {
    await ingest(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    const id = await dealId();
    // Kennenlerngespräch gebucht, findet statt
    await applyBooking({ ...s, at: d("2026-03-03T08:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    await booking("2026-03-03T08:00:00Z", { kind: "kennenlernen", startAt: d("2026-03-05T09:00:00Z") });
    await applyBooking({ ...s, at: d("2026-03-05T09:30:00Z") }, { event: "kennenlernen", action: "vorbei", email: "anna@example.org", name: null, dealId: id }, "calendly");
    // Angebot, dann lange nichts, Nachfrage von uns („Nachgefasst“), dann ihre Antwort
    await ingest(mail({ date: d("2026-03-06T10:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Unser Gespräch", attachments: ["Angebote.pdf"] }));
    expect(await closeStale(s, d("2026-03-25T00:00:00Z"), 60, 14)).toBe(1);
    await ingest(mail({ date: d("2026-03-26T08:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Kurze Nachfrage" }));
    await ingest(mail({ date: d("2026-03-27T07:15:00Z"), from: "anna@example.org", subject: "Re: Unser Gespräch", attachments: ["foto.jpg"] }));
    // Rechnung und Zahlung
    await db.insert(schema.invoices).values({ bexioId: 1, documentNr: "RE-00123", numberKey: "123", status: "teilweise_bezahlt", currency: "CHF", total: "3600.00", paid: "1500.00", issuedAt: "2026-04-01", dealId: id });
    await moveDeal({ ...s, at: d("2026-04-03T12:00:00Z") }, (await dealById(s, id))!, STAGE.bezahlt, "bexio", { signal: "zahlung" });
    // Von Hand: Notiz und Änderung
    const noteId = crypto.randomUUID();
    await db.insert(schema.dealNotes).values({ id: noteId, dealId: id, authorId: userId, bodyEnc: await encryptField(s.fieldKey, "Sie möchte im Mai starten.", `note:${noteId}`), createdAt: d("2026-04-04T09:00:00Z") });
    await db.insert(schema.events).values([
      { dealId: id, kind: "notiz", actorUser: userId, createdAt: d("2026-04-04T09:00:00Z") },
      { dealId: id, kind: "feld_geaendert", actorUser: userId, details: { felder: ["program"] }, createdAt: d("2026-04-04T09:01:00Z") },
      { dealId: id, kind: "feld_geaendert", actorUser: userId, details: { felder: ["phone", "program"] }, createdAt: d("2026-04-04T09:03:00Z") },
    ]);

    const t = await timeline();
    expect(t.older).toBe(0);
    expect(t.entries.map(line)).toEqual([
      "Geändert: Programm, Telefon [Alex]",
      "Notiz: «Sie möchte im Mai starten.» [Alex]",
      "Zahlung erfasst (1'500 von 3'600 CHF) → Bezahlt [Bexio]",
      "Rechnung RE-00123 über 3'600 CHF (1'500 CHF bezahlt) [Bexio]",
      "Mail von ihr: «Re: Unser Gespräch» (mit Anhang · zurück in den Ablauf) → Angebot verschickt [Mail]",
      "Mail an sie: «Kurze Nachfrage» (nachgefasst) → Nachgefasst [Mail]",
      "Automatisch verschoben: 14 Tage keine Reaktion → Nachfassen [CRM]",
      "Angebot verschickt: «Unser Gespräch» → Angebot verschickt [Mail]",
      "Kennenlerngespräch vorbei (Termin war Do 5.3., 10:00 · nicht abgesagt, Teilnahme nicht bestätigt) → Kennenlerngespräch geführt [Calendly]",
      "Kennenlerngespräch gebucht für Do 5.3., 10:00 → Kennenlerngespräch gebucht [Calendly]",
      "Anfrage über das Kontaktformular (Budget 1'500–3'500) → Neue Anfrage [Mail]",
    ]);
    const first = t.entries.at(-1)!;
    expect(first).toMatchObject({ type: "anfrage", at: "2026-03-02T10:00:00.000Z", quote: null, move: { created: true, fromId: null }, byUser: false });
    expect(t.entries.find((e) => e.type === "zahlung")).toMatchObject({ dateOnly: true, tone: "ok" });
    expect(t.entries.find((e) => e.type === "rechnung")).toMatchObject({ dateOnly: true, at: "2026-04-01T12:00:00.000Z" });
    expect(t.entries.find((e) => e.type === "notiz")).toMatchObject({ byUser: true, source: "Alex" });
  });

  it("zeigt eine übernommene doppelte Karte und eine Angleichung an die Regeln mit Grund", async () => {
    await ingest(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    const id = await dealId();
    await db.insert(schema.events).values({ dealId: id, kind: "karte_zusammengefuehrt", actorSystem: "abgleich", details: { name: "Anni Beispiel", grund: "dieselbe Person" }, createdAt: d("2026-04-01T10:00:00Z") });
    await moveDeal({ ...s, at: d("2026-04-01T10:01:00Z") }, (await dealById(s, id))!, STAGE.verloren, "abgleich", { allowBack: true, signal: "angleichung", details: { grund: "nach den Regeln ohne Rückmeldung" } });
    expect((await timeline()).entries.map(line).slice(0, 2)).toEqual([
      "An den Stand der Regeln angeglichen: nach den Regeln ohne Rückmeldung → Verloren [CRM]",
      "Doppelte Karte derselben Person übernommen: Anni Beispiel (dieselbe Person) [CRM]",
    ]);
  });

  it("Termine: Absage mit Zeitpunkt aus dem Verlauf, neu gebucht, nicht erschienen von Hand, Zoom", async () => {
    await ingest(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    const id = await dealId();
    const book = (at: string) => applyBooking({ ...s, at: d(at) }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    // 1. Termin: von ihr abgesagt → Verloren
    await book("2026-03-03T08:00:00Z");
    await booking("2026-03-03T08:00:00Z", { kind: "kennenlernen", startAt: d("2026-03-05T09:00:00Z"), status: "abgesagt" });
    await applyBooking({ ...s, at: d("2026-03-04T18:00:00Z") }, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: null, dealId: id, canceledBy: "invitee" }, "calendly");
    // 2. Termin: neu gebucht, im Zoom erschienen (Mail von Zoom ohne eigene Zeile)
    await book("2026-03-10T08:00:00Z");
    await booking("2026-03-10T08:00:00Z", { kind: "kennenlernen", startAt: d("2026-03-12T09:00:00Z") });
    await moveDeal({ ...s, at: d("2026-03-12T09:01:00Z") }, (await dealById(s, id))!, STAGE.gefuehrt, "postfach", { signal: "zoom_beitritt" });
    await db.insert(schema.emails).values({ messageId: "<zoom@x>", folder: "INBOX", direction: "ein", receivedAt: d("2026-03-12T09:01:00Z"), kind: "zoom_beitritt", status: "verarbeitet", dealId: id });
    // 3. Termin (weiteres Gespräch): laut Zoom niemand da; später von Hand bestätigt
    await booking("2026-03-13T08:00:00Z", { kind: "kennenlernen", startAt: d("2026-03-20T09:00:00Z"), attendance: "nicht_erschienen" } as never);
    const [nicht] = await db.select().from(schema.stages).where(eq(schema.stages.position, STAGE.nicht_erschienen));
    const [gef] = await db.select().from(schema.stages).where(eq(schema.stages.position, STAGE.gefuehrt));
    await db.insert(schema.events).values({ dealId: id, kind: "verschoben", fromStage: gef!.id, toStage: nicht!.id, actorUser: userId, details: { signal: "nicht_erschienen" }, createdAt: d("2026-03-20T11:00:00Z") });

    const lines = (await timeline()).entries.map(line);
    expect(lines).toEqual([
      "Nicht zum Kennenlerngespräch erschienen (von Hand vermerkt · Termin war Fr 20.3., 10:00) → Nicht erschienen [Alex]",
      "Kennenlerngespräch gebucht für Fr 20.3., 10:00 [Calendly]",
      "Kennenlerngespräch fand statt (im Zoom erschienen) → Kennenlerngespräch geführt [Zoom]",
      "Kennenlerngespräch gebucht für Do 12.3., 10:00 → Kennenlerngespräch gebucht [Calendly]",
      "Kennenlerngespräch abgesagt (von ihr) (Termin war Do 5.3., 10:00) → Verloren [Calendly]",
      "Kennenlerngespräch gebucht für Do 5.3., 10:00 → Kennenlerngespräch gebucht [Calendly]",
      "Anfrage über das Kontaktformular (Budget 1'500–3'500) → Neue Anfrage [Mail]",
    ]);
  });

  it("Coaching: abgesagte Sitzungen fallen weg, gleichzeitig gebuchte stehen in einer Zeile, kein Rauschen", async () => {
    await ingest(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    const id = await dealId();
    const coach = (at: string) => applyBooking({ ...s, at: d(at) }, { event: "coaching", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    await coach("2026-03-10T08:00:00Z");
    await booking("2026-03-10T08:00:00Z", { kind: "coaching", startAt: d("2026-03-17T09:00:00Z") });
    await coach("2026-03-10T08:02:00Z");
    await booking("2026-03-10T08:02:00Z", { kind: "coaching", startAt: d("2026-03-24T09:00:00Z") });
    await coach("2026-03-11T08:00:00Z");
    await booking("2026-03-11T08:00:00Z", { kind: "coaching", startAt: d("2026-03-31T08:00:00Z"), status: "abgesagt" });
    // Markierung ohne eigene Aussage und ein doppelter Eintrag
    await db.insert(schema.events).values([
      { dealId: id, kind: "markiert", actorSystem: "postfach", details: { signal: "nachgefasst", flags: ["nachgefasst"] }, createdAt: d("2026-03-12T08:00:00Z") },
      { dealId: id, kind: "anfrage_erneut", actorSystem: "postfach", createdAt: d("2026-03-13T08:00:00Z") },
      { dealId: id, kind: "anfrage_erneut", actorSystem: "postfach", createdAt: d("2026-03-13T08:00:00Z") },
    ]);
    expect((await timeline()).entries.map(line)).toEqual([
      "Erneute Anfrage über das Kontaktformular [Mail]",
      "2 Coaching-Termine gebucht (Di 17.3., 10:00 · Di 24.3., 10:00) → Gewonnen / Auftrag bestätigt [Calendly]",
      "Anfrage über das Kontaktformular (Budget 1'500–3'500) → Neue Anfrage [Mail]",
    ]);
  });

  it("kürzt auf die neuesten Zeilen und entschlüsselt nur lesbare Betreffe", async () => {
    await ingest(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    const id = await dealId();
    await ingest(mail({ date: d("2026-03-03T10:00:00Z"), from: "anna@example.org", subject: "  Noch eine\nFrage " }));
    // Nicht lesbare Daten (z. B. alter Schlüssel): Zeile ohne Betreff statt eines Fehlers
    await db.insert(schema.emails).values({ messageId: "<kaputt@x>", folder: "INBOX", direction: "ein", receivedAt: d("2026-03-04T10:00:00Z"), kind: "eingang", status: "verarbeitet", dealId: id, dataEnc: new Uint8Array([1, 2, 3]) });
    const t = await timeline(2);
    expect(t.older).toBe(1);
    expect(t.entries.map(line)).toEqual(["Mail von ihr [Mail]", "Mail von ihr: «Noch eine Frage» [Mail]"]);
    // Inhalte stehen nie im Verlauf der Datenbank
    const events = await db.select().from(schema.events);
    expect(JSON.stringify(events)).not.toContain("Noch eine");
  });

  it("formatiert Termine in Zürcher Zeit und Beträge mit Apostroph", () => {
    expect(fmtAppointment(d("2026-11-28T09:00:00Z"), d("2026-11-25T00:00:00Z"))).toBe("Sa 28.11., 10:00");
    expect(fmtAppointment(d("2025-07-01T08:30:00Z"), d("2026-11-25T00:00:00Z"))).toBe("Di 1.7.2025, 10:30");
    expect(fmtAmount(1500, "CHF")).toBe("1'500 CHF");
    expect(fmtAmount(1234567.5, null)).toBe("1'234'567.50");
  });
});

describe("Verlauf in deal.get und customers.get", () => {
  it("liefert dieselben Zeilen in der Karte und bei der Person, mit dem Namen der handelnden Person", async () => {
    const env = await setup();
    const admin = await bootstrapSuperadmin(env);
    const created = await admin.call("deal.create", { name: "Anna Beispiel", email: "anna@example.org" });
    const id = created.data.id as string;
    await admin.call("deal.addNote", { id, body: "Rückruf am Montag" });
    const stages = (await admin.call("board.get")).data.stages as { id: number; name: string }[];
    const deal = (await admin.call("deal.get", { id })).data;
    await admin.call("deal.move", { id, version: deal.version, toStageId: stages[1]!.id });

    const got = (await admin.call("deal.get", { id })).data;
    expect(got.timelineOlder).toBe(0);
    expect((got.timeline as TimelineEntry[]).map(line)).toEqual([`Von Hand verschoben → ${stages[1]!.name} [Alex]`, "Notiz: «Rückruf am Montag» [Alex]", `Karte von Hand angelegt → ${stages[0]!.name} [Alex]`]);
    // bisheriges Feld bleibt
    expect(got.history.map((h: { kind: string }) => h.kind)).toEqual(["angelegt", "notiz", "verschoben"]);

    const [contact] = await env.db.select({ id: schema.contacts.id }).from(schema.contacts);
    const person = (await admin.call("customers.get", { id: contact!.id })).data;
    expect((person.timeline as TimelineEntry[]).map((e) => e.title)).toEqual(["Von Hand verschoben", "Notiz", "Karte von Hand angelegt"]);
    expect(person.timeline.every((e: TimelineEntry) => e.dealId === id)).toBe(true);
  });
});
