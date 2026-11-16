import { beforeEach, describe, expect, it } from "vitest";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";
import { manualData } from "../sync/rebuild.ts";

let env: Env;
let admin: TestDevice;

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
});

describe("Neue Anfrage von Hand", () => {
  it("verwendet eine bestehende Person mit derselben Adresse, statt ein Doppel anzulegen", async () => {
    const first = await admin.call("deal.create", { name: "Anna Beispiel", email: "anna@example.org" });
    expect(first).toMatchObject({ ok: true, data: { reusedContact: false } });
    const second = await admin.call("deal.create", { name: "Anna B.", email: "Anna@Example.org" });
    expect(second).toMatchObject({ ok: true, data: { reusedContact: true } });
    expect(await env.db.select().from(schema.contacts)).toHaveLength(1);
    expect(await env.db.select().from(schema.deals)).toHaveLength(2);
  });
});

describe("Kurznotiz auf der Karte", () => {
  const ok = <T,>(r: unknown) => (r as { ok: true; data: T }).data;
  type Card = { id: string; version: number; lastActivityAt: string; cardNote: string | null; cardNoteBy: string | null; cardNoteAt: string | null };
  const card = async (id: string) => ok<{ deals: Card[] }>(await admin.call("board.get", {})).deals.find((d) => d.id === id)!;

  it("wird verschlüsselt gespeichert, im Board und in der Karte gezeigt und lässt sich leeren", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Nora Notiz", email: "nora@example.org" }));
    const before = await card(id);
    expect(before).toMatchObject({ cardNote: null, cardNoteBy: null, cardNoteAt: null });

    const saved = ok<{ changed: boolean; note: string; by: string; at: string }>(await admin.call("deal.setCardNote", { id, note: "  ruft am Montag zurück  ", previous: null }));
    expect(saved).toMatchObject({ changed: true, note: "ruft am Montag zurück" });
    const [{ userId } = { userId: "" }] = await env.db.select({ userId: schema.users.id }).from(schema.users);
    expect(saved.by).toBe(userId);

    const after = await card(id);
    expect(after).toMatchObject({ cardNote: "ruft am Montag zurück", cardNoteBy: userId, cardNoteAt: saved.at });
    // Keine Aktivität und keine neue Version: Fristen laufen weiter, gleichzeitiges Verschieben gerät nicht in Konflikt
    expect(after.version).toBe(before.version);
    expect(after.lastActivityAt).toBe(before.lastActivityAt);
    expect(ok<{ cardNote: string }>(await admin.call("deal.get", { id })).cardNote).toBe("ruft am Montag zurück");

    // In der Datenbank nur verschlüsselt
    const [row] = await env.db.select({ enc: schema.deals.cardNoteEnc }).from(schema.deals);
    expect(Buffer.from(row!.enc!).toString("utf8")).not.toContain("Montag");

    // Gleicher Text: nichts geändert, kein weiterer Eintrag im Verlauf
    expect(ok(await admin.call("deal.setCardNote", { id, note: "ruft am Montag zurück", previous: "ruft am Montag zurück" }))).toMatchObject({ changed: false });

    // Leeren
    expect(ok(await admin.call("deal.setCardNote", { id, note: "", previous: "ruft am Montag zurück" }))).toMatchObject({ changed: true, note: null, by: null, at: null });
    expect(await card(id)).toMatchObject({ cardNote: null, cardNoteBy: null, cardNoteAt: null });

    const edits = (await env.db.select().from(schema.events)).filter((e) => e.kind === "feld_geaendert");
    expect(edits.map((e) => e.details)).toEqual([{ felder: ["cardNote"] }, { felder: ["cardNote"] }]);
    const timeline = ok<{ timeline: { title: string }[] }>(await admin.call("deal.get", { id })).timeline;
    expect(timeline.some((t) => t.title === "Geändert: Kurznotiz")).toBe(true);
  });

  it("überschreibt keine Änderung, die inzwischen jemand anderes gemacht hat", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Klara Konflikt" }));
    await admin.call("deal.setCardNote", { id, note: "Stand von Alex", previous: null });
    // Bearbeitung ging noch vom leeren Feld aus
    expect(ok(await admin.call("deal.setCardNote", { id, note: "Stand von Admin", previous: null }))).toMatchObject({ conflict: true, note: "Stand von Alex" });
    expect((await card(id)).cardNote).toBe("Stand von Alex");
    // Ein Neuaufbau des Boards würde die Notiz löschen: er bricht deshalb ab
    expect(await manualData(env.db)).toContain("1 Kurznotizen auf Karten");
  });

  it("lehnt zu lange Notizen und unbekannte Karten ab", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Lena Beispiel" }));
    expect(await admin.call("deal.setCardNote", { id, note: "x".repeat(501), previous: null })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("deal.setCardNote", { id: crypto.randomUUID(), note: "hallo", previous: null })).toMatchObject({ ok: false, code: "not_found" });
    expect((await card(id)).cardNote).toBeNull();
  });
});

