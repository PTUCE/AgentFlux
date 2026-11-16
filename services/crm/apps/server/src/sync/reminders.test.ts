/**
 * Automatische Erinnerungen: wer wann welche Erinnerung bekommt, nie doppelt, nur im Zeitfenster,
 * Wirkung auf dem Board. Alles mit erfundenen Daten, ohne Netz; Versand nur über eine Attrappe.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import type { Db } from "../db.ts";
import { createDeal, dealById, moveDeal, STAGE } from "./rules.ts";
import { activeKinds, inSendWindow, parseDays, plan, reminderTick, runReminders, REMINDERS, sendTestReminder } from "./reminders.ts";
import { fillTemplate, firstName, safeName, templateValues } from "../mail/reminders.ts";
import { setTransportFactoryForTests } from "../mail/smtp.ts";
import { readValues, updateSection } from "../settings/store.ts";

vi.mock("../settings/connections.ts", async (original) => ({ ...(await original<object>()), resolvePublic: async () => "203.0.113.25" }));

type S = Parameters<typeof runReminders>[0];
let s: S;
let db: Db;
let userId: string;
let sent: Record<string, unknown>[];
let failFor: Set<string>;
let failWith: (to: string) => Error;

const DAY = 86_400_000;
const NOW = new Date("2026-11-25T09:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

beforeEach(async () => {
  const pg = new PGlite();
  await runMigrations({
    exec: (q) => pg.exec(q),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  db = drizzle(pg, { schema }) as unknown as Db;
  const fieldKey = await crypto.subtle.importKey("raw", randomBytes(32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  s = { db, fieldKey, broadcaster: { publish: async () => {} } as unknown as S["broadcaster"] };
  const [u] = await db.insert(schema.users).values({ name: "Alex", email: "alex@example.org", role: "superadmin" }).returning();
  userId = u!.id;
  sent = [];
  failFor = new Set();
  failWith = () => Object.assign(new Error("abgelehnt"), { responseCode: 550, command: "RCPT TO", code: "EENVELOPE" });
  setTransportFactoryForTests(async (options) => ({
    async sendMail(message: Record<string, unknown>) {
      if (failFor.has(String(message.to))) throw failWith(String(message.to));
      sent.push({ ...message, options });
      return {};
    },
    close() {},
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

async function configure(over: Record<string, unknown> = {}, smtpOver: Record<string, unknown> = {}) {
  await updateSection(
    db,
    s.fieldKey,
    userId,
    "smtp",
    { enabled: true, host: "smtp.beispiel.test", port: 465, user: "info@team.example.test", fromName: "AgentFlux", from: "info@team.example.test", recipients: "", ...smtpOver },
    { password: "smtp-geheim" },
  );
  await updateSection(
    db,
    s.fieldKey,
    userId,
    "erinnerung",
    {
      enabled: true,
      bookingLink: "https://calendly.com/agentflux/kennenlernen",
      noShowEnabled: true,
      noShowDays: "1, 7",
      noBookingEnabled: true,
      noBookingDays: "3, 10",
      ...over,
    },
    {},
  );
}

let seq = 0;
async function card(name: string, createdDaysAgo: number, opts: { email?: string; flags?: string[]; stagePos?: number } = {}) {
  const email = opts.email ?? `${name.split(" ")[0]!.toLowerCase()}${++seq}@example.org`;
  return createDeal({ ...s, at: ago(createdDaysAgo) }, { name, email, stagePos: opts.stagePos ?? STAGE.anfrage, source: "formular", flags: opts.flags ?? [] }, "postfach");
}
async function incomingMail(dealId: string, daysAgo: number) {
  const id = crypto.randomUUID();
  await db.insert(schema.emails).values({ id, messageId: `<m${++seq}@x>`, folder: "INBOX", direction: "ein", receivedAt: ago(daysAgo), kind: "eingang", status: "verarbeitet", dealId });
}
async function booking(dealId: string, daysAgo: number, status: "gebucht" | "nicht_erschienen" = "gebucht") {
  await db.insert(schema.bookings).values({ calendlyUri: `https://calendly.test/${++seq}`, kind: "kennenlernen", startAt: ago(daysAgo), status, dealId });
}
const rows = () => db.select().from(schema.reminders);

describe("Erinnerungen: Hilfsfunktionen", () => {
  it("liest Tage, kennt das Versandfenster und füllt die Platzhalter", () => {
    expect(parseDays("10, 3 3;7")).toEqual([3, 7, 10]);
    expect(inSendWindow(NOW)).toBe(true);
    expect(inSendWindow(new Date("2026-11-28T09:00:00Z"))).toBe(false); // Samstag
    expect(inSendWindow(new Date("2026-11-25T06:30:00Z"))).toBe(false); // 07:30
    expect(inSendWindow(new Date("2026-11-25T17:00:00Z"))).toBe(false); // 18:00
    expect(firstName("Anna Beispiel")).toBe("Anna");
    expect(firstName("anna@example.org")).toBe("");
    const v = templateValues({ name: "Anna Beispiel", termin: null, link: "https://x.ch/b" });
    expect(fillTemplate("Guten Tag {vorname}, am {termin}: {link} {unbekannt}", v)).toBe("Guten Tag Anna, am vereinbarten Termin: https://x.ch/b {unbekannt}");
    // Namen aus dem Formular nur, wenn sie wie Namen aussehen: kein Link, keine Werbung in der Erinnerung
    expect(safeName("Anne-Marie O'Neill")).toBe("Anne-Marie O'Neill");
    expect(safeName("Zoë Müller")).toBe("Zoë Müller");
    expect(safeName("Gewinn https://abc1.com/x")).toBe("");
    expect(safeName("Gratis www.spam.ch")).toBe("");
    expect(safeName("Anna 2024")).toBe("");
    expect(templateValues({ name: "Klick hier: spam.ch", termin: null, link: "" })).toMatchObject({ vorname: "", name: "" });
  });
});

describe("Erinnerungen: wer bekommt welche", () => {
  it("kein Termin: nur Karten ohne Buchung, ohne eigene Mail, nicht vom Team, und nur den spätesten fälligen Schritt", async () => {
    const anna = await card("Anna Beispiel", 3.5);
    const berta = await card("Berta Gebucht", 3.5);
    await booking(berta.id, -2);
    await card("Carla Unbestaetigt", 3.5, { flags: ["Absender nicht bestätigt"] });
    const dora = await card("Dora Schreibt", 3.5);
    await incomingMail(dora.id, 2);
    const erna = await card("Erna Spaet", 11);
    await card("Frida Alt", 20);
    await card("Gina Team", 3.5, { email: "gina@team.example.test" });
    // Stand schon einmal in „gebucht“ (Termin per Telefon vereinbart, Karte von Hand zurück): keine Erinnerung
    const hanna = await card("Hanna Zurueck", 3.5);
    const h = (await dealById(s, hanna.id))!;
    await moveDeal({ ...s, at: ago(3) }, h, STAGE.gebucht, "abgleich", { signal: "test" });
    await moveDeal({ ...s, at: ago(2) }, h, STAGE.anfrage, "abgleich", { allowBack: true, signal: "test" });
    const ida = await card("Ida Neu", 1);

    const cfg = await readValues(db, "erinnerung");
    const due = (await plan(s, NOW, activeKinds(cfg, true))).filter((p) => p.due);
    expect(due.map((p) => [p.name, p.kind, p.step, p.days])).toEqual([
      ["Erna Spaet", "kein_termin", 2, 10],
      ["Anna Beispiel", "kein_termin", 1, 3],
    ]);
    expect(due.find((p) => p.dealId === anna.id)!.dueAt).toEqual(new Date(Math.floor(ago(0.5).getTime() / 1000) * 1000));
    expect(due.some((p) => p.dealId === erna.id)).toBe(true);
    // Vorschau: Ida bekommt die erste in zwei Tagen
    const soon = await plan(s, NOW, activeKinds(cfg, true), 14 * DAY);
    expect(soon.find((p) => p.dealId === ida.id)).toMatchObject({ due: false, step: 1, days: 3 });
  });

  it("nicht erschienen: Karte in „Nicht erschienen“, mit dem verpassten Termin", async () => {
    const lea = await card("Lea Muster", 5);
    await booking(lea.id, 1.3, "nicht_erschienen");
    const d = (await dealById(s, lea.id))!;
    await moveDeal({ ...s, at: ago(1.2) }, d, STAGE.nicht_erschienen, "zoom", { allowBack: true, addFlags: ["nicht erschienen"], signal: "nicht_erschienen" });
    const cfg = await readValues(db, "erinnerung");
    const due = (await plan(s, NOW, activeKinds(cfg, true))).filter((p) => p.due);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ name: "Lea Muster", kind: "nicht_erschienen", step: 1, days: 1 });
    expect(due[0]!.termin).toBe("Di 24.11., 02:48");
  });
});

describe("Erinnerungen: Versand", () => {
  it("verschickt fällige Erinnerungen einmal, über den Mailversand, und wirkt wie eine Mail von Hand", async () => {
    await configure();
    const anna = await card("Anna Beispiel", 3.5);
    const kara = await card("Kara Nachfassen", 3.5);
    await moveDeal({ ...s, at: ago(1) }, (await dealById(s, kara.id))!, STAGE.nachfassen, "abgleich", { signal: "nachfassen", activity: false });

    const r = await runReminders(s, { now: NOW });
    expect(r).toMatchObject({ due: 2, sent: 2, failed: 0 });
    expect(sent.map((m) => String(m.to).replace(/\d+@.*/, "")).sort()).toEqual(["anna", "kara"]);
    const toAnna = sent.find((m) => String(m.to).startsWith("anna"))!;
    expect(toAnna).toMatchObject({
      from: { name: "AgentFlux", address: "info@team.example.test" },
      subject: "Ihr Kennenlerngespräch",
      options: { host: "203.0.113.25", auth: { user: "info@team.example.test", pass: "smtp-geheim" }, tls: { servername: "smtp.beispiel.test" } },
    });
    expect(String(toAnna.text)).toContain("Guten Tag Anna");
    // Wie von Hand geschrieben: keine Kopfzeilen, die die Mail als automatisch kennzeichnen, kein Hinweis auf das CRM
    expect(toAnna.headers).toBeUndefined();
    expect(toAnna.xMailer).toBe(false);
    expect(`${toAnna.subject} ${toAnna.text} ${JSON.stringify(toAnna.from)}`).not.toMatch(/CRM|automatisch/i);
    expect(String(toAnna.text)).toContain("https://calendly.com/agentflux/kennenlernen");
    expect((await rows()).map((x) => x.status)).toEqual(["gesendet", "gesendet"]);

    // Board: Neue Anfrage → Markierung „eingeladen“; Nachfassen → Nachgefasst; Verlauf mit „erinnerung“
    expect((await dealById(s, anna.id))!).toMatchObject({ actualPos: STAGE.anfrage, flags: ["nachgefasst"] });
    expect((await dealById(s, kara.id))!.actualPos).toBe(STAGE.nachgefasst);
    const ev = await db.select().from(schema.events).where(eq(schema.events.kind, "erinnerung"));
    expect(ev).toHaveLength(2);
    expect(ev[0]).toMatchObject({ actorSystem: "erinnerung", details: { art: "kein_termin", schritt: 1, tage: 3 } });

    // Derselbe Lauf noch einmal: nichts Neues
    expect(await runReminders(s, { now: new Date(NOW.getTime() + 3_600_000) })).toMatchObject({ due: 0, sent: 0 });
    // Zweiter Schritt (10 Tage nach der Anfrage) geht eine Woche später hinaus (Mittwoch, 10 Uhr), an beide
    const later = await runReminders(s, { now: new Date(NOW.getTime() + 7 * DAY) });
    expect(later).toMatchObject({ sent: 2 });
    // reminders.step = Tage nach dem Auslöser
    expect((await rows()).filter((x) => x.step === 10)).toHaveLength(2);
    expect(sent).toHaveLength(4);
  });

  it("schickt nichts, wenn ausgeschaltet, ausserhalb der Versandzeit oder die Art aus ist; der Probelauf zeigt trotzdem", async () => {
    await configure({ enabled: false });
    await card("Anna Beispiel", 3.5);
    expect(await runReminders(s, { now: NOW })).toMatchObject({ skipped: "aus", sent: 0 });
    const probe = await runReminders(s, { now: NOW, probe: true });
    expect(probe).toMatchObject({ due: 1, sent: 0 });
    expect(probe.planned[0]!.name).toBe("Anna Beispiel");
    await configure({ enabled: true });
    expect(await runReminders(s, { now: new Date("2026-11-28T09:00:00Z") })).toMatchObject({ skipped: "ausserhalb", sent: 0 });
    await configure({ enabled: true, noBookingEnabled: false });
    expect(await runReminders(s, { now: NOW })).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("wiederholt einen abgelehnten Versand höchstens dreimal und bricht bei falscher Anmeldung den Lauf ab", async () => {
    await configure();
    const anna = await card("Anna Beispiel", 3.5);
    const bea = await card("Bea Zweite", 3.5);
    const to = (id: string) => db.select({ email: schema.contacts.email }).from(schema.contacts).innerJoin(schema.deals, eq(schema.deals.contactId, schema.contacts.id)).where(eq(schema.deals.id, id));
    const annaMail = (await to(anna.id))[0]!.email!;
    failFor.add(annaMail);
    // Adresse abgelehnt (550): Anna Fehler, Bea geht trotzdem hinaus
    expect(await runReminders(s, { now: NOW })).toMatchObject({ sent: 1, failed: 1 });
    for (const hour of [1, 2, 3]) await runReminders(s, { now: new Date(NOW.getTime() + hour * 3_600_000) });
    const annaRow = (await rows()).find((x) => x.dealId === anna.id)!;
    expect(annaRow).toMatchObject({ status: "fehler", attempts: 3 });
    expect(annaRow.error).toContain("550");
    expect(sent.map((m) => m.to)).toEqual([(await to(bea.id))[0]!.email]);

    // Anmeldung abgelehnt (535): Lauf bricht nach dem ersten Fehlschlag ab, ohne einen Versuch zu verbrauchen
    await card("Cora Drei", 3.5);
    await card("Dana Vier", 3.5);
    failWith = () => Object.assign(new Error("auth"), { responseCode: 535, command: "AUTH PLAIN", code: "EAUTH" });
    failFor = new Set([...(await db.select({ email: schema.contacts.email }).from(schema.contacts)).map((c) => c.email!)]);
    const r = await runReminders(s, { now: new Date(NOW.getTime() + 5 * 3_600_000) });
    expect(r.failed).toBe(1);
    expect(r.errors[0]).toContain("535");
    expect((await rows()).filter((x) => x.status !== "gesendet").map((x) => x.dealId)).toEqual([anna.id]);
  });

  it("wiederholt nicht, wenn unklar ist, ob die Mail angekommen ist", async () => {
    await configure();
    const anna = await card("Anna Beispiel", 3.5);
    await card("Bea Zweite", 3.5);
    failWith = () => Object.assign(new Error("timeout"), { code: "ETIMEDOUT", command: "DATA" });
    failFor = new Set([...(await db.select({ email: schema.contacts.email }).from(schema.contacts)).map((c) => c.email!)]);
    const r = await runReminders(s, { now: NOW });
    expect(r).toMatchObject({ sent: 0, failed: 1 });
    expect(r.errors[0]).toContain("unklar");
    const [row] = await rows();
    expect(row).toMatchObject({ status: "fehler", attempts: 3 });
    // Nächster Lauf: dieser Schritt nicht noch einmal, die andere Karte schon
    failFor = new Set();
    await runReminders(s, { now: new Date(NOW.getTime() + 3_600_000) });
    const after = await rows();
    expect(after.find((x) => x.dealId === row!.dealId)).toMatchObject({ status: "fehler", attempts: 3 });
    expect(after.filter((x) => x.status === "gesendet").map((x) => x.dealId)).toEqual([row!.dealId === anna.id ? after.find((x) => x.dealId !== anna.id)!.dealId : anna.id]);
    expect(sent).toHaveLength(1);
  });

  it("schickt einer Person mit zwei Karten nur eine Erinnerung und nichts doppelt, wenn die Tage geändert werden", async () => {
    await configure();
    const first = await card("Anna Beispiel", 3.5, { email: "anna@example.org" });
    await createDeal({ ...s, at: ago(3.5) }, { name: "Anna Beispiel", email: "anna@example.org", stagePos: STAGE.anfrage, source: "formular", contactId: first.contactId }, "postfach");
    expect(await runReminders(s, { now: NOW })).toMatchObject({ due: 2, sent: 1 });
    // Liste „3, 10“ → „3, 7, 10“, nachdem der 10-Tage-Schritt verschickt ist: nichts noch einmal
    await runReminders(s, { now: new Date(NOW.getTime() + 7 * DAY) });
    const before = sent.length;
    await configure({ noBookingDays: "3, 7, 10" });
    expect(await runReminders(s, { now: new Date(NOW.getTime() + 7 * DAY + 3_600_000) })).toMatchObject({ sent: 0 });
    expect(sent).toHaveLength(before);
  });

  it("läuft stündlich unter einer Sperre und hält das Ergebnis fest", async () => {
    await configure();
    await card("Anna Beispiel", 3.5);
    expect(await reminderTick(s, "test", NOW)).toMatchObject({ sent: 1 });
    const [state] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, REMINDERS));
    expect(state).toMatchObject({ lastError: null });
    expect(state!.lastOkAt).toBeInstanceOf(Date);
    const [lease] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, `lease:${REMINDERS}`));
    expect(lease?.leaseOwner ?? null).toBeNull();
  });
});

