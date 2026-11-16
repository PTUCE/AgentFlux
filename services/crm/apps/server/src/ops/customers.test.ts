/** Kundenkartei: Suche, Register, Filter, Anlegen, Öffnen (mit Zugriffsprotokoll), Ändern, Eingabeprüfung. */
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

async function create(body: Record<string, unknown>) {
  const res = await admin.call("customers.create", body);
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.data as { id: string; existed: boolean; dealId: string | null };
}

async function list(body: Record<string, unknown> = {}) {
  const res = await admin.call("customers.list", body);
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.data as {
    items: { id: string; name: string; email: string | null; phone: string | null; extraEmails: number; deals: number; openDeal: { id: string; stage: { name: string; kind: string; color: string } } | null; latestDeal: { id: string } | null; lastActivity: string | null; paid: { currency: string | null; amount: number }[] }[];
    next: string | null;
    letters: Record<string, number>;
    total: number;
    phoneLimited: boolean;
  };
}

const names = async (body: Record<string, unknown> = {}) => (await list(body)).items.map((i) => i.name);

async function stages() {
  return env.db.select().from(schema.stages).orderBy(schema.stages.position);
}

describe("customers.list", () => {
  beforeEach(async () => {
    await create({ name: "Anna Muster", email: "anna@example.org", phone: "079 123 45 67" });
    await create({ name: "Beatrice Müller", email: "bea@example.org", phone: "+41 44 555 66 77" });
    await create({ name: "Berta Demo", email: "berta@beispiel.test" });
    await create({ name: "Ölz Oskar" });
    await create({ name: "(Unbekannt)" });
  });

  it("sortiert nach Namen ohne Akzente und zählt je Anfangsbuchstabe", async () => {
    const res = await list();
    expect(res.items.map((i) => i.name)).toEqual(["(Unbekannt)", "Anna Muster", "Beatrice Müller", "Berta Demo", "Ölz Oskar"]);
    expect(res.letters).toEqual({ "#": 1, A: 1, B: 2, O: 1 });
    expect(res.total).toBe(5);
    expect(res.next).toBeNull();

    const b = await list({ letter: "B" });
    expect(b.items.map((i) => i.name)).toEqual(["Beatrice Müller", "Berta Demo"]);
    expect(b.total).toBe(2);
    // Das Register bleibt vollständig, auch wenn ein Buchstabe gewählt ist
    expect(b.letters).toEqual(res.letters);
    expect(await names({ letter: "O" })).toEqual(["Ölz Oskar"]);
    expect(await names({ letter: "#" })).toEqual(["(Unbekannt)"]);
    expect(await names({ letter: "Z" })).toEqual([]);
  });

  it("blättert mit dem Cursor weiter", async () => {
    const first = await list({ limit: 2 });
    expect(first.items.map((i) => i.name)).toEqual(["(Unbekannt)", "Anna Muster"]);
    expect(first.next).toBe(first.items[1]!.id);
    const second = await list({ limit: 2, before: first.next });
    expect(second.items.map((i) => i.name)).toEqual(["Beatrice Müller", "Berta Demo"]);
    const third = await list({ limit: 2, before: second.next });
    expect(third.items.map((i) => i.name)).toEqual(["Ölz Oskar"]);
    expect(third.next).toBeNull();
    // Unbekannter Cursor: leere Seite
    expect((await list({ before: crypto.randomUUID() })).items).toEqual([]);
  });

  it("sucht nach Name, Haupt-Adresse und weiterer Adresse", async () => {
    expect(await names({ q: "anna" })).toEqual(["Anna Muster"]);
    expect(await names({ q: "MULLER" })).toEqual(["Beatrice Müller"]);
    expect(await names({ q: "müller" })).toEqual(["Beatrice Müller"]);
    expect(await names({ q: "beispiel.test" })).toEqual(["Berta Demo"]);
    expect(await names({ q: "%" })).toEqual([]);
    expect(await names({ q: "_" })).toEqual([]);

    const [anna] = await env.db.select().from(schema.contacts).where(eq(schema.contacts.emailNorm, "anna@example.org"));
    await env.db.insert(schema.contactEmails).values({ contactId: anna!.id, emailNorm: "a.muster@firma.test" });
    const res = await list({ q: "firma.test" });
    expect(res.items.map((i) => i.name)).toEqual(["Anna Muster"]);
    expect(res.items[0]!.extraEmails).toBe(1);
    // Suche mit Buchstabe: Register zählt die Treffer
    expect((await list({ q: "e", letter: "B" })).letters).toMatchObject({ B: 2 });
  });

  it("sucht nach Telefonnummer, obwohl sie verschlüsselt gespeichert ist", async () => {
    const raw = await env.pg.query<{ c: string }>("SELECT string_agg(phone_enc::text, '') AS c FROM contacts");
    expect(raw.rows[0]!.c).not.toContain(Buffer.from("079 123").toString("hex"));

    expect(await names({ q: "079 123 45 67" })).toEqual(["Anna Muster"]);
    expect(await names({ q: "0791234567" })).toEqual(["Anna Muster"]);
    expect(await names({ q: "+41 79 123 45 67" })).toEqual(["Anna Muster"]);
    expect(await names({ q: "123 45" })).toEqual(["Anna Muster"]);
    expect(await names({ q: "044 555" })).toEqual(["Beatrice Müller"]);
    expect(await names({ q: "5556677" })).toEqual(["Beatrice Müller"]);
    expect(await names({ q: "999 99 99" })).toEqual([]);
    // Zu kurz für eine Telefonsuche
    expect(await names({ q: "12" })).toEqual([]);

    const row = (await list({ q: "079 123" })).items[0]!;
    expect(row.phone).toBe("079 123 45 67");
    expect((await list({ q: "079 123" })).phoneLimited).toBe(false);
  });

  it("begrenzt Telefonsuchen pro Person und Minute", async () => {
    for (let i = 0; i < 30; i++) expect((await list({ q: "0791234567" })).items).toHaveLength(1);
    const limited = await list({ q: "0791234567" });
    expect(limited).toMatchObject({ items: [], phoneLimited: true });
    // Suche nach Namen geht weiter
    expect(await names({ q: "anna" })).toEqual(["Anna Muster"]);
  }, 30_000);

  it("protokolliert Suchen ohne Suchbegriff, höchstens einmal pro Minute", async () => {
    await list({ q: "anna" });
    await list({ q: "berta" });
    await list({ letter: "A" });
    const rows = await env.db.select().from(schema.accessLog).where(eq(schema.accessLog.kind, "suche"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dealId).toBeNull();
  });

  it("filtert nach offenen, gewonnenen Karten und Personen ohne Karte", async () => {
    const st = await stages();
    const won = st.find((s) => s.kind === "won")!;
    const offen = await create({ name: "Clara Offen", email: "clara@example.org", createDeal: true });
    const gewonnen = await create({ name: "Dora Gewonnen", createDeal: true, stageId: won.id });
    expect(offen.dealId).toBeTruthy();

    expect(await names({ filter: "offen" })).toEqual(["Clara Offen"]);
    expect(await names({ filter: "gewonnen" })).toEqual(["Dora Gewonnen"]);
    const ohne = await list({ filter: "ohne_karte" });
    expect(ohne.items.map((i) => i.name)).toEqual(["(Unbekannt)", "Anna Muster", "Beatrice Müller", "Berta Demo", "Ölz Oskar"]);
    expect(ohne.letters).toEqual({ "#": 1, A: 1, B: 2, O: 1 });
    expect((await list({ filter: "alle" })).total).toBe(7);

    const all = await list({ q: "Gewonnen" });
    expect(all.items[0]).toMatchObject({ id: gewonnen.id, deals: 1, openDeal: null, latestDeal: { id: gewonnen.dealId } });
    const open = (await list({ q: "Clara" })).items[0]!;
    expect(open.openDeal).toMatchObject({ id: offen.dealId, stage: { name: st[0]!.name, kind: "open" } });
    expect(open.openDeal!.stage.color).toMatch(/^#/);
  });

  it("zeigt Anzahl Karten, Bezahlt je Währung und letzte Tätigkeit", async () => {
    const c = await create({ name: "Eva Zahlerin", createDeal: true });
    await env.db.insert(schema.invoices).values([
      { bexioId: 1, documentNr: "RE-1", numberKey: "1", status: "bezahlt", currency: "CHF", total: "1500.00", paid: "1500.00", issuedAt: "2026-03-01", dealId: c.dealId },
      { bexioId: 2, documentNr: "RE-2", numberKey: "2", status: "teilweise_bezahlt", currency: "CHF", total: "800.00", paid: "250.50", issuedAt: "2026-04-01", dealId: c.dealId },
      { bexioId: 3, documentNr: "RE-3", numberKey: "3", status: "offen", currency: "EUR", total: "300.00", paid: "0", issuedAt: "2026-05-01", dealId: c.dealId },
    ]);
    const row = (await list({ q: "Zahlerin" })).items[0]!;
    expect(row.deals).toBe(1);
    expect(row.paid).toEqual([{ currency: "CHF", amount: 1750.5 }]);
    expect(row.lastActivity).not.toBeNull();
    expect(Date.now() - new Date(row.lastActivity!).getTime()).toBeLessThan(60_000);
  });
});

describe("customers.create", () => {
  it("legt eine Person an und speichert die Telefonnummer verschlüsselt", async () => {
    const c = await create({ name: "  Anna Test  ", email: "Anna@Example.org", phone: "+41 79 000 00 00" });
    expect(c).toMatchObject({ existed: false, dealId: null });
    const [row] = await env.db.select().from(schema.contacts).where(eq(schema.contacts.id, c.id));
    expect(row).toMatchObject({ name: "Anna Test", email: "Anna@Example.org", emailNorm: "anna@example.org" });
    expect(Buffer.from(row!.phoneEnc!).toString("latin1")).not.toContain("+41 79 000 00 00");
    expect(row!.phoneEnc![0]).toBe(1);
    expect(await env.db.select().from(schema.deals)).toHaveLength(0);
  });

  it("verwendet eine bestehende Person mit derselben Adresse statt eines Doppels", async () => {
    const a = await create({ name: "Anna", email: "anna@example.org" });
    const again = await create({ name: "Anna Doppel", email: " ANNA@example.org ", createDeal: true });
    expect(again).toEqual({ id: a.id, existed: true, dealId: null });
    await env.db.insert(schema.contactEmails).values({ contactId: a.id, emailNorm: "anna.zwei@example.org" });
    expect(await create({ name: "Anna Zwei", email: "anna.zwei@example.org" })).toEqual({ id: a.id, existed: true, dealId: null });
    expect(await env.db.select().from(schema.contacts)).toHaveLength(1);
    expect(await env.db.select().from(schema.deals)).toHaveLength(0);
  });

  it("legt auf Wunsch gleich eine Karte an, mit Verlauf und Notiz", async () => {
    const st = await stages();
    const c = await create({ name: "Clara", email: "clara@example.org", phone: "079 111 22 33", note: "Rückruf am Montag", createDeal: true, stageId: st[2]!.id });
    expect(c.existed).toBe(false);
    const [deal] = await env.db.select().from(schema.deals).where(eq(schema.deals.id, c.dealId!));
    expect(deal).toMatchObject({ contactId: c.id, stageId: st[2]!.id, source: "hand", version: 1 });
    const [me] = await env.db.select().from(schema.users);
    const events = await env.db.select().from(schema.events).where(eq(schema.events.dealId, c.dealId!));
    expect(events.map((e) => [e.kind, e.actorUser])).toEqual([
      ["angelegt", me!.id],
      ["notiz", me!.id],
    ]);
    const raw = await env.pg.query<{ c: string }>("SELECT body_enc::text AS c FROM deal_notes");
    expect(raw.rows[0]!.c).not.toContain(Buffer.from("Rückruf").toString("hex"));

    const board = await admin.call("board.get");
    expect(board.data.deals.find((d: any) => d.id === c.dealId)).toMatchObject({ name: "Clara", stageId: st[2]!.id });
    const card = await admin.call("deal.get", { id: c.dealId });
    expect(card.data).toMatchObject({ phone: "079 111 22 33", email: "clara@example.org" });
    expect(card.data.notes[0].body).toBe("Rückruf am Montag");

    // Ohne Spalte: erste Spalte
    const d = await create({ name: "Dora", createDeal: true });
    const [dDeal] = await env.db.select().from(schema.deals).where(eq(schema.deals.id, d.dealId!));
    expect(dDeal!.stageId).toBe(st[0]!.id);
  });

  it("weist eine unbekannte Spalte und eine Notiz ohne Karte ab", async () => {
    expect(await admin.call("customers.create", { name: "X", createDeal: true, stageId: 999 })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("customers.create", { name: "X", note: "Hallo" })).toMatchObject({ ok: false, code: "note_needs_deal" });
    expect(await env.db.select().from(schema.contacts)).toHaveLength(0);
  });
});

describe("customers.get", () => {
  it("liefert die ganze Person und protokolliert das Öffnen", async () => {
    const st = await stages();
    const c = await create({ name: "Anna Muster", email: "anna@example.org", phone: "079 123 45 67", createDeal: true, note: "Erste Notiz" });
    await env.db.update(schema.deals).set({ createdAt: new Date("2026-02-01T10:00:00Z"), program: "Premium", budgetRaw: "1500_3500", budgetNorm: "1’500–3’500", paymentState: "1. Rate bezahlt", flags: ["Rückfrage"] }).where(eq(schema.deals.id, c.dealId!));
    // Zweite, neuere Karte derselben Person (wie aus dem Abgleich)
    const newer = crypto.randomUUID();
    await env.db.insert(schema.deals).values({ id: newer, contactId: c.id, stageId: st[4]!.id, position: "a0", source: "formular" });
    await env.db.insert(schema.contactEmails).values({ contactId: c.id, emailNorm: "a.muster@firma.test" });
    await env.db.insert(schema.bookings).values([
      { calendlyUri: "https://calendly.test/1", kind: "kennenlernen", startAt: new Date("2026-02-03T09:00:00Z"), status: "gebucht", dealId: c.dealId },
      // Ohne Karte, aber an eine weitere Adresse der Person
      { calendlyUri: "https://calendly.test/2", kind: "coaching", startAt: new Date("2026-03-03T09:00:00Z"), status: "abgesagt", inviteeEmailNorm: "a.muster@firma.test" },
      // Fremde Buchung
      { calendlyUri: "https://calendly.test/3", kind: "coaching", startAt: new Date("2026-03-04T09:00:00Z"), status: "gebucht", inviteeEmailNorm: "fremd@example.org" },
    ]);
    // Gleiche Adresse, aber auf der Karte einer anderen Person: gehört nicht dazu
    const other = await create({ name: "Andere Person", createDeal: true });
    await env.db.insert(schema.bookings).values({ calendlyUri: "https://calendly.test/4", kind: "andere", startAt: new Date("2026-03-05T09:00:00Z"), status: "gebucht", inviteeEmailNorm: "anna@example.org", dealId: other.dealId });
    await env.db.insert(schema.invoices).values({ bexioId: 7, documentNr: "RE-7", numberKey: "7", status: "bezahlt", currency: "CHF", total: "1200.00", paid: "1200.00", issuedAt: "2026-02-10", dealId: newer });
    await env.db.insert(schema.emails).values({ messageId: "<m1@x>", folder: "INBOX", direction: "ein", receivedAt: new Date("2026-02-02T08:00:00Z"), kind: "anfrage", status: "verarbeitet", dealId: c.dealId, dataEnc: new Uint8Array([1, 2, 3]) });

    const res = await admin.call("customers.get", { id: c.id });
    expect(res.ok).toBe(true);
    const d = res.data;
    expect(d).toMatchObject({
      id: c.id,
      name: "Anna Muster",
      email: "anna@example.org",
      phone: "079 123 45 67",
      emails: [
        { email: "anna@example.org", main: true },
        { email: "a.muster@firma.test", main: false },
      ],
      paid: [{ currency: "CHF", amount: 1200 }],
    });
    expect(d.deals.map((x: any) => x.id)).toEqual([newer, c.dealId]);
    expect(d.deals[1]).toMatchObject({ stage: { id: st[0]!.id, name: st[0]!.name, kind: "open" }, program: "Premium", budget: "1’500–3’500", paymentState: "1. Rate bezahlt", flags: ["Rückfrage"], closedAt: null });
    expect(d.bookings.map((b: any) => [b.kind, b.status])).toEqual([
      ["coaching", "abgesagt"],
      ["kennenlernen", "gebucht"],
    ]);
    expect(d.invoices).toEqual([{ id: expect.any(String), number: "RE-7", issuedAt: "2026-02-10", total: 1200, paid: 1200, status: "bezahlt", currency: "CHF", program: null, dealId: newer }]);
    expect(d.mails).toEqual([{ id: expect.any(String), at: "2026-02-02T08:00:00.000Z", direction: "ein", kind: "anfrage", dealId: c.dealId }]);
    expect(d.notes).toMatchObject([{ dealId: c.dealId, author: "Alex", body: "Erste Notiz" }]);
    // Nie verschlüsselte Rohdaten
    expect(JSON.stringify(d)).not.toMatch(/phoneEnc|bodyEnc|dataEnc|concern/);

    const access = await env.db.select().from(schema.accessLog).where(eq(schema.accessLog.kind, "geoeffnet"));
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ dealId: newer, deviceId: admin.id });
  });

  it("protokolliert auch Personen ohne Karte und meldet unbekannte", async () => {
    const c = await create({ name: "Ohne Karte" });
    const res = await admin.call("customers.get", { id: c.id });
    expect(res.data).toMatchObject({ deals: [], bookings: [], invoices: [], mails: [], notes: [], emails: [] });
    const access = await env.db.select().from(schema.accessLog);
    expect(access).toMatchObject([{ kind: "geoeffnet", dealId: null }]);
    expect(await admin.call("customers.get", { id: crypto.randomUUID() })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("zählt für die Warnung bei auffällig vielen geöffneten Datensätzen", async () => {
    const c = await create({ name: "Viel Geöffnet", createDeal: true });
    for (let i = 0; i < 50; i++) expect((await admin.call("customers.get", { id: c.id })).ok).toBe(true);
    expect(await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "access.bulk"))).toHaveLength(0);
    // Die 51. Öffnung (hier über eine Karte) löst die Warnung aus, genau einmal
    await admin.call("deal.get", { id: c.dealId });
    await admin.call("customers.get", { id: c.id });
    expect(await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "access.bulk"))).toHaveLength(1);
  }, 30_000);
});

