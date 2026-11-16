/**
 * Zeitachse der Karten: echte Daten der Ereignisse, automatisch „ohne Rückmeldung“ nach Verloren und zurück,
 * dieselbe Person über den vollen Namen, Namen vervollständigen, Adressen des Teams, Neuaufbau in zeitlicher
 * Reihenfolge – alles mit erfundenen Daten, ohne Netz.
 */
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import { classify, senderGroup, type MailInput } from "@crm/parsers";
import type { Db } from "../db.ts";
import { applyBooking, applyMail } from "./signals.ts";
import { closeStale, createDeal, dealById, FLAG_STALE, followUpCounts, moveDeal, noShowStillBooked, STAGE } from "./rules.ts";
import { nameFromAddress, nameKeyOf, prettyName } from "./names.ts";
import { calendlySteps, type CalendlyItem } from "./calendly.ts";
import type { FetchedInvoice } from "./bexio.ts";
import { rebuild } from "./rebuild.ts";

type S = Parameters<typeof applyMail>[0];
let s: S;
let db: Db;
let adminId: string;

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
  adminId = u!.id;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

const d = (iso: string) => new Date(iso);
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
const offer = (to: string, date: string, toName?: string) =>
  mail({ date: d(date), from: "info@team.example.test", to: [to], subject: "Unser Gespräch", attachments: ["Angebote.pdf"], recipientNames: toName ? { [to]: toName } : {} });
/** Wie im Betrieb: Zeitpunkt = Datum der Mail. */
const run = (m: MailInput) => applyMail({ ...s, at: m.date }, m, classify(m), { calendlyApiActive: true });

async function cards() {
  return db
    .select({ id: schema.deals.id, pos: schema.stages.position, flags: schema.deals.flags, name: schema.contacts.name, email: schema.contacts.emailNorm, deal: schema.deals })
    .from(schema.deals)
    .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .orderBy(asc(schema.deals.createdAt));
}

describe("Zeitachse", () => {
  it("übernimmt das Datum der Ereignisse für Anlage, Spalte, letzte Aktivität und Verlauf", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    await applyBooking({ ...s, at: d("2026-03-05T08:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    const [c] = await cards();
    expect(c!.pos).toBe(STAGE.gebucht);
    expect(c!.deal.createdAt.toISOString()).toBe("2026-03-02T10:00:00.000Z");
    expect(c!.deal.stageSince.toISOString()).toBe("2026-03-05T08:00:00.000Z");
    expect(c!.deal.lastActivityAt.toISOString()).toBe("2026-03-05T08:00:00.000Z");
    const events = await db.select().from(schema.events).where(eq(schema.events.dealId, c!.id)).orderBy(asc(schema.events.createdAt));
    expect(events.map((e) => [e.kind, e.createdAt.toISOString()])).toEqual([
      ["angelegt", "2026-03-02T10:00:00.000Z"],
      ["verschoben", "2026-03-05T08:00:00.000Z"],
    ]);
  });

  it("legt Neues oben in die Spalte", async () => {
    await run(form("eins@example.org", "Eva Eins", "2026-03-02T10:00:00Z"));
    await run(form("zwei@example.org", "Zoe Zwei", "2026-03-03T10:00:00Z"));
    const rows = await db.select({ email: schema.contacts.emailNorm }).from(schema.deals).innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId)).orderBy(asc(schema.deals.position));
    expect(rows.map((r) => r.email)).toEqual(["zwei@example.org", "eins@example.org"]);
  });

  it("schliesst offene Karten nach der Frist automatisch und holt sie bei neuer Aktivität zurück", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-01-10T10:00:00Z"));
    expect(await closeStale(s, d("2026-03-01T00:00:00Z"), 60)).toBe(0); // erst 50 Tage
    expect(await closeStale(s, d("2026-03-15T00:00:00Z"), 60)).toBe(1);
    let [c] = await cards();
    expect(c!.pos).toBe(STAGE.verloren);
    expect(c!.flags).toContain(FLAG_STALE);
    expect(c!.deal.closedAt?.toISOString()).toBe("2026-03-11T10:00:00.000Z"); // Tag, an dem die Frist ablief
    expect(c!.deal.lastActivityAt.toISOString()).toBe("2026-01-10T10:00:00.000Z"); // Schliessen ist keine Aktivität
    expect(await closeStale(s, d("2026-03-20T00:00:00Z"), 60)).toBe(0);

    // Angebot im April: dieselbe Karte lebt wieder auf, ohne Markierung
    await run(offer("anna@example.org", "2026-04-01T09:00:00Z"));
    [c] = await cards();
    expect(await cards()).toHaveLength(1);
    expect(c!.pos).toBe(STAGE.angebot);
    expect(c!.flags).not.toContain(FLAG_STALE);
    expect(c!.deal.closedAt).toBeNull();
  });

  it("holt eine automatisch abgeschlossene Karte mit einer neuen Anfrage nach „Neue Anfrage“ zurück", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-01-10T10:00:00Z"));
    await closeStale(s, d("2026-04-01T00:00:00Z"), 60);
    await run(form("anna@example.org", "Anna Beispiel", "2026-10-01T10:00:00Z"));
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]!.pos).toBe(STAGE.anfrage);
    expect(c[0]!.deal.stageSince.toISOString()).toBe("2026-10-01T10:00:00.000Z");
  });

  it("lässt Karten mit gebuchtem Termin offen, schliesst von Hand Verlorenes nicht wieder auf", async () => {
    const deal = await createDeal({ ...s, at: d("2026-01-05T10:00:00Z") }, { name: "Lea Muster", email: "lea@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    await db.insert(schema.bookings).values({ calendlyUri: "u1", kind: "kennenlernen", startAt: d("2026-04-20T10:00:00Z"), status: "gebucht", dealId: deal.id });
    expect(await closeStale(s, d("2026-04-01T00:00:00Z"), 60)).toBe(0);

    // Von Hand nach Verloren (ohne Markierung): ein späteres Angebot legt eine neue Karte an
    const other = await createDeal({ ...s, at: d("2026-02-01T10:00:00Z") }, { name: "Mia Muster", email: "mia@example.org", stagePos: STAGE.angebot, source: "formular" }, "postfach");
    await moveDeal(s, (await dealById(s, other.id))!, STAGE.verloren, "postfach", { signal: "test" });
    await run(offer("mia@example.org", "2026-05-01T09:00:00Z"));
    const mia = (await cards()).filter((c) => c.email === "mia@example.org");
    expect(mia.map((c) => c.pos).sort((a, b) => a - b)).toEqual([STAGE.angebot, STAGE.verloren]);
  });

  it("setzt closed_at in Bezahlt und Verloren", async () => {
    const deal = await createDeal({ ...s, at: d("2026-02-01T10:00:00Z") }, { name: "Anna Beispiel", email: "anna@example.org", stagePos: STAGE.gewonnen, source: "formular" }, "postfach");
    await moveDeal({ ...s, at: d("2026-02-20T10:00:00Z") }, (await dealById(s, deal.id))!, STAGE.bezahlt, "bexio", { signal: "zahlung" });
    const [c] = await cards();
    expect(c!.deal.closedAt?.toISOString()).toBe("2026-02-20T10:00:00.000Z");
  });
});