describe("Achtung auf der Karte", () => {
  const ok = <T,>(r: unknown) => (r as { ok: true; data: T }).data;
  type Card = { id: string; version: number; lastActivityAt: string; attention: boolean; attentionNote: string | null; attentionBy: string | null; attentionAt: string | null };
  const card = async (id: string) => ok<{ deals: Card[] }>(await admin.call("board.get", {})).deals.find((d) => d.id === id)!;
  const off = { active: false, note: null };

  it("wird gesetzt, verschlüsselt gespeichert, geändert und als erledigt entfernt", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Alma Achtung", email: "alma@example.org" }));
    const before = await card(id);
    expect(before).toMatchObject({ attention: false, attentionNote: null, attentionBy: null, attentionAt: null });

    const set = ok<Card & { changed: boolean }>(await admin.call("deal.setAttention", { id, active: true, note: "  Rechnung fehlt, ist aber bezahlt  ", previous: off }));
    expect(set).toMatchObject({ changed: true, attention: true, attentionNote: "Rechnung fehlt, ist aber bezahlt" });
    const [{ userId } = { userId: "" }] = await env.db.select({ userId: schema.users.id }).from(schema.users);
    const after = await card(id);
    expect(after).toMatchObject({ attention: true, attentionNote: "Rechnung fehlt, ist aber bezahlt", attentionBy: userId, attentionAt: set.attentionAt });
    // Keine Aktivität und keine neue Version
    expect(after.version).toBe(before.version);
    expect(after.lastActivityAt).toBe(before.lastActivityAt);
    expect(ok<Card>(await admin.call("deal.get", { id }))).toMatchObject({ attention: true, attentionNote: "Rechnung fehlt, ist aber bezahlt" });

    // In der Datenbank nur verschlüsselt
    const [row] = await env.db.select({ enc: schema.deals.attentionEnc }).from(schema.deals);
    expect(Buffer.from(row!.enc!).toString("utf8")).not.toContain("Rechnung");

    // Text ändern, dann erledigt
    const prev = { active: true, note: "Rechnung fehlt, ist aber bezahlt" };
    expect(ok(await admin.call("deal.setAttention", { id, active: true, note: "Rechnung fehlt", previous: prev }))).toMatchObject({ changed: true, attentionNote: "Rechnung fehlt" });
    expect(ok(await admin.call("deal.setAttention", { id, active: true, note: "Rechnung fehlt", previous: { active: true, note: "Rechnung fehlt" } }))).toMatchObject({ changed: false });
    expect(ok(await admin.call("deal.setAttention", { id, active: false, note: "Rechnung fehlt", previous: { active: true, note: "Rechnung fehlt" } }))).toMatchObject({
      changed: true,
      attention: false,
      attentionNote: null,
    });
    expect(await card(id)).toMatchObject({ attention: false, attentionNote: null, attentionBy: null, attentionAt: null });
    const [cleared] = await env.db.select({ enc: schema.deals.attentionEnc }).from(schema.deals);
    expect(cleared!.enc).toBeNull();

    // Verlauf: wer wann, ohne den Text
    const events = (await env.db.select().from(schema.events)).filter((e) => e.kind === "achtung");
    expect(events.map((e) => e.details)).toEqual([{ aktion: "gesetzt" }, { aktion: "geaendert" }, { aktion: "erledigt" }]);
    const titles = ok<{ timeline: { title: string }[] }>(await admin.call("deal.get", { id })).timeline.map((t) => t.title);
    expect(titles).toEqual(expect.arrayContaining(["Achtung gesetzt: muss kontrolliert werden", "Achtung: Text geändert", "Achtung erledigt (kontrolliert)"]));
  });

  it("lässt sich ohne Text setzen und bleibt beim Verschieben aktiv", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Olga Ohnetext" }));
    expect(ok(await admin.call("deal.setAttention", { id, active: true, note: "", previous: off }))).toMatchObject({ changed: true, attention: true, attentionNote: null });
    const { stages } = ok<{ stages: { id: number }[] }>(await admin.call("board.get", {}));
    const c = await card(id);
    expect(ok(await admin.call("deal.move", { id, version: c.version, toStageId: stages[3]!.id }))).toMatchObject({ version: c.version + 1 });
    expect(await card(id)).toMatchObject({ attention: true, attentionNote: null });
    // Ein Neuaufbau des Boards würde die Markierung löschen: er bricht deshalb ab
    expect(await manualData(env.db)).toContain("1 Achtung-Markierungen auf Karten");
  });

  it("überschreibt keine Änderung, die inzwischen jemand anderes gemacht hat", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Klara Konflikt" }));
    await admin.call("deal.setAttention", { id, active: true, note: "Stand von Alex", previous: off });
    // Zweite Bearbeitung ging noch von einer Karte ohne Achtung aus
    expect(ok(await admin.call("deal.setAttention", { id, active: false, note: null, previous: off }))).toMatchObject({ conflict: true, attention: true, attentionNote: "Stand von Alex" });
    expect(ok(await admin.call("deal.setAttention", { id, active: true, note: "Stand von Admin", previous: off }))).toMatchObject({ conflict: true, attentionNote: "Stand von Alex" });
    expect((await card(id)).attentionNote).toBe("Stand von Alex");
  });

  it("lehnt zu lange Texte und unbekannte Karten ab", async () => {
    const { id } = ok<{ id: string }>(await admin.call("deal.create", { name: "Lena Beispiel" }));
    expect(await admin.call("deal.setAttention", { id, active: true, note: "x".repeat(501), previous: off })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await admin.call("deal.setAttention", { id: crypto.randomUUID(), active: true, note: "hallo", previous: off })).toMatchObject({ ok: false, code: "not_found" });
    expect((await card(id)).attention).toBe(false);
  });
});
