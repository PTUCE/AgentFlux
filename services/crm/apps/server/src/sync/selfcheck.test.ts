/**
 * Tägliche Selbstkontrolle: Karten vor „Gewonnen“, deren Daten für eine Kundin sprechen, landen im Eingangskorb –
 * einmal je Fakten-Stand, nachgeführt bei neuen Fakten, von selbst erledigt, sobald der Widerspruch weg ist.
 * Alles mit erfundenen Daten, ohne Netz.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import type { Db } from "../db.ts";
import { createDeal, dealById, decJson, encJson, moveDeal, STAGE } from "./rules.ts";
import { customerSubject, dailySelfCheck, runSelfCheck, SELFCHECK, zurich } from "./selfcheck.ts";

type S = Parameters<typeof runSelfCheck>[0];
let s: S;
let db: Db;

beforeEach(async () => {
  const pg = new PGlite();
  await runMigrations({
    exec: (sql) => pg.exec(sql),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  db = drizzle(pg, { schema }) as unknown as Db;
  const fieldKey = await crypto.subtle.importKey("raw", randomBytes(32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  s = { db, fieldKey, broadcaster: { publish: async () => {} } as unknown as S["broadcaster"] };
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

let seq = 0;
const card = async (name: string, stagePos: number) => (await createDeal(s, { name, email: `${name.split(" ")[0]!.toLowerCase()}${++seq}@example.org`, stagePos, source: "formular" }, "postfach")).id;
async function mail(dealId: string, subject: string, direction: "ein" | "aus" = "ein", day = "2026-03-14") {
  const id = crypto.randomUUID();
  await db.insert(schema.emails).values({ id, messageId: `<m${++seq}@x>`, folder: "INBOX", direction, receivedAt: new Date(`${day}T09:00:00Z`), kind: "eingang", status: "verarbeitet", dealId, dataEnc: await encJson(s, { subject }, `email:${id}`) });
}
async function coaching(dealId: string, day: string, status: "gebucht" | "abgesagt" = "gebucht") {
  await db.insert(schema.bookings).values({ calendlyUri: `https://calendly.test/${++seq}`, kind: "coaching", startAt: new Date(`${day}T10:00:00Z`), status, dealId });
}
async function invoice(dealId: string, nr: string, status: string) {
  await db.insert(schema.invoices).values({ bexioId: ++seq, documentNr: nr, numberKey: nr.toLowerCase(), status, total: "900", issuedAt: "2026-11-02", dealId });
}
const items = () => db.select().from(schema.inboxItems).where(eq(schema.inboxItems.source, SELFCHECK));
const data = async (id: string, enc: Uint8Array | null) => (await decJson<{ name: string; stage: string; facts: string[]; wonElsewhere: string[] }>(s, enc, `inbox:${id}`))!;

describe("Selbstkontrolle: Betreff einer Person", () => {
  it("erkennt Wörter, die bisher nur bei Kundinnen vorkamen, aber nichts rund ums Kennenlerngespräch", () => {
    for (const subj of ["Terminabsage Coaching", "Re: Fragebogen", "Zoomlink für unsere Sitzung", "Rückerstattung", "Ihr Buchungslink", "Einzahlungsschein", "Vertrag unterschrieben", "Ihre Termine im Dezember", "Sitzungen 1. und 24. Juni"]) {
      expect(customerSubject(subj), subj).not.toBeNull();
    }
    for (const subj of ["Zoomlink für Kennenlerngespräch", "Kennenlerngespräch & Coaching-Programme", "Coaching", "Ihr Termin", "AgentFlux: Coaching-Programme", "Terminvorschläge für unser Kennenlerngespräch", "", null]) {
      expect(customerSubject(subj), String(subj)).toBeNull();
    }
  });
});

describe("Selbstkontrolle: Funde im Eingangskorb", () => {
  it("meldet Karten vor „Gewonnen“ mit Kunden-Mails, Coaching-Terminen oder Rechnung, mit Fakten und Datum", async () => {
    const carin = await card("Carin Beispiel", STAGE.anfrage);
    await mail(carin, "Kennenlerngespräch & Coaching-Programme", "aus", "2026-01-10");
    await mail(carin, "Terminabsage Coaching", "ein", "2026-03-14");
    const carola = await card("Carola Muster", STAGE.verloren);
    await coaching(carola, "2026-06-01");
    await coaching(carola, "2026-06-24", "abgesagt");
    const angebot = await card("Anna Angebot", STAGE.angebot);
    await invoice(angebot, "RE-00500", "offen");
    // Kein Fund: Kundin in „Gewonnen“, Zoomlink fürs Kennenlerngespräch, nur abgesagtes Coaching, stornierte Rechnung
    const won = await card("Gerda Gewonnen", STAGE.gewonnen);
    await mail(won, "Fragebogen");
    await mail(await card("Ida Interessentin", STAGE.gebucht), "Zoomlink für Kennenlerngespräch", "aus");
    await coaching(await card("Berta Abgesagt", STAGE.nachfassen), "2026-05-01", "abgesagt");
    await invoice(await card("Rita Storniert", STAGE.verloren), "RE-00501", "storniert");

    const r = await runSelfCheck(s);
    expect(r).toMatchObject({ found: 3, added: 3, updated: 0, closed: 0 });
    const rows = await items();
    expect(rows.map((i) => i.dealId).sort()).toEqual([carin, carola, angebot].sort());
    expect(rows.every((i) => i.reason === "kundin_vor_gewonnen" && i.status === "offen")).toBe(true);
    const c = rows.find((i) => i.dealId === carin)!;
    expect(await data(c.id, c.dataEnc)).toEqual({ name: "Carin Beispiel", stage: "Neue Anfrage", facts: ["14.03.2026 · Mail eingegangen: „Terminabsage Coaching“"], wonElsewhere: [] });
    const k = rows.find((i) => i.dealId === carola)!;
    expect((await data(k.id, k.dataEnc)).facts).toEqual(["01.06.2026 · Coaching-Termin in Calendly"]);
    const a = rows.find((i) => i.dealId === angebot)!;
    expect((await data(a.id, a.dataEnc)).facts).toEqual(["02.11.2026 · Bexio-Rechnung RE-00500 (offen)"]);

    // Zweiter Lauf mit denselben Fakten: nichts Neues
    expect(await runSelfCheck(s)).toMatchObject({ found: 3, added: 0, updated: 0, closed: 0 });
    expect(await items()).toHaveLength(3);
  });

  it("ein abgehakter Fall kommt erst mit neuen Fakten wieder; ein offener wird nachgeführt und schliesst sich von selbst", async () => {
    const id = await card("Carin Beispiel", STAGE.nachfassen);
    await mail(id, "Zoomlink", "aus", "2026-02-01");
    await runSelfCheck(s);
    const [first] = await items();
    await db.update(schema.inboxItems).set({ status: "erledigt", resolvedAt: new Date() }).where(eq(schema.inboxItems.id, first!.id));
    expect(await runSelfCheck(s)).toMatchObject({ added: 0, updated: 0, closed: 0 });

    // Neue Kunden-Mail: Der Fall kommt wieder, mit allen Fakten
    await mail(id, "Rückerstattung", "ein", "2026-04-02");
    expect(await runSelfCheck(s)).toMatchObject({ added: 1, updated: 0 });
    const open = (await items()).filter((i) => i.status === "offen");
    expect(open).toHaveLength(1);
    expect((await data(open[0]!.id, open[0]!.dataEnc)).facts).toEqual(["01.02.2026 · Mail verschickt: „Zoomlink“", "02.04.2026 · Mail eingegangen: „Rückerstattung“"]);

    // Noch eine Mail, solange der Eintrag offen ist: derselbe Eintrag wird nachgeführt, kein zweiter
    await mail(id, "Fragebogen", "ein", "2026-04-10");
    expect(await runSelfCheck(s)).toMatchObject({ added: 0, updated: 1 });
    const again = (await items()).filter((i) => i.status === "offen");
    expect(again.map((i) => i.id)).toEqual([open[0]!.id]);
    expect((await data(again[0]!.id, again[0]!.dataEnc)).facts).toHaveLength(3);

    // Karte von Hand nach „Bezahlt“: Widerspruch weg, Eintrag von selbst erledigt (ohne Person)
    await moveDeal(s, (await dealById(s, id))!, STAGE.bezahlt, "abgleich", { signal: "test" });
    expect(await runSelfCheck(s)).toMatchObject({ found: 0, closed: 1 });
    const [closed] = await db.select().from(schema.inboxItems).where(eq(schema.inboxItems.id, open[0]!.id));
    expect(closed).toMatchObject({ status: "erledigt", resolvedBy: null });
  });

  it("nennt weitere Karten derselben Person in Gewonnen/Bezahlt und kürzt lange Mail-Listen", async () => {
    const old = await createDeal(s, { name: "Lea Muster", email: "lea@example.org", stagePos: STAGE.bezahlt, source: "formular" }, "postfach");
    const neu = await createDeal(s, { name: "Lea Muster", email: "lea@example.org", stagePos: STAGE.anfrage, source: "formular", contactId: old.contactId }, "postfach");
    for (let i = 1; i <= 7; i++) await mail(neu.id, `Sitzung ${i}`, "aus", `2026-05-0${i}`);
    const r = await runSelfCheck(s, { probe: true });
    expect(r.found).toBe(1);
    expect(r.findings[0]).toMatchObject({ name: "Lea Muster", stage: "Neue Anfrage", wonElsewhere: ["Bezahlt"] });
    expect(r.findings[0]!.facts).toHaveLength(6);
    expect(r.findings[0]!.facts.at(-1)).toBe("… und 2 weitere solche Mails");
    // Probelauf schreibt nichts
    expect(await items()).toHaveLength(0);
  });
});

describe("Selbstkontrolle: Zeitplan", () => {
  it("läuft einmal am Tag ab 6 Uhr Zürcher Zeit, nicht vorher und nicht zweimal", async () => {
    await mail(await card("Carin Beispiel", STAGE.anfrage), "Terminabsage Coaching");
    expect(zurich(new Date("2026-11-27T04:30:00Z"))).toEqual({ date: "2026-11-27", hour: 5 });
    expect(await dailySelfCheck(s, "test", new Date("2026-11-27T04:30:00Z"))).toBeNull();
    expect(await items()).toHaveLength(0);
    expect(await dailySelfCheck(s, "test", new Date("2026-11-27T06:00:00Z"))).toMatchObject({ added: 1 });
    expect(await dailySelfCheck(s, "test", new Date("2026-11-27T15:00:00Z"))).toBeNull();
    // Nächster Tag: wieder ein Lauf (nichts Neues, Eintrag bleibt einer)
    expect(await dailySelfCheck(s, "test", new Date("2026-11-28T05:10:00Z"))).toMatchObject({ found: 1, added: 0 });
    const [state] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, SELFCHECK));
    expect(state).toMatchObject({ cursor: { lastDay: "2026-11-28" }, lastError: null });
    // Sperre frei nach dem Lauf
    const [lease] = await db.select().from(schema.sourceState).where(and(eq(schema.sourceState.source, `lease:${SELFCHECK}`)));
    expect(lease?.leaseOwner ?? null).toBeNull();
  });
});