describe("Nachfassen und Absagen", () => {
  it("bringt Karten ohne Reaktion nach der Frist zum Nachfassen, später nach Verloren", async () => {
    await run(offer("anna@example.org", "2026-03-01T10:00:00Z", "Anna Beispiel"));
    expect(await closeStale(s, d("2026-03-10T00:00:00Z"), 60, 14)).toBe(0);
    expect(await closeStale(s, d("2026-03-20T00:00:00Z"), 60, 14)).toBe(1);
    let [c] = await cards();
    expect(c!.pos).toBe(STAGE.nachfassen);
    expect(c!.deal.stageSince.toISOString()).toBe("2026-03-15T10:00:00.000Z");
    // Mail von uns in „Nachfassen“: Karte nach „Nachgefasst“ (zählt als Aktivität)
    await run(mail({ date: d("2026-03-22T10:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Wie geht es Ihnen?", text: "Guten Tag Anna" }));
    [c] = await cards();
    expect(c).toMatchObject({ pos: STAGE.nachgefasst, flags: ["aus Mail erkannt"] });
    expect(c!.deal.stageSince.toISOString()).toBe("2026-03-22T10:00:00.000Z");
    expect((await followUpCounts(s)).get(c!.id)).toBe(1);
    // Keine Antwort nach dem Nachfassen: nach 14 Tagen wieder „Nachfassen“ (Runde 2 von 3)
    expect(await closeStale(s, d("2026-04-01T00:00:00Z"), 60, 14, 3)).toBe(0);
    expect(await closeStale(s, d("2026-04-06T00:00:00Z"), 60, 14, 3)).toBe(1);
    [c] = await cards();
    expect(c!.pos).toBe(STAGE.nachfassen);
    expect(c!.deal.stageSince.toISOString()).toBe("2026-04-05T10:00:00.000Z");
    const nachfassen = (date: string, subject = "Kurze Frage") => run(mail({ date: d(date), from: "info@team.example.test", to: ["anna@example.org"], subject, text: "Guten Tag Anna" }));
    // Runde 2, dazu eine weitere Mail, solange sie in „Nachgefasst“ liegt: zählt auch
    await nachfassen("2026-04-07T10:00:00Z");
    await nachfassen("2026-04-09T10:00:00Z", "Noch eine Frage");
    [c] = await cards();
    expect(c!.pos).toBe(STAGE.nachgefasst);
    expect((await followUpCounts(s)).get(c!.id)).toBe(3);
    // Drei Runden erreicht: nach 14 Tagen ohne Antwort „Verloren“ statt wieder „Nachfassen“
    expect(await closeStale(s, d("2026-04-24T00:00:00Z"), 60, 14, 3)).toBe(1);
    [c] = await cards();
    expect(c!.pos).toBe(STAGE.verloren);
    expect(c!.flags).toContain("ohne Rückmeldung");
    expect(c!.deal.closedAt?.toISOString()).toBe("2026-04-23T10:00:00.000Z");
  });

  it("zählt die Runden neu, sobald die Karte wieder im Ablauf steht", async () => {
    await run(offer("anna@example.org", "2026-03-01T10:00:00Z", "Anna Beispiel"));
    await closeStale(s, d("2026-03-20T00:00:00Z"), 60, 14, 3);
    await run(mail({ date: d("2026-03-22T10:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Wie geht es Ihnen?" }));
    let [c] = await cards();
    expect((await followUpCounts(s)).get(c!.id)).toBe(1);
    // Sie antwortet: zurück nach „Angebot verschickt“, die Zählung beginnt neu
    await run(mail({ date: d("2026-03-23T10:00:00Z"), from: "anna@example.org", subject: "Re: Wie geht es Ihnen?" }));
    [c] = await cards();
    expect(c!.pos).toBe(STAGE.angebot);
    expect((await followUpCounts(s)).get(c!.id) ?? 0).toBe(0);
    // Mit maxFollowUps = 1 geht eine Karte nach der ersten Runde ohne Antwort gleich nach „Verloren“
    await closeStale(s, d("2026-04-10T00:00:00Z"), 60, 14, 1);
    await run(mail({ date: d("2026-04-11T10:00:00Z"), from: "info@team.example.test", to: ["anna@example.org"], subject: "Nachfrage" }));
    expect((await cards())[0]!.pos).toBe(STAGE.nachgefasst);
    await closeStale(s, d("2026-04-26T00:00:00Z"), 60, 14, 1);
    expect((await cards())[0]!.pos).toBe(STAGE.verloren);
  });

  it("holt eine Karte mit einer Antwort aus „Nachfassen“ zurück, aber nicht mit einer Abwesenheitsnotiz", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-03-01T10:00:00Z"));
    await run(offer("anna@example.org", "2026-03-02T10:00:00Z"));
    await closeStale(s, d("2026-03-20T00:00:00Z"), 60, 14);
    expect((await cards())[0]!.pos).toBe(STAGE.nachfassen);
    await run(mail({ date: d("2026-03-21T08:00:00Z"), from: "anna@example.org", subject: "Abwesenheitsnotiz: Unser Gespräch" }));
    expect((await cards())[0]!.pos).toBe(STAGE.nachfassen);
    await run(mail({ date: d("2026-03-22T08:00:00Z"), from: "anna@example.org", subject: "Re: Unser Gespräch" }));
    const [c] = await cards();
    expect(c!.pos).toBe(STAGE.angebot);
    expect(c!.deal.stageSince.toISOString()).toBe("2026-03-22T08:00:00.000Z");
  });

  it("selbst abgesagt: Verloren bis zur neuen Buchung; von uns abgesagt: Nachfassen mit „Termin neu ansetzen“", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-03-01T10:00:00Z"));
    await applyBooking({ ...s, at: d("2026-03-02T10:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    await applyBooking({ ...s, at: d("2026-03-05T10:00:00Z") }, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: null, canceledBy: "invitee" }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.verloren, flags: ["Termin abgesagt"] });
    await applyBooking({ ...s, at: d("2026-03-09T10:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: null }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gebucht, flags: [] });
    expect((await cards())[0]!.deal.closedAt).toBeNull();

    await applyBooking({ ...s, at: d("2026-03-10T10:00:00Z") }, { event: "kennenlernen", action: "abgesagt", email: "anna@example.org", name: null, canceledBy: "host" }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.nachfassen, flags: ["Termin neu ansetzen"] });
    await applyBooking({ ...s, at: d("2026-03-11T10:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@example.org", name: null }, "calendly");
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gebucht, flags: [] });
  });

  it("Zoom-Beitritt: gebucht → geführt, ohne Markierung", async () => {
    const deal = await createDeal({ ...s, at: d("2026-03-01T10:00:00Z") }, { name: "Anna Beispiel", email: "anna@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    await db.insert(schema.bookings).values({ calendlyUri: "u1", kind: "kennenlernen", startAt: d("2026-03-05T10:00:00Z"), status: "gebucht", dealId: deal.id, meetingId: "81234567890" });
    await run(mail({ date: d("2026-03-05T10:01:00Z"), from: "no-reply@zoom.us", subject: "AB ist dem Meeting beigetreten", text: "Meeting-ID\n812 3456 7890" }));
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gefuehrt, flags: [] });
  });
});

describe("Absage per Mail", () => {
  const book = async (email: string, startIso: string) => {
    await applyBooking({ ...s, at: d("2026-03-01T10:00:00Z") }, { event: "kennenlernen", action: "neu", email, name: "Anna Beispiel" }, "calendly");
    const deal = (await cards())[0]!;
    await db.insert(schema.bookings).values({ calendlyUri: `u-${email}`, kind: "kennenlernen", startAt: d(startIso), endAt: new Date(d(startIso).getTime() + 30 * 60_000), status: "gebucht", dealId: deal.id, inviteeEmailNorm: email, createdAt: d("2026-03-01T10:00:00Z") });
    return deal.id;
  };
  it("eine Absage vor dem Termin wirkt wie eine Absage in Calendly, nie als „nicht erschienen“", async () => {
    await book("anna@example.org", "2026-03-10T09:00:00Z");
    await run(mail({ date: d("2026-03-09T18:00:00Z"), from: "anna@example.org", subject: "Termin morgen", text: "Liebe Alex, leider bin ich krank und kann den Termin morgen nicht wahrnehmen." }));
    const [c] = await cards();
    expect(c).toMatchObject({ pos: STAGE.verloren, flags: ["Termin abgesagt"] });
    const [b] = await db.select().from(schema.bookings);
    expect(b!.attendance).toBe("abgesagt");
  });
  it("ein Wunsch zu verschieben → Nachfassen mit „Termin neu ansetzen“; „habe verschoben“ ändert nichts", async () => {
    await book("anna@example.org", "2026-03-10T09:00:00Z");
    await run(mail({ date: d("2026-03-08T18:00:00Z"), from: "anna@example.org", subject: "Termin", text: "Ich habe den Termin in Calendly schon verschoben." }));
    expect((await cards())[0]!.pos).toBe(STAGE.gebucht);
    await run(mail({ date: d("2026-03-09T18:00:00Z"), from: "anna@example.org", subject: "Termin", text: "Könnten wir den Termin auf nächste Woche verschieben?" }));
    expect((await cards())[0]).toMatchObject({ pos: STAGE.nachfassen, flags: ["Termin neu ansetzen"] });
  });
  it("erkennt Absage, Verschieben und Zoom-Probleme im eigenen Text", async () => {
    const { meetingNote } = await import("@crm/parsers");
    const n = (text: string) => meetingNote({ text, subject: "" });
    expect(n("Hallo, das hatte ich per Mail abgesagt. Liebe Grüße")).toBe("absage");
    expect(n("leider geht es mir sehr schlecht und ich liege wieder krank im Bett und kann den Termin heute nicht wahrnehmen")).toBe("absage");
    expect(n("Ich komme leider nicht ins Meeting rein!")).toBe("technik");
    expect(n("Ich bekomme das Zoom Gespräch nicht hin. Können wir vielleicht telefonieren?")).toBe("technik");
    expect(n("leider habe ich es nicht geschafft, in die zoom-webkonferenz einzusteigen! könnten sie mich auf mein mobile anrufen bitte")).toBe("technik");
    expect(n("Tut mir leid komme nicht so mit wie das geht. Für mich ist einfacher per Telefon")).toBe("technik");
    expect(n("Zoom Termin hat nicht funktioniert")).toBe("technik");
    // auch im Betreff, wenn der Text selbst nichts Eindeutiges sagt
    expect(meetingNote({ subject: "Zoom Termin hat nicht funktioniert", text: "Ich hatte heute einen Termin um 11:30. Leider. Können wir einen neuen Termin finden?" })).toBe("technik");
    expect(n("Ich freue mich auf unser Gespräch morgen!")).toBeNull();
    // Calendly-Fusszeile und zitierter Verlauf zählen nicht
    expect(n("Danke!\nÄnderungen an diesem Ereignis vornehmen: Verschieben Absagen")).toBeNull();
    expect(n("Gerne!\n\nAm 3.3.2026 schrieb Alex:\n> Sie können den Termin jederzeit absagen")).toBeNull();
  });
});

describe("Zusage von ihr", () => {
  it("wertet einen mitgeschickten unterschriebenen Vertrag als Zusage, auch aus „Verloren“; Fragen ohne Anhang nicht", async () => {
    await run(form("anna@example.org", "Anna Beispiel", "2026-03-01T10:00:00Z"));
    await run(offer("anna@example.org", "2026-03-02T10:00:00Z"));
    // Frage ohne Anhang: nichts
    await run(mail({ date: d("2026-03-03T10:00:00Z"), from: "anna@example.org", subject: "Re: Unser Gespräch", text: "Muss ich den Vertrag unterschreiben und zurückschicken?" }));
    expect((await cards())[0]!.pos).toBe(STAGE.angebot);
    // Anhang ohne Hinweis: nur „Unterlagen eingegangen“
    await run(mail({ date: d("2026-03-04T10:00:00Z"), from: "anna@example.org", subject: "Re: Unser Gespräch", text: "Hier noch das Foto.", attachments: ["IMG_2031.jpg"] }));
    expect((await cards())[0]).toMatchObject({ pos: STAGE.angebot, flags: ["Unterlagen eingegangen"] });
    // nach 60 Tagen ohne Aktivität verloren, dann kommt der unterschriebene Vertrag
    await closeStale(s, d("2026-06-01T00:00:00Z"), 60);
    expect((await cards())[0]!.pos).toBe(STAGE.verloren);
    await run(mail({ date: d("2026-06-05T10:00:00Z"), from: "anna@example.org", subject: "Coaching", text: "Liebe Alex, anbei findest du den unterschriebenen Coaching-Vertrag. Ich freue mich!", attachments: ["Scan.pdf"] }));
    const [c] = await cards();
    expect(c).toMatchObject({ pos: STAGE.gewonnen });
    expect(c!.flags).not.toContain("ohne Rückmeldung");
    const ev = await db.select().from(schema.events).where(eq(schema.events.dealId, c!.id));
    expect(ev.some((e) => (e.details as { signal?: string }).signal === "zusage_kundin")).toBe(true);
  });

  it("erkennt die Zusage auch am Dateinamen", async () => {
    const { isSignedConfirmation } = await import("@crm/parsers");
    expect(isSignedConfirmation({ text: "Hallo Alex, liebe Grüsse", attachments: ["Coachingvertrag_Muster.pdf"] })).toBe(true);
    expect(isSignedConfirmation({ text: "Hallo Alex, liebe Grüsse", attachments: ["Ferienfoto.jpg"] })).toBe(false);
    expect(isSignedConfirmation({ text: "Den Vertrag habe ich unterschrieben.", attachments: [] })).toBe(false);
    // zitierter Verlauf zählt nicht
    expect(isSignedConfirmation({ text: "Danke für das Gespräch!\n\nAm 3.3.2026 schrieb Alex:\n> Bitte den Vertrag unterschrieben zurückschicken", attachments: ["Bild.png"] })).toBe(false);
  });
});

describe("Personen", () => {
  it("erkennt dieselbe Person über den eindeutigen vollen Namen und merkt sich die zweite Adresse", async () => {
    await run(form("anna@privat.test", "Anna Beispiel", "2026-03-02T10:00:00Z"));
    await applyBooking({ ...s, at: d("2026-03-04T10:00:00Z") }, { event: "kennenlernen", action: "neu", email: "anna@firma.test", name: "beispiel anna" }, "calendly");
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]!.pos).toBe(STAGE.gebucht);
    const extra = await db.select().from(schema.contactEmails);
    expect(extra.map((e) => e.emailNorm)).toEqual(["anna@firma.test"]);
  });

  it("erkennt die zweite Adresse auch über den aus der Adresse abgeleiteten vollen Namen", async () => {
    await run(form("alina@privat.test", "Alina Beispiel", "2026-04-22T10:00:00Z"));
    await run(offer("alina.beispiel@firma.test", "2026-05-08T10:00:00Z"));
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]!.pos).toBe(STAGE.angebot);
    expect(c[0]!.flags).not.toContain("aus Mail erkannt");
    expect((await db.select().from(schema.contactEmails)).map((e) => e.emailNorm)).toEqual(["alina.beispiel@firma.test"]);
  });

  it("führt zusammen, wenn ein vervollständigter Name schon genau einer anderen Person gehört", async () => {
    await run(form("ariane@bank.test", "ariane", "2026-01-12T08:00:00Z"));
    await applyBooking({ ...s, at: d("2026-01-12T09:00:00Z") }, { event: "kennenlernen", action: "neu", email: "a.testname@gmx.test", name: "Ariane Testname" }, "calendly");
    expect((await db.select().from(schema.contacts)).length).toBe(2);
    // Zusage an die erste Adresse mit vollem Anzeigenamen: dieselbe Person
    await run(mail({ date: d("2026-02-03T10:00:00Z"), from: "info@team.example.test", to: ["ariane@bank.test"], recipientNames: { "ariane@bank.test": "Ariane Testname" }, subject: "Re: Gespräch", text: "Im Anhang der Einzahlungsschein.", attachments: ["Coaching-Fragebogen.pdf", "A. Testname.pdf"] }));
    const people = await db.select().from(schema.contacts);
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({ name: "Ariane Testname", emailNorm: "a.testname@gmx.test" });
    expect((await db.select().from(schema.contactEmails)).map((e) => e.emailNorm)).toEqual(["ariane@bank.test"]);
    expect((await cards()).every((c) => c.email === "a.testname@gmx.test")).toBe(true);
  });

  it("ordnet nicht über den Namen zu, wenn er nur ein Wort hat oder mehrfach vorkommt", async () => {
    await run(form("c1@example.org", "Claudia", "2026-03-02T10:00:00Z"));
    await run(form("c2@example.org", "Claudia", "2026-03-03T10:00:00Z"));
    await createDeal(s, { name: "Lea Muster", email: "lea1@example.org", stagePos: STAGE.anfrage, source: "formular" }, "postfach");
    await createDeal(s, { name: "Lea Muster", email: "lea2@example.org", stagePos: STAGE.anfrage, source: "formular" }, "postfach");
    await run(form("lea3@example.org", "Lea Muster", "2026-03-04T10:00:00Z"));
    expect(await cards()).toHaveLength(5);
  });

  it("vervollständigt einen Namen aus einer späteren Quelle, aber nie einen von Hand gesetzten", async () => {
    await run(form("celia@example.org", "celia", "2026-03-02T10:00:00Z"));
    expect((await cards())[0]!.name).toBe("Celia");
    await applyBooking({ ...s, at: d("2026-03-04T10:00:00Z") }, { event: "kennenlernen", action: "neu", email: "celia@example.org", name: "Celia Beispiel" }, "calendly");
    expect((await cards())[0]!.name).toBe("Celia Beispiel");

    await run(form("eva@example.org", "Eva", "2026-03-02T10:00:00Z"));
    await db.update(schema.contacts).set({ name: "Eva", nameAuto: false }).where(eq(schema.contacts.emailNorm, "eva@example.org"));
    await applyBooking(s, { event: "kennenlernen", action: "neu", email: "eva@example.org", name: "Eva Andere" }, "calendly");
    expect((await cards()).find((c) => c.email === "eva@example.org")!.name).toBe("Eva");
  });

  it("legt für Adressen des Teams keine Karten an und legt sie nicht in den Eingangskorb", async () => {
    expect((await run(offer("alex@example.org", "2026-03-02T10:00:00Z"))).status).toBe("ignoriert");
    expect(await applyBooking(s, { event: "coaching", action: "neu", email: "alex@example.org", name: "Alex" }, "calendly")).toBeNull();
    expect(await cards()).toHaveLength(0);
    expect(await db.select().from(schema.inboxItems)).toHaveLength(0);
  });

  it("legt für weitere Coaching-Termine einer bezahlten Kundin keine neue Karte an", async () => {
    const deal = await createDeal(s, { name: "Anna Beispiel", email: "anna@example.org", stagePos: STAGE.gewonnen, source: "formular" }, "postfach");
    await moveDeal(s, (await dealById(s, deal.id))!, STAGE.bezahlt, "bexio", { signal: "zahlung" });
    await applyBooking(s, { event: "coaching", action: "neu", email: "anna@example.org", name: "Anna Beispiel" }, "calendly");
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]!.pos).toBe(STAGE.bezahlt);
    const kinds = (await db.select().from(schema.events).where(eq(schema.events.dealId, deal.id))).map((e) => e.kind);
    expect(kinds).toContain("coaching_termin");
  });

  it("nimmt für eine unbekannte Adresse den Anzeigenamen oder leitet ihn sauber aus der Adresse ab", async () => {
    await run(offer("info@praxis-muster.test", "2026-03-02T10:00:00Z"));
    await run({ ...offer("kai.demo85@example.org", "2026-03-03T10:00:00Z") });
    await run(offer("x1@example.org", "2026-03-04T10:00:00Z", "sonja muster"));
    expect((await cards()).map((c) => c.name)).toEqual(["Praxis Muster", "Kai Demo", "Sonja Muster"]);
  });
});