describe("Erinnerungen: Einstellungen", () => {
  it("prüft Tage, Platzhalter und Buchungslink und lässt das Passwort nicht auf einen neuen Server mitwandern", async () => {
    const save = (over: Record<string, unknown>) => updateSection(db, s.fieldKey, userId, "erinnerung", { ...over }, {});
    await expect(save({ noShowDays: "0, 500" })).rejects.toThrow(/1 bis 5 Zahlen/);
    await expect(save({ noShowText: "Liebe {vornahme}" })).rejects.toThrow(/Unbekannter Platzhalter/);
    await expect(save({ noBookingEnabled: true, bookingLink: "" })).rejects.toThrow(/Buchungslink fehlt/);
    await expect(save({ bookingLink: "http://calendly.com/x" })).rejects.toThrow(/https/);
    await expect(save({ noShowSubject: "Zeile\nzwei" })).rejects.toThrow(/Zeilenumbrüche/);
    // Mehrzeiliger Text ist erlaubt, Vorgaben stehen bereit
    await save({ noShowText: "Guten Tag {vorname}\n\nNeuer Termin: {link}", bookingLink: "https://calendly.com/x" });
    const v = await readValues(db, "erinnerung");
    expect(v.noShowText).toBe("Guten Tag {vorname}\n\nNeuer Termin: {link}");
    expect(v.noBookingText).toContain("{link}");
    expect(v.enabled).toBe(false);
    // Kein eigener Mailzugang mehr: Zugangsangaben im Abschnitt Erinnerungen werden abgelehnt
    await expect(updateSection(db, s.fieldKey, userId, "erinnerung", {}, { password: "x" })).rejects.toThrow(/Unbekannte Zugangsangabe/);
  });

  it("verschickt nichts, solange der Mailversand ausgeschaltet ist, auch wenn die Erinnerungen an sind", async () => {
    await configure({}, { enabled: false });
    await card("Anna Beispiel", 3.5);
    const r = await runReminders(s, { now: NOW });
    expect(r).toMatchObject({ sent: 0, failed: 1 });
    expect(r.errors[0]).toContain("Mailversand ist ausgeschaltet");
    expect(await rows()).toHaveLength(0);
  });
});