describe("customers.update", () => {
  it("ändert Kontaktfelder, erhöht die Version der Karten und schreibt den Verlauf", async () => {
    const c = await create({ name: "Anna", email: "anna@example.org", createDeal: true });
    const res = await admin.call("customers.update", { id: c.id, name: "Anna Muster", phone: "079 999 88 77" });
    expect(res).toMatchObject({ ok: true, data: { changed: true, felder: ["name", "phone"] } });
    const got = await admin.call("customers.get", { id: c.id });
    expect(got.data).toMatchObject({ name: "Anna Muster", phone: "079 999 88 77", email: "anna@example.org" });
    const [deal] = await env.db.select().from(schema.deals).where(eq(schema.deals.id, c.dealId!));
    expect(deal!.version).toBe(2);
    const ev = await env.db.select().from(schema.events).where(and(eq(schema.events.dealId, c.dealId!), eq(schema.events.kind, "feld_geaendert")));
    expect(ev).toHaveLength(1);
    expect(ev[0]!.details).toMatchObject({ felder: ["name", "phone"], kontakt: true });
    // Kartenpanel mit veralteter Version: Konflikt
    expect((await admin.call("deal.update", { id: c.dealId, version: 1, changes: { program: "X" } })).data).toMatchObject({ conflict: true });

    // Telefon löschen, Adresse ändern
    expect((await admin.call("customers.update", { id: c.id, phone: null, email: "neu@example.org" })).ok).toBe(true);
    const [row] = await env.db.select().from(schema.contacts).where(eq(schema.contacts.id, c.id));
    expect(row).toMatchObject({ phoneEnc: null, email: "neu@example.org", emailNorm: "neu@example.org" });
    // Nichts geändert
    expect((await admin.call("customers.update", { id: c.id, name: "Anna Muster" })).data).toMatchObject({ changed: false });
  });

  it("schreibt den Verlauf auch für Personen ohne Karte", async () => {
    const c = await create({ name: "Ohne" });
    expect((await admin.call("customers.update", { id: c.id, name: "Ohne Karte" })).ok).toBe(true);
    const ev = await env.db.select().from(schema.events).where(eq(schema.events.kind, "feld_geaendert"));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ dealId: null, details: { felder: ["name"], contactId: c.id } });
  });

  it("lässt keine Adresse zu, die schon einer anderen Person gehört", async () => {
    const a = await create({ name: "Anna", email: "anna@example.org" });
    const b = await create({ name: "Bea", email: "bea@example.org" });
    await env.db.insert(schema.contactEmails).values({ contactId: a.id, emailNorm: "anna.alt@example.org" });
    expect(await admin.call("customers.update", { id: b.id, email: "ANNA@example.org" })).toMatchObject({ ok: false, code: "email_taken", contactId: a.id });
    expect(await admin.call("customers.update", { id: b.id, email: "anna.alt@example.org" })).toMatchObject({ ok: false, code: "email_taken", contactId: a.id });
    const [row] = await env.db.select().from(schema.contacts).where(eq(schema.contacts.id, b.id));
    expect(row!.email).toBe("bea@example.org");
    // Eigene weitere Adresse als Hauptadresse ist erlaubt
    expect((await admin.call("customers.update", { id: a.id, email: "anna.alt@example.org" })).ok).toBe(true);
    expect(await admin.call("customers.update", { id: crypto.randomUUID(), name: "X" })).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("Eingabeprüfung", () => {
  it("weist ungültige Eingaben ab", async () => {
    const bad = async (op: string, body: unknown) => expect(await admin.call(op, body)).toMatchObject({ ok: false, code: "invalid_input" });
    await bad("customers.list", { limit: 0 });
    await bad("customers.list", { limit: 201 });
    await bad("customers.list", { letter: "AA" });
    await bad("customers.list", { letter: "ä" });
    await bad("customers.list", { filter: "geloescht" });
    await bad("customers.list", { q: "x".repeat(101) });
    await bad("customers.list", { before: "kein-cursor" });
    await bad("customers.list", { unbekannt: 1 });
    await bad("customers.get", { id: "1" });
    await bad("customers.get", {});
    await bad("customers.create", { name: "" });
    await bad("customers.create", { name: "   " });
    await bad("customers.create", { name: "x".repeat(121) });
    await bad("customers.create", { name: "X", email: "keine-adresse" });
    await bad("customers.create", { name: "X", phone: "1".repeat(41) });
    await bad("customers.create", { name: "X", createDeal: "ja" });
    await bad("customers.create", { name: "X", stageId: -1 });
    await bad("customers.create", { name: "X", unbekannt: 1 });
    await bad("customers.update", { id: crypto.randomUUID() });
    await bad("customers.update", { id: crypto.randomUUID(), name: "" });
    await bad("customers.update", { id: crypto.randomUUID(), email: "x" });
    await bad("customers.update", { id: crypto.randomUUID(), name: "X", flags: [] });
    expect(await env.db.select().from(schema.contacts)).toHaveLength(0);
  });
});