describe("Namen", () => {
  it("schreibt Namen einheitlich", () => {
    expect(prettyName("anna.r.stoffel")).toBe("Anna R. Stoffel");
    expect(prettyName("Anna.R.Stoffel")).toBe("Anna R. Stoffel");
    expect(prettyName("manuela von winterfeld")).toBe("Manuela von Winterfeld");
    expect(prettyName("ANNA MÜLLER")).toBe("Anna Müller");
    expect(prettyName("  Amélie   Fiktiv ")).toBe("Amélie Fiktiv");
    expect(prettyName("Winzenried35")).toBe("Winzenried");
    expect(prettyName("anna-lena McDonald")).toBe("Anna-Lena McDonald");
  });

  it("leitet Namen aus Adressen ab, bei info@ aus der Anrede oder der Domain", () => {
    expect(nameFromAddress("anna.muster@example.org")).toBe("Anna Muster");
    expect(nameFromAddress("info@praxis-muster.test")).toBe("Praxis Muster");
    expect(nameFromAddress("info@isademo.test", "Liebe Isa,\n\nherzlichen Dank")).toBe("Isa");
    expect(nameFromAddress("sonjamuster35@example.org")).toBe("Sonjamuster");
  });

  it("vergleicht volle Namen unabhängig von Schreibweise und Reihenfolge", () => {
    expect(nameKeyOf("Zoë Müller-Weiss")).toBe(nameKeyOf("müller weiss zoe"));
    expect(nameKeyOf("Anna Strauß")).toBe("anna strauss");
  });
});