describe("Mailversand: Absender-Name", () => {
  it("nimmt einen Namen als Absender, aber keine Adresse darin", async () => {
    const save = (fromName: string) => updateSection(db, s.fieldKey, userId, "smtp", { enabled: false, host: "smtp.beispiel.test", port: 465, user: "info@team.example.test", fromName, from: "", recipients: "" }, {});
    await save("AgentFlux");
    expect((await readValues(db, "smtp")).fromName).toBe("AgentFlux");
    await expect(save("Alex <info@team.example.test>")).rejects.toThrow(/nur den Namen/);
  });
});

describe("Erinnerungen: Testmail", () => {
  it("schickt die Erinnerung mit Beispiel-Werten an die Testadresse, auch wenn die Erinnerungen aus sind, nie an eine Karte", async () => {
    await configure({ enabled: false, testAddress: "alex@example.org" });
    await card("Anna Echt", 3.5, { email: "echt@example.org" });
    expect(await sendTestReminder(s, "nicht_erschienen")).toBe("alex@example.org");
    expect(await sendTestReminder(s, "kein_termin")).toBe("alex@example.org");
    expect(sent.map((m) => m.to)).toEqual(["alex@example.org", "alex@example.org"]);
    expect(String(sent[0]!.text)).toContain("Guten Tag Anna");
    expect(String(sent[0]!.text)).toContain("Do 3.12., 10:00");
    expect(sent[0]!.subject).toBe("Neuer Termin für unser Kennenlerngespräch");
    expect(sent[1]!.subject).toBe("Ihr Kennenlerngespräch");
    // Kein Eintrag bei den Erinnerungen, keine Bewegung
    expect(await rows()).toHaveLength(0);
  });

  it("verlangt eine Testadresse und einen eingerichteten Mailversand", async () => {
    await configure({ testAddress: "" });
    await expect(sendTestReminder(s, "kein_termin")).rejects.toThrow(/Adresse für Testmails/);
    await configure({ testAddress: "alex@example.org" }, { enabled: false });
    await expect(sendTestReminder(s, "kein_termin")).rejects.toThrow(/Mailversand ist ausgeschaltet/);
    expect(sent).toHaveLength(0);
  });
});
