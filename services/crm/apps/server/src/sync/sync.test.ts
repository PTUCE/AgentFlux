/**
 * Regeln des Abgleichs mit erfundenen Daten. Externe Schnittstellen werden durch Attrappen ersetzt
 * (fetch), es geht nichts nach aussen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import type { MailInput } from "@crm/parsers";
import { classify, senderGroup } from "@crm/parsers";
import type { Db } from "../db.ts";
import { applyBooking, applyMail } from "./signals.ts";
import { invoiceSteps, syncBexio, type FetchedInvoice } from "./bexio.ts";
import { syncCalendly } from "./calendly.ts";
import { ingestMail } from "./ingest.ts";
import { closeStale, createDeal, normBudget, STAGE } from "./rules.ts";
import { tidyAsOf } from "./scheduler.ts";
import { writeInternalSecret, updateSection } from "../settings/store.ts";

let s: Parameters<typeof applyMail>[0];
let adminId: string;

beforeEach(async () => {
  const pg = new PGlite();
  await runMigrations({
    exec: (sql) => pg.exec(sql),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  const db = drizzle(pg, { schema }) as unknown as Db;
  const fieldKey = await crypto.subtle.importKey("raw", randomBytes(32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  s = { db, fieldKey, broadcaster: { publish: async () => {} } as unknown as Parameters<typeof applyMail>[0]["broadcaster"] };
  const [u] = await db.insert(schema.users).values({ name: "Alex", email: "alex@example.org", role: "superadmin" }).returning();
  adminId = u!.id;
});

afterEach(() => vi.unstubAllGlobals());

// Absender gilt in diesen Tests als bestätigt (Spamfilter: DMARC bestanden); die Prüfung selbst testet sender.test.ts.
const mail = (over: Partial<MailInput>): MailInput => ({
  messageId: `<${crypto.randomUUID()}@x>`,
  date: new Date("2026-11-20T10:00:00Z"),
  from: "",
  to: ["info@team.example.test"],
  cc: [],
  subject: "",
  text: "",
  attachments: [],
  auth: { group: senderGroup(over.from ?? ""), trusted: true, via: "dmarc" },
  ...over,
});

const form = (email: string, name = "Anna Beispiel") =>
  mail({ from: "info@forms.example.test", subject: "New message from AgentFlux", text: `${name}\n${email}\n${email}\n079 111 22 33\nDeine Nachricht an mich: Ich suche Klarheit.\nquiz_budget: 1500_3500\n---\nPage URL: https://forms.example.test/` });

async function cards() {
  const rows = await s.db
    .select({ id: schema.deals.id, pos: schema.stages.position, flags: schema.deals.flags, source: schema.deals.source, program: schema.deals.program, payment: schema.deals.paymentState, email: schema.contacts.emailNorm })
    .from(schema.deals)
    .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .orderBy(asc(schema.deals.createdAt));
  return rows;
}

const run = async (m: MailInput) => applyMail(s, m, classify(m), { calendlyApiActive: false });

describe("Einsortieren", () => {
  it("legt aus einer Anfrage eine Karte an und ordnet eine zweite Anfrage derselben Person zu", async () => {
    expect((await run(form("anna@example.org"))).status).toBe("verarbeitet");
    await run(form("Anna@Example.org"));
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ pos: STAGE.anfrage, source: "formular", email: "anna@example.org" });
    const [deal] = await s.db.select().from(schema.deals);
    expect(deal!.budgetNorm).toBe("1'500–3'500"); // vereinheitlichtes Budget (Schweizer Schreibweise)
  });

  it("führt eine Karte durch den Ablauf: Termin, Absage, neuer Termin, Gespräch, Angebot, Unterlagen, Zusage", async () => {
    await run(form("anna@example.org"));
    await applyBooking(s, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna" }, "calendly");
    expect((await cards())[0]!.pos).toBe(STAGE.gebucht);
    await applyBooking(s, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: "Anna" }, "calendly");
    // Von ihr abgesagt: „Verloren“, bis sie wieder bucht
    expect((await cards())[0]).toMatchObject({ pos: STAGE.verloren, flags: ["Termin abgesagt"] });
    await applyBooking(s, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna" }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gebucht, flags: [] });
    await applyBooking(s, { event: "kennenlernen", action: "vorbei", email: "anna@example.org", name: null }, "calendly");
    expect((await cards())[0]!.pos).toBe(STAGE.gefuehrt);

    await run(mail({ from: "info@team.example.test", to: ["anna@example.org"], subject: "Unser Gespräch", attachments: ["Angebote.pdf"] }));
    expect((await cards())[0]!.pos).toBe(STAGE.angebot);
    await run(mail({ from: "anna@example.org", subject: "Re: Unser Gespräch", attachments: ["foto.jpg"] }));
    expect((await cards())[0]!.flags).toEqual(["Unterlagen eingegangen"]);
    await run(mail({ from: "info@team.example.test", to: ["anna@example.org"], subject: "Re: Unser Gespräch", attachments: ["Coaching-Fragebogen.pdf", "A. Beispiel.pdf"], text: "Im Anhang der Einzahlungsschein für Premium Coaching." }));
    const c = (await cards())[0]!;
    expect(c).toMatchObject({ pos: STAGE.gewonnen, flags: [], program: "Premium Coaching" });
    const refs = await s.db.select().from(schema.dealInvoiceRefs);
    expect(refs.map((r) => r.refKey)).toEqual(["name:a|beispiel"]);
  });

  it("bewegt automatisch nur vorwärts", async () => {
    await run(form("anna@example.org"));
    await applyBooking(s, { event: "coaching", action: "neu", email: "anna@example.org", name: "Anna" }, "calendly");
    expect((await cards())[0]!.pos).toBe(STAGE.gewonnen);
    await run(mail({ from: "info@team.example.test", to: ["anna@example.org"], subject: "x", attachments: ["Angebote.pdf"] }));
    expect((await cards())[0]!.pos).toBe(STAGE.gewonnen);
  });

  it("legt bei einer Buchung ohne Anfrage eine Karte an, markiert Einladungen nur in „Neue Anfrage“, aus „Nachfassen“ nach „Nachgefasst“", async () => {
    await applyBooking(s, { event: "kennenlernen", action: "neu", email: "neu@example.org", name: "Neu" }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gebucht, source: "calendly" });
    await run(form("lea@example.org", "Lea Muster"));
    await createDeal(s, { name: "Mia Muster", email: "mia@example.org", stagePos: STAGE.nachfassen, source: "formular" }, "postfach");
    await run(mail({ from: "info@team.example.test", to: ["lea@example.org", "neu@example.org", "mia@example.org"], subject: "Ihre Anfrage – Einladung zum Kennenlerngespräch" }));
    const c = await cards();
    expect(c.find((x) => x.email === "lea@example.org")).toMatchObject({ pos: STAGE.anfrage, flags: ["nachgefasst"] });
    expect(c.find((x) => x.email === "neu@example.org")).toMatchObject({ pos: STAGE.gebucht, flags: [] });
    expect(c.find((x) => x.email === "mia@example.org")).toMatchObject({ pos: STAGE.nachgefasst, flags: [] });
  });

  it("legt für ein Angebot an genau eine unbekannte Adresse eine Karte an, Unklares kommt in den Eingangskorb", async () => {
    // Angebot an eine unbekannte Kundin (z. B. per Telefon gekommen): Karte in „Angebot verschickt“
    expect((await run(mail({ from: "info@team.example.test", to: ["fremd@example.org"], subject: "x", attachments: ["Angebote.pdf"] }))).status).toBe("verarbeitet");
    const neu = (await cards()).find((c) => c.email === "fremd@example.org")!;
    expect(neu).toMatchObject({ pos: STAGE.angebot, source: "email" });
    expect(neu.flags).toContain("aus Mail erkannt");
    // an zwei unbekannte Adressen: nicht eindeutig, Eingangskorb
    expect((await run(mail({ from: "info@team.example.test", to: ["eins@example.org", "zwei@example.org"], subject: "x", attachments: ["Angebote.pdf"] }))).status).toBe("eingangskorb");
    // unbekannte private Absenderin: neuere Mail in den Eingangskorb, alte nicht (Übernahme alter Mails)
    expect((await run(mail({ date: new Date(), from: "jemand@outside.example.test", subject: "Frage zum Coaching" }))).status).toBe("eingangskorb");
    expect((await run(mail({ date: new Date(Date.now() - 60 * 86_400_000), from: "frueher@outside.example.test", subject: "Frage zum Coaching" }))).status).toBe("ignoriert");
    expect((await run(mail({ date: new Date(), from: "lieferant@firma.test", subject: "Ihre Bestellung" }))).status).toBe("ignoriert");
    const inbox = await s.db.select().from(schema.inboxItems);
    expect(inbox.map((i) => i.reason).sort()).toEqual(["angebot_unbekannte_adresse", "unbekannter_absender"]);
  });
});

/** Attrappe für fetch: Antwort je URL-Muster. Nur GET ist erlaubt. */
function stubFetch(routes: [RegExp, unknown][]) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    seen.push(`${init?.method ?? "GET"} ${u}`);
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Schreibender Aufruf im Test: ${init?.method} ${u}`);
    const hit = routes.find(([re]) => re.test(u));
    return new Response(JSON.stringify(hit ? hit[1] : { error: "unbekannt" }), { status: hit ? 200 : 404 });
  });
  return seen;
}

describe("Budget aus dem Kontaktformular", () => {
  it("erkennt die aktuellen und älteren Quiz-Codes, Beschriftungen und Handeingaben", () => {
    const cases: [string, string | null][] = [
      ["under_1000", "unter 1'000"],
      ["1000_1500", "1'000–1'500"],
      ["1500_3500", "1'500–3'500"],
      ["3500_5500", "3'500–5'500"],
      ["under_500", "unter 500"],
      ["500_1000", "500–1'000"],
      ["500_1500", "500–1'500"],
      ["under_1500", "unter 1'500"],
      ["Unter 1000 CHF/EUR", "unter 1'000"],
      ["1.000 - 1.500 CHF/EUR", "1'000–1'500"],
      ["1'500–3'500", "1'500–3'500"],
      ["ab 5000 CHF", "über 5'000"],
      ["weiss nicht", null],
    ];
    for (const [raw, want] of cases) expect([raw, normBudget(raw)]).toEqual([raw, want]);
  });
});

describe("Calendly-Abgleich", () => {
  it("legt Termine an, bewegt Karten und erkennt vergangene Gespräche", async () => {
    await updateSection(s.db, s.fieldKey, adminId, "calendly", { enabled: true }, { token: "tok" });
    await run(form("anna@example.org"));
    const past = new Date(Date.now() - 2 * 3600_000).toISOString();
    const pastEnd = new Date(Date.now() - 3600_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const seen = stubFetch([
      [/users\/me/, { resource: { uri: "https://api.calendly.com/users/U1" } }],
      [/event_types/, { collection: [{ uri: "https://api.calendly.com/event_types/KG", name: "Kennenlerngespräch 30 Minuten" }, { uri: "https://api.calendly.com/event_types/CO", name: "Coaching 1:1 60 Minuten" }], pagination: { next_page: null } }],
      [/scheduled_events\/E1\/invitees/, { collection: [{ email: "anna@example.org", name: "Anna", status: "active" }] }],
      [/scheduled_events\/E2\/invitees/, { collection: [{ email: "neu@example.org", name: "Neu", status: "active" }] }],
      [/scheduled_events\?/, { collection: [
        { uri: "https://api.calendly.com/scheduled_events/E1", status: "active", start_time: past, end_time: pastEnd, updated_at: "1", event_type: "https://api.calendly.com/event_types/KG", location: { join_url: "https://us06web.zoom.us/j/81234567890" } },
        { uri: "https://api.calendly.com/scheduled_events/E2", status: "active", start_time: future, end_time: future, updated_at: "1", event_type: "https://api.calendly.com/event_types/KG" },
      ], pagination: { next_page: null } }],
    ]);
    const r = await syncCalendly(s);
    expect(r.processed).toBe(2);
    expect(seen.every((x) => x.startsWith("GET https://api.calendly.com/"))).toBe(true);
    expect(seen.some((x) => x.includes("min_start_time=2025-12-31T23:00:00.000Z"))).toBe(true);
    const c = await cards();
    expect(c.find((x) => x.email === "anna@example.org")!.pos).toBe(STAGE.gefuehrt); // gebucht und schon vorbei → geführt
    expect(c.find((x) => x.email === "neu@example.org")).toMatchObject({ pos: STAGE.gebucht, source: "calendly" });
    const [b] = await s.db.select().from(schema.bookings).where(eq(schema.bookings.calendlyUri, "https://api.calendly.com/scheduled_events/E1"));
    expect(b!.meetingId).toBe("81234567890");
    // Zoom-Beitritt: Karte ist schon „geführt“, also nur ein Eintrag im Verlauf, keine Markierung
    await run(mail({ from: "no-reply@zoom.us", subject: "AB ist dem Meeting beigetreten", text: "Meeting-ID\n812 3456 7890" }));
    expect(c.length).toBe(2);
    const anna = (await cards()).find((x) => x.email === "anna@example.org")!;
    expect(anna).toMatchObject({ pos: STAGE.gefuehrt, flags: [] });
    expect((await s.db.select().from(schema.events).where(eq(schema.events.dealId, anna.id))).map((e) => e.kind)).toContain("zoom_beitritt");
  });
});

describe("Bexio-Abgleich", () => {
  it("ordnet Rechnungen über Name und Datum zu, setzt „Bezahlt“ und legt Unbekanntes in den Eingangskorb", async () => {
    await updateSection(s.db, s.fieldKey, adminId, "bexio", { enabled: true, clientId: "app" }, { clientSecret: "sec" });
    await writeInternalSecret(s.db, s.fieldKey, "bexio.accessToken", JSON.stringify({ token: "acc", expiresAt: Date.now() + 3600_000 }), adminId);
    await writeInternalSecret(s.db, s.fieldKey, "bexio.refreshToken", "ref", adminId);

    await run(form("anna@example.org"));
    await run(mail({ date: new Date("2026-11-18T10:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Re: Gespräch", attachments: ["Coaching-Fragebogen.pdf", "A. Beispiel.pdf"] }));
    expect((await cards())[0]!.pos).toBe(STAGE.gewonnen);

    const seen = stubFetch([
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, [
        { id: 11, document_nr: "RE-00711", contact_id: 5, kb_item_status_id: 16, total: "3600.00", currency_id: 1, is_valid_from: "2026-11-19", updated_at: "a" },
        { id: 12, document_nr: "RE-00712", contact_id: 6, kb_item_status_id: 8, total: "900.00", currency_id: 1, is_valid_from: "2026-11-19", updated_at: "a" },
        { id: 13, document_nr: "RE-00650", contact_id: 6, kb_item_status_id: 9, total: "500.00", currency_id: 1, is_valid_from: "2025-12-20", updated_at: "a" },
      ]],
      [/\/2\.0\/kb_invoice\/11\/payment/, [{ value: "1200.00" }]],
      [/\/2\.0\/kb_invoice\/12\/payment/, []],
      [/\/2\.0\/kb_invoice\/13\/payment/, [{ value: "500.00" }]],
      [/\/2\.0\/kb_invoice\/13$/, { id: 13, document_nr: "RE-00650", title: "Einzelsitzung" }],
      [/\/2\.0\/kb_invoice\/11$/, { id: 11, document_nr: "RE-00711", title: "Coaching", positions: [{ text: "Coaching-Programm Standard-Mentoring Intensiv" }] }],
      [/\/2\.0\/kb_invoice\/12$/, { id: 12, document_nr: "RE-00712", title: "Einzelsitzung" }],
      [/\/2\.0\/contact\/5$/, { name_1: "Beispiel", name_2: "Anna", mail: "" }],
      [/\/2\.0\/contact\/6$/, { name_1: "Unbekannt", name_2: "Zora", mail: "" }],
    ]);
    const r = await syncBexio(s);
    // auch die Rechnung vor dem Stichtag (Kundenhistorie); sie kommt nicht in den Eingangskorb
    expect(r.processed).toBe(3);
    expect(seen.every((x) => x.startsWith("GET https://api.bexio.com/"))).toBe(true);
    const c = (await cards())[0]!;
    expect(c).toMatchObject({ pos: STAGE.bezahlt, program: "Standard-Mentoring Intensiv" });
    expect(c.payment).toBe("1'200 CHF von 3'600 CHF");
    const [inv] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, 11));
    expect(inv).toMatchObject({ matchVia: "name_datum", numberKey: "711", status: "teilweise_bezahlt" });
    const inbox = await s.db.select().from(schema.inboxItems);
    expect(inbox.map((i) => [i.source, i.reason])).toEqual([["bexio", "rechnung_ohne_karte"]]);
  });

  const bexioOn = async () => {
    await updateSection(s.db, s.fieldKey, adminId, "bexio", { enabled: true, clientId: "app" }, { clientSecret: "sec" });
    await writeInternalSecret(s.db, s.fieldKey, "bexio.accessToken", JSON.stringify({ token: "acc", expiresAt: Date.now() + 3600_000 }), adminId);
    await writeInternalSecret(s.db, s.fieldKey, "bexio.refreshToken", "ref", adminId);
  };
  const inv = (id: number, nr: string, contact: number, day: string, total = "2542.50") => ({ id, document_nr: nr, contact_id: contact, kb_item_status_id: 9, total, total_received_payments: total, currency_id: 1, is_valid_from: day, updated_at: "a" });
  const pos = async (email: string) => (await cards()).find((c) => c.email === email)?.pos;

  it("kennt Käuferinnen von vor dem Stichtag: meldet sie sich später, steht sie bei „Bezahlt“, nicht bei „Neue Anfrage“", async () => {
    await bexioOn();
    stubFetch([
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, [inv(21, "RE-00012", 7, "2025-12-20")]],
      [/\/2\.0\/kb_invoice\/21$/, { id: 21, title: "Coaching" }],
      [/\/2\.0\/contact\/7$/, { name_1: "Muster-Zweitname", name_2: "Carin", mail: "cat@example.org" }],
    ]);
    await syncBexio(s);
    expect(await s.db.select().from(schema.inboxItems)).toHaveLength(0); // alt: kein Eingangskorb
    await run(form("cat@example.org", "Carin Muster"));
    expect(await pos("cat@example.org")).toBe(STAGE.anfrage);
    await syncBexio(s); // unveränderte Rechnung ohne Karte: neu zugeordnet
    expect(await pos("cat@example.org")).toBe(STAGE.bezahlt);
    const [r] = await s.db.select().from(schema.invoices);
    expect(r).toMatchObject({ matchVia: "email", bexioContactId: 7 });
  });

  it("ordnet weitere Rechnungen desselben Bexio-Kontakts derselben Person zu (auch nach Zuordnung von Hand)", async () => {
    await bexioOn();
    await run(form("jen@example.org", "Jana Testmann"));
    stubFetch([
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, [inv(32, "RE-09123", 8, "2026-11-01"), inv(31, "RE-09122", 8, "2026-07-02")]],
      [/\/2\.0\/kb_invoice\/3\d$/, { title: "Coaching" }],
      [/\/2\.0\/contact\/8$/, { name_1: "Testmann", name_2: "Jan", mail: "" }],
    ]);
    await syncBexio(s);
    expect((await s.db.select().from(schema.invoices)).every((i) => i.dealId === null)).toBe(true);
    // im Eingangskorb von Hand zugeordnet
    const deal = (await cards())[0]!;
    await s.db.update(schema.invoices).set({ dealId: deal.id, matchVia: "hand" }).where(eq(schema.invoices.bexioId, 32));
    await syncBexio(s);
    const [other] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, 31));
    expect(other).toMatchObject({ dealId: deal.id, matchVia: "bexio_kontakt" });
  });

  it("erkennt Anrede, Firmenzusatz und Doppelnamen im Bexio-Namen, aber nur bei genau einer Person", async () => {
    await bexioOn();
    await createDeal(s, { name: "Bella Demo", email: "bella@example.org", stagePos: STAGE.gewonnen, source: "formular" }, "postfach");
    await createDeal(s, { name: "Lea Fiktiv-Eins", email: "lea1@example.org", stagePos: STAGE.gewonnen, source: "formular" }, "postfach");
    await createDeal(s, { name: "Lea Fiktiv-Zwei", email: "lea2@example.org", stagePos: STAGE.gewonnen, source: "formular" }, "postfach");
    stubFetch([
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, [inv(41, "RE-00074", 9, "2026-11-10"), inv(42, "RE-00075", 10, "2026-11-10")]],
      [/\/2\.0\/kb_invoice\/4\d$/, { title: "Coaching" }],
      [/\/2\.0\/contact\/9$/, { name_1: "Demo Studio", name_2: "Frau Bella", mail: "" }],
      [/\/2\.0\/contact\/10$/, { name_1: "Fiktiv", name_2: "Lea", mail: "" }],
    ]);
    await syncBexio(s);
    expect(await pos("bella@example.org")).toBe(STAGE.bezahlt);
    const [b] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, 41));
    expect(b!.matchVia).toBe("name_eindeutig");
    // „Lea Fiktiv“ passt auf zwei Personen: keine Zuordnung
    const [l] = await s.db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, 42));
    expect(l!.dealId).toBeNull();
    expect(await pos("lea1@example.org")).toBe(STAGE.gewonnen);
  });
});


describe("Regeln seit 4.12.2026", () => {
  const at = (iso: string) => new Date(iso);
  const runAt = (m: MailInput) => applyMail({ ...s, at: m.date }, m, classify(m), { calendlyApiActive: false });
  const fromUs = (to: string, subject: string, text = "", over: Partial<MailInput> = {}) => mail({ from: "info@team.example.test", to: [to], subject, text, ...over });
  const card = async (email: string) => (await cards()).find((c) => c.email === email);
  const make = (email: string, stagePos: number, day: string, name = "Anna Beispiel", flags: string[] = []) =>
    createDeal({ ...s, at: at(day) }, { name, email, stagePos, source: "formular", flags }, "postfach");
  const signals = async (dealId: string) =>
    (await s.db.select().from(schema.events).where(eq(schema.events.dealId, dealId)).orderBy(asc(schema.events.createdAt))).map((e) => String((e.details as Record<string, unknown>).signal ?? e.kind));
  const bexioOn = async () => {
    await updateSection(s.db, s.fieldKey, adminId, "bexio", { enabled: true, clientId: "app" }, { clientSecret: "sec" });
    await writeInternalSecret(s.db, s.fieldKey, "bexio.accessToken", JSON.stringify({ token: "acc", expiresAt: Date.now() + 3600_000 }), adminId);
    await writeInternalSecret(s.db, s.fieldKey, "bexio.refreshToken", "ref", adminId);
  };
  const bill = (id: number, contact: number, status: number, day: string, updated = "2026-11-25 09:00:00") => ({ id, document_nr: `RE-00${id}`, contact_id: contact, kb_item_status_id: status, total: "900.00", currency_id: 1, is_valid_from: day, updated_at: updated });
  const bexioRoutes = (invoices: unknown[], contacts: Record<number, { name_1: string; name_2: string; mail: string }>) =>
    stubFetch([
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, invoices],
      [/\/2\.0\/kb_invoice\/\d+\/payment/, []],
      [/\/2\.0\/kb_invoice\/\d+$/, { title: "Coaching" }],
      ...Object.entries(contacts).map(([id, c]) => [new RegExp(`/2\\.0/contact/${id}$`), c] as [RegExp, unknown]),
    ]);

  it("handgeschriebene Mails von Alex (Abschied, Terminverschiebung) bewegen keine Karte, sie stehen nur im Verlauf", async () => {
    const a = await make("anna@example.org", STAGE.angebot, "2026-11-10T10:00:00Z");
    const l = await make("lea@example.org", STAGE.gebucht, "2026-11-10T10:00:00Z", "Lea Muster");
    await s.db.insert(schema.bookings).values({ calendlyUri: "u1", kind: "kennenlernen", startAt: at("2026-11-25T10:00:00Z"), status: "gebucht", dealId: l.id, createdAt: at("2026-11-10T10:00:00Z") });
    await runAt(fromUs("anna@example.org", "Alles Gute für Ihre Zukunft!", "Liebe Frau Beispiel, ich verstehe Ihre Entscheidung."));
    await runAt(fromUs("lea@example.org", "Terminverschiebung Kennenlerngespräch", "Liebe Lea, leider muss ich unseren Termin verschieben."));
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.angebot, flags: [] });
    expect(await card("lea@example.org")).toMatchObject({ pos: STAGE.gebucht, flags: [] });
    expect(await signals(a.id)).toContain("gesendet");
  });

  it("Absage eines von zwei gebuchten Kennenlerngesprächen: Der andere gilt, die Karte bleibt", async () => {
    const a = await make("anna@example.org", STAGE.gebucht, "2026-11-10T10:00:00Z");
    await s.db.insert(schema.bookings).values([
      { calendlyUri: "u1", kind: "kennenlernen", startAt: at("2026-11-25T10:00:00Z"), status: "gebucht", dealId: a.id },
      { calendlyUri: "u2", kind: "kennenlernen", startAt: at("2026-11-27T10:00:00Z"), status: "gebucht", dealId: a.id },
    ]);
    const s2 = { ...s, at: at("2026-11-20T10:00:00Z") };
    await applyBooking(s2, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: null, bookingUri: "u1" }, "calendly");
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.gebucht, flags: [] });
    await s.db.update(schema.bookings).set({ status: "abgesagt" }).where(eq(schema.bookings.calendlyUri, "u1"));
    await applyBooking(s2, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: null, bookingUri: "u2" }, "calendly");
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["Termin abgesagt"] });
  });

  it("laufende Kundin (bezahlt, Aktivität in den letzten 90 Tagen): Formular, Termin-Mail, Rate und Angebot im Betreff ohne zweite Karte", async () => {
    const c = await make("anna@example.org", STAGE.bezahlt, "2026-11-01T10:00:00Z");
    await runAt(form("anna@example.org"));
    await runAt(fromUs("anna@example.org", "Dein Coaching-Programm – neue Terminvorschläge", "Guten Tag Anna, hier meine Vorschläge."));
    await runAt(fromUs("anna@example.org", "Einzahlungsschein für die zweite Rate", "Im Anhang der Einzahlungsschein.", { attachments: ["A. Beispiel.pdf"] }));
    await runAt(fromUs("anna@example.org", "Dein Coaching-Programm", "Guten Tag Anna, wie besprochen."));
    expect(await cards()).toHaveLength(1);
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.bezahlt);
    expect(await signals(c.id)).toEqual(expect.arrayContaining(["anfrage_erneut", "zusage_kundin", "zusage_rate", "angebot_kundin"]));
    // Einzahlungsschein der Rate: Bexio ordnet die Rechnung ihrer Karte zu
    expect((await s.db.select().from(schema.dealInvoiceRefs)).map((r) => [r.dealId, r.refKey])).toEqual([[c.id, "name:a|beispiel"]]);
  });

  it("neuer Kauf einer Person (Einzahlungsschein ohne Raten-Hinweis) und Anfrage einer früheren Kundin: neue Karte", async () => {
    await make("anna@example.org", STAGE.bezahlt, "2026-11-01T10:00:00Z");
    await make("lea@example.org", STAGE.bezahlt, "2026-06-01T10:00:00Z", "Lea Muster");
    await runAt(fromUs("anna@example.org", "Dein Einzahlungsschein", "Im Anhang der Einzahlungsschein für die Verlängerung.", { attachments: ["A. Beispiel.pdf"] }));
    await runAt(form("lea@example.org", "Lea Muster"));
    const c = await cards();
    expect(c.filter((x) => x.email === "anna@example.org").map((x) => x.pos)).toEqual([STAGE.bezahlt, STAGE.gewonnen]);
    expect(c.filter((x) => x.email === "lea@example.org").map((x) => x.pos)).toEqual([STAGE.bezahlt, STAGE.anfrage]);
  });

  it("Abwesenheitsnotiz: nur im Verlauf, zählt nicht als Aktivität und holt keine Karte zurück", async () => {
    const a = await make("anna@example.org", STAGE.nachfassen, "2026-11-01T10:00:00Z");
    await make("lea@example.org", STAGE.verloren, "2026-11-01T10:00:00Z", "Lea Muster", ["ohne Rückmeldung"]);
    await runAt(mail({ from: "anna@example.org", subject: "Abwesenheitsnotiz: Re: Kennenlerngespräch", text: "Ich bin bis 1. Dezember abwesend." }));
    await runAt(mail({ from: "lea@example.org", subject: "Re: Kennenlerngespräch", text: "Ich bin in den Ferien.", autoReply: true }));
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.nachfassen);
    expect(await card("lea@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["ohne Rückmeldung"] });
    const [row] = await s.db.select({ last: schema.deals.lastActivityAt }).from(schema.deals).where(eq(schema.deals.id, a.id));
    expect(row!.last.toISOString()).toBe("2026-11-01T10:00:00.000Z");
    expect(await signals(a.id)).toContain("mail_eingegangen");
  });

  it("Bexio: einzige Rechnung storniert → „Verloren“ mit „Rechnung storniert“; eine Antwort holt sie nicht zurück, eine neue Rechnung schon", async () => {
    await bexioOn();
    await runAt({ ...form("anna@example.org"), date: at("2026-11-10T10:00:00Z") });
    await runAt(fromUs("anna@example.org", "Re: Gespräch", "", { date: at("2026-11-18T10:00:00Z"), attachments: ["Coaching-Fragebogen.pdf", "A. Beispiel.pdf"] }));
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.gewonnen);
    const anna = { 5: { name_1: "Beispiel", name_2: "Anna", mail: "" } };
    bexioRoutes([bill(51, 5, 19, "2026-11-19")], anna);
    await syncBexio(s);
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["Rechnung storniert"] });
    await runAt(mail({ date: at("2026-11-26T10:00:00Z"), from: "anna@example.org", subject: "Re: Gespräch", text: "Danke!" }));
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.verloren);
    bexioRoutes([bill(51, 5, 19, "2026-11-19"), bill(52, 5, 8, "2026-11-27")], anna);
    await syncBexio(s);
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.gewonnen, flags: [] });
  });

  it("Bexio: offene Rechnung → „Gewonnen“ (nicht eine alte eines früheren Kaufs); der Eintrag im Eingangskorb erledigt sich mit der Zuordnung", async () => {
    await bexioOn();
    await make("anna@example.org", STAGE.angebot, "2026-11-20T10:00:00Z");
    await make("lea@example.org", STAGE.angebot, "2026-11-20T10:00:00Z", "Lea Muster");
    const contacts = { 6: { name_1: "Beispiel", name_2: "Anna", mail: "anna@example.org" }, 7: { name_1: "Muster", name_2: "Lea", mail: "lea@example.org" }, 8: { name_1: "Neu", name_2: "Zora", mail: "zora@example.org" } };
    const invoices = [bill(61, 6, 8, "2026-11-22", "a"), bill(62, 7, 8, "2026-06-01", "a"), bill(63, 8, 8, "2026-11-22", "a")];
    bexioRoutes(invoices, contacts);
    await syncBexio(s);
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.gewonnen);
    expect((await card("lea@example.org"))!.pos).toBe(STAGE.angebot);
    expect((await s.db.select().from(schema.inboxItems)).map((i) => [i.source, i.status])).toEqual([["bexio", "offen"]]);
    await runAt({ ...form("zora@example.org", "Zora Neu"), date: at("2026-11-23T10:00:00Z") });
    bexioRoutes(invoices, contacts);
    await syncBexio(s);
    const [item] = await s.db.select().from(schema.inboxItems);
    const zora = await card("zora@example.org");
    expect(item).toMatchObject({ status: "erledigt", dealId: zora!.id });
    expect(zora!.pos).toBe(STAGE.gewonnen);
  });

  it("spielt Rechnungen in zwei Schritten ein: offen am Rechnungsdatum, bezahlt bzw. storniert später", () => {
    const f = (over: Partial<FetchedInvoice>, raw: Partial<FetchedInvoice["raw"]> = {}): FetchedInvoice => ({
      raw: { id: 1, document_nr: "RE-1", is_valid_from: "2026-03-01", total: 100, currency_id: 1, updated_at: "2026-03-01 10:00:00", ...raw },
      status: "bezahlt",
      paid: 100,
      program: null,
      contact: { name_1: "Beispiel", name_2: "Anna", mail: "" },
      paidAt: "2026-03-10",
      ...over,
    });
    const show = (x: FetchedInvoice) => invoiceSteps(x, at("2026-06-01T00:00:00Z").getTime()).map((st) => `${st.inv.status}@${st.at.toISOString().slice(0, 10)}`);
    expect(show(f({}))).toEqual(["offen@2026-03-01", "bezahlt@2026-03-10"]);
    expect(show(f({ paidAt: "2026-03-01" }))).toEqual(["bezahlt@2026-03-01"]);
    expect(show(f({ status: "storniert", paid: 0, paidAt: null }, { updated_at: "2026-03-05 08:00:00" }))).toEqual(["offen@2026-03-01", "storniert@2026-03-05"]);
    expect(show(f({ status: "offen", paid: 0, paidAt: null }))).toEqual(["offen@2026-03-01"]);
  });

  it("holt vor jeder Mail die Fristen nach: Eine Einladung an eine längst fällige Anfrage zählt als Nachfassen", async () => {
    await make("anna@example.org", STAGE.anfrage, "2026-10-20T10:00:00Z");
    await ingestMail(s, fromUs("anna@example.org", "Ihre Anfrage – Einladung zum Kennenlerngespräch"), null, { folder: "sent", uid: 1, direction: "aus", calendlyApiActive: false });
    expect((await card("anna@example.org"))!.pos).toBe(STAGE.nachgefasst);
  });

  it("automatisch nach „Verloren“: Hinweise für den nächsten Schritt („Eingeladen“, „Termin neu ansetzen“) fallen weg", async () => {
    await make("anna@example.org", STAGE.anfrage, "2026-08-01T10:00:00Z", "Anna Beispiel", ["nachgefasst"]);
    await make("lea@example.org", STAGE.nachfassen, "2026-08-01T10:00:00Z", "Lea Muster", ["Termin neu ansetzen"]);
    await closeStale(s, at("2026-11-20T10:00:00Z"), 60, 14, 3);
    expect(await card("anna@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["ohne Rückmeldung"] });
    expect(await card("lea@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["ohne Rückmeldung"] });
  });

  it("räumt nur bis zum letzten Abruf von Postfach und Calendly auf; länger gestörte Quellen halten es nicht auf", async () => {
    const now = at("2026-11-20T12:00:00Z").getTime();
    expect((await tidyAsOf(s, now)).toISOString()).toBe("2026-11-20T12:00:00.000Z");
    await s.db.insert(schema.sourceState).values([
      { source: "postfach", lastOkAt: at("2026-11-20T09:00:00Z") },
      { source: "calendly", lastOkAt: at("2026-11-10T09:00:00Z") },
    ]);
    expect((await tidyAsOf(s, now)).toISOString()).toBe("2026-11-20T09:00:00.000Z");
  });

  it("Calendly: ein erstmals gesehener, schon abgesagter Termin legt die Karte an und schliesst sie mit „Termin abgesagt“", async () => {
    await updateSection(s.db, s.fieldKey, adminId, "calendly", { enabled: true }, { token: "tok" });
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
    stubFetch([
      [/users\/me/, { resource: { uri: "https://api.calendly.com/users/U1" } }],
      [/event_types/, { collection: [{ uri: "https://api.calendly.com/event_types/KG", name: "Kennenlerngespräch 30 Minuten" }], pagination: { next_page: null } }],
      [/scheduled_events\/E9\/invitees/, { collection: [{ email: "mia@example.org", name: "Mia Muster", status: "canceled", cancellation: { canceler_type: "invitee", created_at: new Date(Date.now() - 3600_000).toISOString() } }] }],
      [/scheduled_events\?/, { collection: [
        { uri: "https://api.calendly.com/scheduled_events/E9", status: "canceled", created_at: new Date(Date.now() - 86_400_000).toISOString(), start_time: future, end_time: future, updated_at: "1", event_type: "https://api.calendly.com/event_types/KG" },
      ], pagination: { next_page: null } }],
    ]);
    await syncCalendly(s);
    expect(await card("mia@example.org")).toMatchObject({ pos: STAGE.verloren, flags: ["Termin abgesagt"], source: "calendly" });
  });
});