describe("Calendly-Schritte", () => {
  const item = (over: Partial<CalendlyItem["ev"]>, invitee: CalendlyItem["invitee"] = {}, kind: CalendlyItem["kind"] = "kennenlernen"): CalendlyItem => ({
    ev: { uri: "u", status: "active", created_at: "2026-03-01T10:00:00Z", start_time: "2026-03-10T10:00:00Z", end_time: "2026-03-10T10:45:00Z", updated_at: "2026-03-01T10:00:00Z", ...over },
    invitee,
    kind,
  });
  const now = d("2026-06-01T00:00:00Z").getTime();
  const steps = (i: CalendlyItem) => calendlySteps(i, now).map((st) => `${st.action}@${st.at.toISOString().slice(0, 10)}`);

  it("gebucht, dann vorbei (Kennenlerngespräch in der Vergangenheit)", () => {
    expect(steps(item({}))).toEqual(["neu@2026-03-01", "vorbei@2026-03-10"]);
  });
  it("abgesagt zum Zeitpunkt der Absage, verschoben als „ersetzt“", () => {
    expect(steps(item({ status: "canceled", updated_at: "2026-03-08T10:00:00Z" }, { cancellation: { created_at: "2026-03-07T10:00:00Z" } }))).toEqual(["neu@2026-03-01", "abgesagt@2026-03-07"]);
    expect(steps(item({ status: "canceled" }, { rescheduled: true }))).toEqual(["neu@2026-03-01", "ersetzt@2026-03-01"]);
  });
  it("nicht erschienen; Coaching nur gebucht; Kommendes nur gebucht", () => {
    expect(steps(item({}, { no_show: { created_at: "2026-03-10T11:00:00Z" } }))).toEqual(["neu@2026-03-01", "nicht_erschienen@2026-03-10"]);
    expect(steps(item({}, {}, "coaching"))).toEqual(["neu@2026-03-01"]);
    expect(steps(item({ start_time: "2026-07-01T10:00:00Z", end_time: "2026-07-01T10:45:00Z" }))).toEqual(["neu@2026-03-01"]);
  });
});

