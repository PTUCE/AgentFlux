/**
 * Eingangskorb: Vorschläge über den Namen (nur zum Anklicken) und Einträge mit nicht bestätigtem Absender.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";
import { encJson, stageIdsByPos, STAGE, toInbox } from "../sync/rules.ts";
import { nameMatch, suggestFor, type SuggestionContext } from "../sync/suggest.ts";
import { runSelfCheck } from "../sync/selfcheck.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

async function deal(name: string, email: string, stagePos: number) {
  const [stageId] = await stageIdsByPos(env.services, [stagePos]);
  const r = await admin.call("deal.create", { name, email, stageId });
  expect(r.ok).toBe(true);
  return r.data.id as string;
}

describe("Namensvergleich für Vorschläge", () => {
  it("vergleicht ohne Akzente, in beliebiger Reihenfolge und über Initiale und Nachname", () => {
    expect(nameMatch("Zoë Müller", "zoe muller")).toBe("voll");
    expect(nameMatch("Müller Zoë", "Zoë Müller")).toBe("voll");
    expect(nameMatch("Anna Maria Beispiel", "Anna Beispiel")).toBe("voll");
    expect(nameMatch("A. Beispiel", "Anna Beispiel")).toBe("initiale");
    expect(nameMatch("Beispiel A.", "Anna Beispiel")).toBe("initiale");
    expect(nameMatch("Anna", "Anna Beispiel")).toBeNull();
    expect(nameMatch("Anna Beispiel", "Berta Beispiel")).toBeNull();
    expect(nameMatch("Anna Weiss", "Anna Weiß")).toBe("voll");
  });

  it("schlägt für Rechnungen nur Karten in Angebot/Gewonnen oder mit Zusage nahe dem Rechnungsdatum vor, höchstens drei", () => {
    const d = (id: string, name: string, stagePos: number, createdAt = 0) => ({ id, name, stagePos, stage: `Spalte ${stagePos}`, closed: false, createdAt });
    const ctx: SuggestionContext = {
      deals: [d("a", "Anna Beispiel", STAGE.angebot), d("b", "Anna Beispiel", STAGE.anfrage), d("c", "A. Beispiel", STAGE.gewonnen), d("d", "Zora Beispiel", STAGE.angebot), d("e", "Anna Beispiel", STAGE.gebucht, 5), d("f", "Anna Beispiel", STAGE.gewonnen, 1)],
      zusagen: new Map([["e", [Date.parse("2026-11-14T10:00:00Z")]], ["b", [Date.parse("2026-09-01T10:00:00Z")]]]),
    };
    const out = suggestFor({ source: "bexio", reason: "rechnung_ohne_karte", data: { contactName: "Anna Beispiel", issuedAt: "2026-11-19" } }, ctx);
    expect(out.map((x) => x.dealId)).toEqual(["e", "f", "a"]);
    expect(out[0]).toMatchObject({ name: "Anna Beispiel", stage: "Spalte 2", reason: "Name wie Bexio-Kontakt, Zusage 5 Tage vor der Rechnung" });
    expect(suggestFor({ source: "bexio", reason: "rechnung_ohne_karte", data: { contactName: "Unbekannt" } }, ctx)).toEqual([]);
  });
});

describe("Eingangskorb", () => {
  it("liefert Vorschläge über den Namen und ordnet erst mit einem Klick zu", async () => {
    const lea = await deal("Lea Muster", "lea@example.org", STAGE.angebot);
    await deal("Lea Muster", "lea.alt@example.org", STAGE.verloren);
    await deal("Anna Beispiel", "anna@example.org", STAGE.gewonnen);
    await toInbox(env.services, "email", "<z1@x>", "zusage_unbekannte_adresse", { subject: "Zusage", to: ["lea.neu@example.org"], toNames: ["Lea Muster"], date: "2026-11-20T10:00:00.000Z" });
    await toInbox(env.services, "bexio", "77", "rechnung_ohne_karte", { documentNr: "RE-00077", contactName: "Anna Beispiel", total: 900, currency: "CHF", issuedAt: "2026-11-19" });
    await toInbox(env.services, "email", "<u1@x>", "unbekannter_absender", { subject: "Frage", from: "x@example.org", fromName: "Niemand Bekannt", date: "2026-11-20T10:00:00.000Z" });
    const list = await admin.call("inbox.list");
    expect(list.ok).toBe(true);
    const by = (reason: string) => list.data.find((i: { reason: string }) => i.reason === reason);
    expect(by("zusage_unbekannte_adresse").suggestions).toEqual([{ dealId: lea, name: "Lea Muster", stage: "Angebot verschickt", reason: "Name wie Empfängerin" }]);
    expect(by("rechnung_ohne_karte").suggestions).toMatchObject([{ name: "Anna Beispiel", stage: "Gewonnen / Auftrag bestätigt" }]);
    expect(by("unbekannter_absender").suggestions).toEqual([]);
    // Nichts wurde automatisch zugeordnet
    expect((await env.db.select().from(schema.contactEmails)).length).toBe(0);
    // Klick auf den Vorschlag: zuordnen, Adresse merken, vorwärts nach „Gewonnen“
    expect(await admin.call("inbox.resolve", { id: by("zusage_unbekannte_adresse").id, action: "zuordnen", dealId: lea })).toMatchObject({ ok: true, data: { dealId: lea } });
    expect((await env.db.select().from(schema.contactEmails)).map((c) => c.emailNorm)).toEqual(["lea.neu@example.org"]);
    const [moved] = await env.db.select({ pos: schema.stages.position }).from(schema.deals).innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId)).where(eq(schema.deals.id, lea));
    expect(moved!.pos).toBe(STAGE.gewonnen);
  });

  it("übernimmt bei nicht bestätigtem Absender nur eine Anfrage, mit der Adresse der Anfragenden", async () => {
    await toInbox(env.services, "email", "<z@x>", "absender_ungeprueft", { subject: "Re: Gespräch", from: "info@team.example.test", date: "2026-11-20T10:00:00.000Z", kind: "zusage", to: ["anna@example.org"] });
    await toInbox(env.services, "email", "<f@x>", "absender_ungeprueft", {
      subject: "New message from AgentFlux",
      from: "info@forms.example.test",
      date: "2026-11-20T10:00:00.000Z",
      kind: "anfrage",
      name: "Lea Muster",
      email: "lea@example.org",
      phone: "079 111 22 33",
      concern: "Ich suche Klarheit.",
      budgetRaw: "1500_3500",
    });
    const list = (await admin.call("inbox.list")).data as { id: string; data: { kind: string } }[];
    const zusage = list.find((i) => i.data.kind === "zusage")!;
    const anfrage = list.find((i) => i.data.kind === "anfrage")!;
    const d = await deal("Anna Beispiel", "anna@example.org", STAGE.angebot);
    expect(await admin.call("inbox.resolve", { id: zusage.id, action: "anlegen" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("inbox.resolve", { id: zusage.id, action: "zuordnen", dealId: d })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("inbox.resolve", { id: zusage.id, action: "ignorieren" })).toMatchObject({ ok: true });
    const created = await admin.call("inbox.resolve", { id: anfrage.id, action: "anlegen" });
    expect(created.ok).toBe(true);
    const [row] = await env.db
      .select({ email: schema.contacts.emailNorm, name: schema.contacts.name, budget: schema.deals.budgetNorm, source: schema.deals.source, pos: schema.stages.position })
      .from(schema.deals)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
      .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
      .where(eq(schema.deals.id, created.data.dealId));
    expect(row).toEqual({ email: "lea@example.org", name: "Lea Muster", budget: "1'500–3'500", source: "formular", pos: STAGE.anfrage });
    // Die eigene Absenderadresse wird nie einer Person zugeordnet
    expect((await env.db.select().from(schema.contacts)).map((c) => c.emailNorm).sort()).toEqual(["anna@example.org", "lea@example.org"]);
  });

  it("ordnet eine eigene Adresse nie einer Person zu, auch nicht bei nicht lesbaren Mails", async () => {
    await toInbox(env.services, "email", "<n@x>", "nicht_lesbar", { subject: "?", from: "info@team.example.test", date: "2026-11-20T10:00:00.000Z" });
    const [item] = (await admin.call("inbox.list")).data as { id: string }[];
    expect((await admin.call("inbox.resolve", { id: item!.id, action: "anlegen" })).ok).toBe(true);
    expect((await env.db.select().from(schema.contacts)).map((c) => c.emailNorm)).toEqual([null]);
  });
  it("zeigt Funde der Selbstkontrolle mit Karte und Fakten; sie lassen sich nur abhaken, nichts wird verschoben", async () => {
    const d = await deal("Carin Beispiel", "carin@example.org", STAGE.anfrage);
    const mailId = crypto.randomUUID();
    await env.db.insert(schema.emails).values({ id: mailId, messageId: "<c1@x>", folder: "INBOX", direction: "ein", receivedAt: new Date("2026-03-14T09:00:00Z"), kind: "eingang", status: "verarbeitet", dealId: d, dataEnc: await encJson(env.services, { subject: "Terminabsage Coaching" }, `email:${mailId}`) });
    await toInbox(env.services, "email", "<u2@x>", "unbekannter_absender", { subject: "Frage", from: "x@example.org", date: "2026-11-20T10:00:00.000Z" });
    await runSelfCheck(env.services);
    const list = (await admin.call("inbox.list")).data as { id: string; source: string; reason: string; dealId: string | null; data: { name: string; stage: string; facts: string[] }; suggestions: unknown[] }[];
    const check = list.find((i) => i.source === "pruefung")!;
    expect(check).toMatchObject({ reason: "kundin_vor_gewonnen", dealId: d, data: { name: "Carin Beispiel", stage: "Neue Anfrage", facts: ["14.03.2026 · Mail eingegangen: „Terminabsage Coaching“"] }, suggestions: [] });
    const mail = list.find((i) => i.source === "email")!;
    // Nur „erledigt“ passt zur Selbstkontrolle, und „erledigt“ nur zu ihr
    for (const action of ["anlegen", "zuordnen", "ignorieren"]) {
      expect(await admin.call("inbox.resolve", { id: check.id, action, ...(action === "zuordnen" ? { dealId: d } : {}) })).toMatchObject({ ok: false, code: "invalid_input" });
    }
    expect(await admin.call("inbox.resolve", { id: mail.id, action: "erledigt" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("inbox.resolve", { id: check.id, action: "erledigt" })).toMatchObject({ ok: true, data: { dealId: d } });
    expect(((await admin.call("inbox.list")).data as { source: string }[]).map((i) => i.source)).toEqual(["email"]);
    const [row] = await env.db.select({ pos: schema.stages.position }).from(schema.deals).innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId)).where(eq(schema.deals.id, d));
    expect(row!.pos).toBe(STAGE.anfrage);
    const [item] = await env.db.select().from(schema.inboxItems).where(eq(schema.inboxItems.id, check.id));
    expect(item).toMatchObject({ status: "erledigt" });
    expect(item!.resolvedBy).not.toBeNull();
  });
});