describe("Neuaufbau", () => {
  const line = (over: Record<string, unknown>) => JSON.stringify({ messageId: `<${crypto.randomUUID()}@x>`, folder: "inbox", date: "2026-03-02T09:00:00+01:00", from: "", to: ["info@team.example.test"], cc: [], subject: "", text: "", attachments: [], ...over });
  const formLine = (email: string, name: string, date: string) =>
    line({
      date,
      from: "AgentFlux <info@forms.example.test>",
      subject: "New message from AgentFlux",
      text: `${name}\n${email}\n${email}\n079 111 22 33\nDeine Nachricht an mich: Ich suche Klarheit.\nquiz_budget: 1500_3500\n---\n`,
      // wie vom Spamfilter bestätigt (DMARC)
      headers: { xSpamStatus: ["No, score=-1 DMARC_POLICY_ALLOW"] },
    });
  const invoice = (over: Partial<FetchedInvoice> = {}): FetchedInvoice => ({
    raw: { id: 7, document_nr: "RE-00007", is_valid_from: "2026-02-20", total: 1500, currency_id: 1, updated_at: "2026-03-01 10:00:00", total_received_payments: 1500 },
    status: "bezahlt",
    paid: 1500,
    program: null,
    contact: { name_1: "Beispiel", name_2: "Anna", mail: "anna@example.org" },
    paidAt: "2026-03-01",
    ...over,
  });
  const input = () =>
    Readable.from(
      [
        formLine("anna@example.org", "Anna Beispiel", "2026-02-01T10:00:00+01:00"),
        formLine("anna@example.org", "Anna Beispiel", "2026-10-01T10:00:00+02:00"),
        formLine("lea@example.org", "Lea Muster", "2026-01-05T10:00:00+01:00"),
      ].join("\n"),
    );
  const fetched = () => ({ calendly: { user: "u", items: [] }, bexio: { invoices: [invoice()], currencies: new Map([[1, "CHF"]]) } });
  const opts = (probe: boolean) => ({ input: input(), owner: "test", log: () => {}, probe, fetched: fetched(), now: d("2026-11-25T12:00:00Z").getTime() });

  it("verwirft im Probelauf alles und baut sonst in zeitlicher Reihenfolge neu auf", async () => {
    // Alte Karte aus einem früheren Abgleich: wird ersetzt
    await createDeal(s, { name: "Alt", email: "alt@example.org", stagePos: STAGE.anfrage, source: "formular" }, "postfach");
    await rebuild(s, opts(true));
    expect((await cards()).map((c) => c.email)).toEqual(["alt@example.org"]);

    await rebuild(s, opts(false));
    const c = await cards();
    const anna = c.filter((x) => x.email === "anna@example.org");
    // Bezahlt im März, im Oktober erneut angefragt: zweite Karte; seither nichts mehr, also „Nachfassen“ (14 Tage)
    expect(anna.map((x) => x.pos)).toEqual([STAGE.bezahlt, STAGE.nachfassen]);
    expect(anna[0]!.deal.closedAt?.toISOString().slice(0, 10)).toBe("2026-03-01");
    // Lea: seit Januar nichts mehr, also nach 60 Tagen „Verloren“ (ohne Rückmeldung)
    const lea = c.find((x) => x.email === "lea@example.org")!;
    expect(lea.pos).toBe(STAGE.verloren);
    expect(lea.flags).toContain(FLAG_STALE);
    expect(c.some((x) => x.email === "alt@example.org")).toBe(false);
    const [inv] = await db.select().from(schema.invoices);
    expect(inv).toMatchObject({ matchVia: "email", status: "bezahlt" });
  });

  it("bricht ab, wenn es Daten von Hand gibt, und ändert nichts", async () => {
    const deal = await createDeal(s, { name: "Alt", email: "alt@example.org", stagePos: STAGE.anfrage, source: "formular" }, "postfach");
    await db.insert(schema.dealNotes).values({ dealId: deal.id, authorId: adminId, bodyEnc: new Uint8Array([1]) });
    await expect(rebuild(s, opts(false))).rejects.toThrow(/Daten von Hand: 1 Notizen/);
    expect((await cards()).map((x) => x.email)).toEqual(["alt@example.org"]);
  });

  it("ordnet eine ältere Rechnung zu, sobald die Person eine Karte hat, wie der laufende Abgleich", async () => {
    const old = invoice({
      raw: { id: 12, document_nr: "RE-00012", is_valid_from: "2025-12-20", total: 2542.5, currency_id: 1, updated_at: "2025-12-22 10:00:00", total_received_payments: 2542.5 },
      paid: 2542.5,
      contact: { name_1: "Kundin", name_2: "Cara", mail: "cara@example.org" },
      paidAt: "2025-12-22",
    });
    const input = Readable.from([formLine("cara@example.org", "Cara Kundin", "2026-01-17T10:00:00+01:00")].join("\n"));
    const fetchedOld = { calendly: { user: "u", items: [] }, bexio: { invoices: [old], currencies: new Map([[1, "CHF"]]) } };
    await rebuild(s, { input, owner: "test", log: () => {}, probe: false, fetched: fetchedOld, now: d("2026-11-25T12:00:00Z").getTime() });
    expect((await cards()).find((x) => x.email === "cara@example.org")!.pos).toBe(STAGE.bezahlt);
    const [inv] = await db.select().from(schema.invoices);
    expect(inv).toMatchObject({ matchVia: "email" });
  });
});

describe("Stimmigkeit nach Nichterscheinen", () => {
  it("holt eine Karte aus „gebucht“ nach „Nicht erschienen“, wenn der letzte Termin vorbei und verpasst ist und kein neuer gebucht ist", async () => {
    const nika = await createDeal({ ...s, at: d("2026-11-25T10:22:00Z") }, { name: "Nika Beispiel", email: "nika@example.org", stagePos: STAGE.gebucht, source: "formular", flags: ["nicht erschienen"] }, "postfach");
    await db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/n1", kind: "kennenlernen", startAt: d("2026-11-30T11:00:00Z"), endAt: d("2026-11-30T11:30:00Z"), status: "gebucht", attendance: "nicht_erschienen", dealId: nika.id });
    // Zweite Karte: hat nach dem Nichterscheinen neu gebucht, bleibt in „gebucht“
    const lea = await createDeal({ ...s, at: d("2026-11-25T10:22:00Z") }, { name: "Lea Beispiel", email: "lea@example.org", stagePos: STAGE.gebucht, source: "formular" }, "postfach");
    await db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/l1", kind: "kennenlernen", startAt: d("2026-11-30T11:00:00Z"), status: "gebucht", attendance: "nicht_erschienen", dealId: lea.id });
    await db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/l2", kind: "kennenlernen", startAt: d("2026-12-10T11:00:00Z"), status: "gebucht", dealId: lea.id });
    expect(await noShowStillBooked(s, d("2026-12-03T20:00:00Z"))).toBe(1);
    const all = await cards();
    expect(all.find((c) => c.id === nika.id)).toMatchObject({ pos: STAGE.nicht_erschienen, flags: ["nicht erschienen"] });
    expect(all.find((c) => c.id === lea.id)!.pos).toBe(STAGE.gebucht);
    // Zweiter Lauf: nichts mehr
    expect(await noShowStillBooked(s, d("2026-12-03T21:00:00Z"))).toBe(0);
  });
});

describe("Antwort holt nie ohne Termin nach „gebucht“", () => {
  it("bringt eine Antwort nach dem Nichterscheinen nach „Nicht erschienen“, nach abgesagtem Termin nach „Neue Anfrage“", async () => {
    // Nika: gebucht → (alte Regel) Nachfassen nach Nichterscheinen → Antwort
    const nika = await createDeal({ ...s, at: d("2026-11-25T10:22:00Z") }, { name: "Nika Beispiel", email: "nika@example.org", stagePos: STAGE.gebucht, source: "formular" }, "postfach");
    await db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/a1", kind: "kennenlernen", startAt: d("2026-11-30T11:00:00Z"), status: "gebucht", attendance: "nicht_erschienen", dealId: nika.id });
    await moveDeal({ ...s, at: d("2026-11-30T11:30:00Z") }, (await dealById(s, nika.id))!, STAGE.nachfassen, "zoom", { allowBack: true, addFlags: ["nicht erschienen"], signal: "nicht_erschienen" });
    await run(mail({ date: d("2026-11-30T18:52:00Z"), from: "nika@example.org", subject: "Termin", text: "Liebe Alex, können wir den Termin verschieben?" }));
    expect((await cards()).find((c) => c.id === nika.id)!.pos).toBe(STAGE.nicht_erschienen);

    // Termin von uns abgesagt (Nachfassen, „Termin neu ansetzen“), sie antwortet: kein Termin → „Neue Anfrage“
    const mia = await createDeal({ ...s, at: d("2026-11-20T10:00:00Z") }, { name: "Mia Beispiel", email: "mia@example.org", stagePos: STAGE.gebucht, source: "formular" }, "postfach");
    await db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/m1", kind: "kennenlernen", startAt: d("2026-11-28T11:00:00Z"), status: "abgesagt", dealId: mia.id });
    await moveDeal({ ...s, at: d("2026-11-26T09:00:00Z") }, (await dealById(s, mia.id))!, STAGE.nachfassen, "calendly", { addFlags: ["Termin neu ansetzen"], signal: "termin_abgesagt_von_uns" });
    await run(mail({ date: d("2026-11-27T09:00:00Z"), from: "mia@example.org", subject: "Neuer Termin", text: "Gerne, wann passt es Ihnen?" }));
    expect((await cards()).find((c) => c.id === mia.id)!.pos).toBe(STAGE.anfrage);
  });

  it("zählt „krank“ allein nicht als Absage", async () => {
    const { meetingNote } = await import("@crm/parsers");
    expect(meetingNote({ subject: "Unser Gespräch", text: "Ich bin seit Wochen krank geschrieben und freue mich auf das Gespräch." })).toBeNull();
    expect(meetingNote({ subject: "Unser Gespräch", text: "Ich bin seit Wochen krank und freue mich auf Donnerstag." })).toBeNull();
    expect(meetingNote({ subject: "Termin", text: "Ich bin am Donnerstag leider verhindert." })).toBe("absage");
    expect(meetingNote({ subject: "Termin", text: "Leider bin ich krank und kann morgen nicht kommen." })).toBe("absage");
  });
});
