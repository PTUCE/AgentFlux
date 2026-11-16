/**
 * Absenderprüfung im Abgleich, Sperre je Quelle, Versionsschutz beim Verschieben, Bexio ohne unnötige Abrufe,
 * Übernahme aus Thunderbird und Probelauf – alles mit erfundenen Daten, ohne Netz.
 */
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { asc, eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import { classify, type MailInput, type SenderAuth } from "@crm/parsers";
import type { Db } from "../db.ts";
import { applyMail } from "./signals.ts";
import { ingestMail } from "./ingest.ts";
import { createDeal, dealById, decJson, moveDeal, STAGE, stageIdsByPos } from "./rules.ts";
import { acquireLease, LeaseLost, leaseKey } from "./state.ts";
import { runSource } from "./scheduler.ts";
import { syncBexio } from "./bexio.ts";
import { applyImport, emptyStats, ImportLine, importReport, MAX_LINE_BYTES, prepareMail, readImport, readLines } from "./importer.ts";
import { importMails, probe } from "./probe.ts";
import { HEADER_FIELDS } from "./mail.ts";
import { updateSection, writeInternalSecret } from "../settings/store.ts";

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DMARC: SenderAuth = { group: "eigen", trusted: true, via: "dmarc" };
const mail = (over: Partial<MailInput>): MailInput => ({ messageId: `<${crypto.randomUUID()}@x>`, date: new Date("2026-11-20T10:00:00Z"), from: "", to: ["info@team.example.test"], cc: [], subject: "", text: "", attachments: [], ...over });
const form = (email: string, name = "Anna Beispiel") =>
  mail({
    from: "info@forms.example.test",
    subject: "New message from AgentFlux",
    text: `${name}\n${email}\n${email}\n079 111 22 33\nDeine Nachricht an mich: Ich suche Klarheit.\nquiz_budget: 1500_3500\n---\nPage URL: https://forms.example.test/`,
    auth: DMARC,
  });
const run = (m: MailInput) => applyMail(s, m, classify(m), { calendlyApiActive: false });

async function cards() {
  return db
    .select({ id: schema.deals.id, pos: schema.stages.position, flags: schema.deals.flags, version: schema.deals.version, email: schema.contacts.emailNorm, name: schema.contacts.name })
    .from(schema.deals)
    .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
    .orderBy(asc(schema.deals.createdAt));
}

async function inbox() {
  const rows = await db.select().from(schema.inboxItems).orderBy(asc(schema.inboxItems.createdAt));
  return Promise.all(rows.map(async (r) => ({ reason: r.reason, source: r.source, data: (await decJson<Record<string, unknown>>(s, r.dataEnc, `inbox:${r.id}`)) ?? {} })));
}

// ---------------------------------------------------------------- Absenderprüfung

describe("Absender nicht bestätigt", () => {
  it("bewegt bei eigenen Mails nichts, hinterlegt keine Rechnungshinweise und legt sie in den Eingangskorb", async () => {
    await run(form("anna@example.org"));
    const zusage = mail({ from: "info@team.example.test", to: ["anna@example.org"], subject: "Re: Gespräch", attachments: ["Coaching-Fragebogen.pdf", "634 A. Beispiel.pdf"] });
    expect(await run(zusage)).toEqual({ status: "eingangskorb", dealId: null });
    expect((await cards())[0]).toMatchObject({ pos: STAGE.anfrage, flags: [] });
    expect(await db.select().from(schema.dealInvoiceRefs)).toEqual([]);
    const items = await inbox();
    expect(items.map((i) => i.reason)).toEqual(["absender_ungeprueft"]);
    expect(items[0]!.data).toMatchObject({ kind: "zusage", from: "info@team.example.test", subject: "Re: Gespräch", to: ["anna@example.org"] });
    // Mit bestätigtem Absender wirkt dieselbe Mail
    await run({ ...zusage, messageId: "<neu@x>", auth: { group: "eigen", trusted: true, via: "cyon" } });
    expect((await cards())[0]!.pos).toBe(STAGE.gewonnen);
  });

  it("legt eine Kontaktanfrage ohne bestätigten Absender trotzdem als Karte an, markiert", async () => {
    // Eine gefälschte Anfrage könnte nur eine neue Karte anlegen, nie eine bestehende verschieben
    const m = { ...form("lea@example.org", "Lea Muster"), auth: undefined, date: new Date() };
    expect((await run(m)).status).toBe("verarbeitet");
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]!.flags).toContain("Absender nicht bestätigt");
    // Anmeldungen ohne Wirkung und Systemmails der Website kommen nicht in den Eingangskorb
    await run(mail({ from: "info@forms.example.test", subject: "New message from AgentFlux", text: "Name: Lea\nE-Mail: lea@example.org" }));
    await run(mail({ from: "wordpress@forms.example.test", subject: "Update" }));
    expect((await inbox()).length).toBe(0);
  });

  it("übergeht Calendly und Zoom ohne Bestätigung und prüft, dass die Bestätigung zur Domain passt", async () => {
    const booking = mail({
      from: "notifications@calendly.com",
      subject: "Neues Ereignis: Anna Beispiel - 10:00 Mo, 23. Nov. 2026 - Kennenlerngespräch",
      text: "Eingeladener:\nAnna Beispiel\nE-Mail-Adresse des Eingeladenen:\nanna@example.org\n",
    });
    expect(await run(booking)).toEqual({ status: "ignoriert", dealId: null });
    expect(await run({ ...booking, auth: { group: "eigen", trusted: true, via: "cyon" } })).toEqual({ status: "ignoriert", dealId: null });
    expect(await run({ ...booking, auth: { group: "calendly", trusted: true, via: "gesendet" } })).toEqual({ status: "ignoriert", dealId: null });
    expect(await cards()).toEqual([]);
    expect(await inbox()).toEqual([]);
    expect((await run({ ...booking, auth: { group: "calendly", trusted: true, via: "dmarc" } })).status).toBe("verarbeitet");
    expect((await cards())[0]!.pos).toBe(STAGE.gebucht);
    expect(await run(mail({ from: "no-reply@zoom.us", subject: "AB ist dem Meeting beigetreten", text: "Meeting-ID 812 3456 7890" }))).toEqual({ status: "ignoriert", dealId: null });
  });

  it("vermerkt das Ergebnis der Prüfung je Mail und legt nicht Lesbares in den Eingangskorb", async () => {
    const meta = { folder: "INBOX", uid: 1, direction: "ein" as const, calendlyApiActive: false };
    await ingestMail(s, form("anna@example.org"), null, meta);
    await ingestMail(s, mail({ from: "info@team.example.test", to: ["x@example.org"], subject: "Angebot", attachments: ["Angebote.pdf"] }), null, meta);
    await ingestMail(s, mail({ from: "jemand@example.org", subject: "Hallo" }), null, meta);
    await ingestMail(s, mail({ from: "jemand@example.org", subject: "Kaputt", text: "x".repeat(1000) }), new Error("kaputt"), meta);
    const rows = await db.select().from(schema.emails).orderBy(asc(schema.emails.createdAt));
    expect(rows.map((r) => [r.kind, r.status, r.senderCheck])).toEqual([
      ["anfrage", "verarbeitet", "eigen:dmarc"],
      ["angebot", "eingangskorb", "eigen:ungeprueft"],
      ["eingang", "ignoriert", null],
      ["fehler", "eingangskorb", null],
    ]);
    const nl = (await inbox()).find((i) => i.reason === "nicht_lesbar")!;
    expect((nl.data.snippet as string).length).toBe(400);
  });

  it("lädt im Postfach nur einzelne Kopfzeilen, nie die ganze Mail", () => {
    expect(HEADER_FIELDS).toEqual(["list-unsubscribe", "auto-submitted", "x-autoreply", "x-autorespond", "precedence", "received", "x-spam-status", "x-ham-report", "x-get-message-sender-via", "x-authenticated-sender"]);
    const code = readFileSync(new URL("./mail.ts", import.meta.url), "utf8");
    expect(code).toMatch(/headers: HEADER_FIELDS/);
    expect(code).not.toMatch(/\bsource\s*:\s*true|headers\s*:\s*true|bodyParts\s*:/);
  });
});

// ---------------------------------------------------------------- Sperre je Quelle

describe("Sperre je Quelle", () => {
  it("lässt nur einen Lauf zu, verfällt nach Ablauf und meldet eine verlorene Sperre", async () => {
    const a = await acquireLease(db, "postfach", "cli:a");
    expect(a).not.toBeNull();
    expect(await acquireLease(db, "postfach", "server:b")).toBeNull();
    expect(await acquireLease(db, "bexio", "server:b")).not.toBeNull(); // andere Quelle
    await a!.release();
    const b = await acquireLease(db, "postfach", "server:b");
    expect(b).not.toBeNull();
    // Abgelaufene Sperre (z. B. nach einem Absturz) übernimmt ein anderer Lauf; der erste merkt das beim Verlängern
    await db.update(schema.sourceState).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(schema.sourceState.source, leaseKey("postfach")));
    const c = await acquireLease(db, "postfach", "cli:c");
    expect(c).not.toBeNull();
    await expect(b!.renew(true)).rejects.toBeInstanceOf(LeaseLost);
    await b!.release(); // gibt die Sperre des anderen nicht frei
    expect(await acquireLease(db, "postfach", "cli:d")).toBeNull();
    await c!.renew(true);
    const [row] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, leaseKey("postfach")));
    expect(row!.leaseOwner).toBe("cli:c");
    expect(row!.leaseUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it("überspringt einen Lauf, solange ein anderer Prozess die Quelle verarbeitet, ohne Fehler zu vermerken", async () => {
    const other = await acquireLease(db, "bexio", "cli:other");
    expect(await runSource(s, "bexio")).toMatchObject({ ok: false, error: expect.stringContaining("läuft bereits") });
    const [state] = await db.select().from(schema.sourceState).where(eq(schema.sourceState.source, "bexio"));
    expect(state).toBeUndefined();
    await other!.release();
    expect(await runSource(s, "bexio")).toMatchObject({ ok: true, skipped: "ausgeschaltet" });
    // Die Sperre ist danach wieder frei
    expect(await acquireLease(db, "bexio", "cli:x")).not.toBeNull();
  });
});

// ---------------------------------------------------------------- Versionsschutz

describe("Verschieben mit Versionsschutz", () => {
  it("lädt nach gleichzeitiger Änderung neu und schiebt nie zurück", async () => {
    const deal = await createDeal(s, { name: "Anna", email: "anna@example.org", stagePos: STAGE.gefuehrt, source: "email" }, "postfach");
    const stale = { ...deal };
    // Von Hand nach „Gewonnen“ verschoben, während der Abgleich noch die alte Version hat
    const [gewonnen] = await stageIdsByPos(s, [STAGE.gewonnen]);
    await db.update(schema.deals).set({ stageId: gewonnen!, version: 2 }).where(eq(schema.deals.id, deal.id));
    expect(await moveDeal(s, stale, STAGE.angebot, "postfach", { signal: "angebot" })).toBe(false);
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gewonnen, version: 2 });
    // Nur eine Markierung geändert: nach dem Neuladen wird trotzdem vorwärts verschoben
    const fresh = (await dealById(s, deal.id))!;
    await db.update(schema.deals).set({ flags: ["wichtig"], version: 3 }).where(eq(schema.deals.id, deal.id));
    expect(await moveDeal(s, fresh, STAGE.bezahlt, "bexio", { signal: "zahlung" })).toBe(true);
    expect((await cards())[0]).toMatchObject({ pos: STAGE.bezahlt, flags: ["wichtig"], version: 4 });
  });

  it("setzt eine Absage nicht zurück, wenn die Karte inzwischen weitergewandert ist", async () => {
    const deal = await createDeal(s, { name: "Anna", email: "anna@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    const [gefuehrt] = await stageIdsByPos(s, [STAGE.gefuehrt]);
    await db.update(schema.deals).set({ stageId: gefuehrt!, version: 2 }).where(eq(schema.deals.id, deal.id));
    expect(await moveDeal(s, { ...deal }, STAGE.anfrage, "calendly", { allowBack: true, addFlags: ["Termin abgesagt"], signal: "termin_abgesagt" })).toBe(false);
    expect((await cards())[0]).toMatchObject({ pos: STAGE.gefuehrt, flags: [] });
  });
});

// ---------------------------------------------------------------- Bexio

function stubFetch(handler: (url: string) => { status: number; body: unknown }) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Schreibender Aufruf im Test: ${init?.method} ${u}`);
    seen.push(u.replace("https://api.bexio.com", ""));
    const r = handler(u);
    return new Response(JSON.stringify(r.body), { status: r.status });
  });
  return seen;
}

async function connectBexio() {
  await updateSection(db, s.fieldKey, adminId, "bexio", { enabled: true, clientId: "app" }, { clientSecret: "sec" });
  await writeInternalSecret(db, s.fieldKey, "bexio.accessToken", JSON.stringify({ token: "acc", expiresAt: Date.now() + 3600_000 }), adminId);
  await writeInternalSecret(db, s.fieldKey, "bexio.refreshToken", "ref", adminId);
}

const INVOICES = [
  { id: 21, document_nr: "RE-00721", contact_id: 7, kb_item_status_id: 9, total: "1800.00", total_received_payments: "1800.00", currency_id: 1, is_valid_from: "2026-11-10", updated_at: "a" },
  { id: 22, document_nr: "RE-00722", contact_id: 8, kb_item_status_id: 8, total: "900.00", total_received_payments: "0", currency_id: 1, is_valid_from: "2026-11-11", updated_at: "a" },
];

describe("Bexio ohne unnötige Abrufe", () => {
  it("ordnet unveränderte Rechnungen aus den gespeicherten Angaben neu zu, ohne Rechnung oder Kontakt erneut abzurufen", async () => {
    await connectBexio();
    const routes: [RegExp, unknown][] = [
      [/\/3\.0\/currencies/, [{ id: 1, name: "CHF" }]],
      [/\/2\.0\/kb_invoice\?/, INVOICES],
      [/\/2\.0\/kb_invoice\/21$/, { id: 21, title: "Coaching" }],
      [/\/2\.0\/kb_invoice\/22$/, { id: 22, title: "Einzelsitzung" }],
      [/\/2\.0\/contact\/7$/, { name_1: "Muster", name_2: "Lea", mail: "lea@example.org" }],
      [/\/2\.0\/contact\/8$/, { name_1: "Unbekannt", name_2: "Zora", mail: "" }],
    ];
    const seen = stubFetch((u) => {
      const hit = routes.find(([re]) => re.test(u));
      return hit ? { status: 200, body: hit[1] } : { status: 404, body: {} };
    });
    expect((await syncBexio(s)).processed).toBe(2);
    expect(await cards()).toEqual([]);
    // Lea fragt später an: Im nächsten Lauf wird die unveränderte Rechnung über ihre Adresse zugeordnet
    await run(form("lea@example.org", "Lea Muster"));
    seen.length = 0;
    expect((await syncBexio(s)).processed).toBe(0);
    expect(seen.filter((u) => /kb_invoice\/\d+|contact\//.test(u))).toEqual([]);
    expect((await cards())[0]).toMatchObject({ email: "lea@example.org", pos: STAGE.bezahlt });
    const [inv] = await db.select().from(schema.invoices).where(eq(schema.invoices.bexioId, 21));
    expect(inv).toMatchObject({ matchVia: "email" });
  });

  it("überspringt eine Rechnung, deren Abruf fehlschlägt, und versucht sie im nächsten Lauf erneut", async () => {
    await connectBexio();
    let failDetail = true;
    stubFetch((u) => {
      if (/currencies/.test(u)) return { status: 200, body: [{ id: 1, name: "CHF" }] };
      if (/kb_invoice\?/.test(u)) return { status: 200, body: INVOICES };
      if (/kb_invoice\/21$/.test(u)) return failDetail ? { status: 500, body: {} } : { status: 200, body: { id: 21 } };
      if (/kb_invoice\/22$/.test(u)) return { status: 200, body: { id: 22 } };
      if (/contact\//.test(u)) return { status: 200, body: { name_1: "X", name_2: "Y", mail: "" } };
      return { status: 404, body: {} };
    });
    expect(await syncBexio(s)).toMatchObject({ processed: 1, failed: 1 });
    expect((await db.select().from(schema.invoices)).map((i) => i.bexioId)).toEqual([22]);
    failDetail = false;
    expect(await syncBexio(s)).toMatchObject({ processed: 1, failed: 0 });
    expect((await db.select().from(schema.invoices)).map((i) => i.bexioId).sort()).toEqual([21, 22]);
  });

  it("bricht bei fehlender Berechtigung den ganzen Lauf ab", async () => {
    await connectBexio();
    stubFetch((u) => {
      if (/currencies/.test(u)) return { status: 200, body: [] };
      if (/kb_invoice\?/.test(u)) return { status: 200, body: INVOICES };
      return { status: 401, body: {} };
    });
    await expect(syncBexio(s)).rejects.toThrow(/Fehler 401/);
  });
});

// ---------------------------------------------------------------- Übernahme aus Thunderbird

const LMTP = "from sample.cyon.net by sample.cyon.net with LMTP id Ab12 (envelope-from <x@example.org>) for <info@team.example.test>; Mon, 2 Mar 2026 09:00:02 +0100";
const INBOUND = "from web.example.net (web.example.net [198.51.100.9]) by mx01.cyon.net (Postfix) with ESMTPS id 4Xy for <info@team.example.test>; Mon, 2 Mar 2026 09:00:01 +0100";
const ALLOW = "No, score=-0.10 required=7.00 tests=ARC_NA,DMARC_POLICY_ALLOW autolearn=no";

const line = (over: Record<string, unknown>) =>
  JSON.stringify({ messageId: `<${crypto.randomUUID()}@x>`, folder: "inbox", date: "2026-03-02T09:00:00+01:00", from: "", to: ["info@team.example.test"], cc: [], subject: "", text: "", attachments: [], ...over });

function exportLines() {
  return [
    // Absichtlich nicht nach Datum sortiert
    line({ messageId: "<zusage@x>", folder: "sent", date: "2026-03-20T10:00:00+01:00", from: "Alex <info@team.example.test>", to: ["Anna Beispiel <anna@example.org>"], subject: "Re: Unser Gespräch", text: "Im Anhang der Einzahlungsschein.", attachments: ["Coaching-Fragebogen.pdf", "A. Beispiel.pdf"] }),
    line({
      messageId: "form1@forms.example.test",
      from: "AgentFlux <info@forms.example.test>",
      subject: "New message from AgentFlux",
      text: "Anna Beispiel\nanna@example.org\nanna@example.org\n079 111 22 33\nDeine Nachricht an mich: Ich suche Klarheit.\nquiz_budget: 1500_3500\n---\n",
      headers: { received: [LMTP, INBOUND], xSpamStatus: [ALLOW] },
    }),
    "",
    line({ messageId: "<angebot@x>", folder: "sent", date: "2026-03-10T10:00:00+01:00", from: "info@team.example.test", to: ["Anna Beispiel <anna@example.org>"], subject: "Unser Gespräch", attachments: ["Angebote.pdf"] }),
    // dieselbe Mail auch im Posteingang (z. B. Kopie an sich selbst): die gesendete gilt
    line({ messageId: "<angebot@x>", folder: "inbox", date: "2026-03-10T10:00:00+01:00", from: "info@team.example.test", to: ["anna@example.org"], subject: "Unser Gespräch", attachments: ["Angebote.pdf"] }),
    // eigene Absenderadresse im Posteingang, ohne Kopfzeilen: nicht bestätigt
    line({ messageId: "<falsch@x>", date: "2026-03-21T10:00:00+01:00", from: "info@team.example.test", to: ["lea@example.org"], subject: "Angebot", attachments: ["Angebote.pdf"] }),
    line({ messageId: "<alt@x>", date: "2025-12-30T10:00:00+01:00", from: "jemand@outside.example.test", subject: "Frage" }),
    line({ messageId: "<fremd@x>", folder: "sent", date: "2026-04-01T10:00:00+02:00", from: "alex@outside.example.test", to: ["x@example.org"], subject: "Privat" }),
    "{kein json",
    line({ unbekannt: "Feld" }),
  ].join("\r\n");
}

const input = (text: string) => Readable.from([Buffer.from(text, "utf8")]);

describe("Übernahme aus Thunderbird", () => {
  it("liest Zeilen begrenzt und erkennt zu lange und kaputte Zeilen", async () => {
    const big = "x".repeat(MAX_LINE_BYTES + 10);
    const chunks = [Buffer.from("a\r\nb"), Buffer.from(`c\n${big.slice(0, 1000)}`), Buffer.from(`${big.slice(1000)}\n`), Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from("letzte")];
    const out = [];
    for await (const l of readLines(Readable.from(chunks))) out.push(l.text === null ? l.error : l.text);
    expect(out).toEqual(["a", "bc", "zu_lang", "kein_utf8", "letzte"]);
  });

  it("prüft streng, übergeht Altes und Doppeltes, sortiert nach Datum und sortiert ein wie das Postfach", async () => {
    const { mails, stats } = await readImport(input(exportLines()));
    expect(mails.map((m) => m.mail.messageId)).toEqual(["<form1@forms.example.test>", "<angebot@x>", "<zusage@x>", "<falsch@x>"]);
    expect(mails.find((m) => m.mail.messageId === "<angebot@x>")!.folder).toBe("sent");
    expect(stats).toMatchObject({ lines: 9, invalid: 2, beforeCutoff: 1, duplicates: 1, sentForeign: 1 });
    expect(stats.invalidDetails).toEqual(["Zeile 9: kein gültiges JSON", "Zeile 10: ungültig (unbekannt)"]);
    // Für das Einsortieren bleibt vom Text nur, was der Eingangskorb zeigt
    expect(mails.every((m) => m.mail.text.length <= 400)).toBe(true);

    await applyImport(s, mails, stats, { calendlyApiActive: false });
    expect(stats).toMatchObject({ processed: 4, byFolder: { inbox: 2, sent: 2 }, untrustedOwn: 1, errors: 0 });
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ email: "anna@example.org", pos: STAGE.gewonnen });
    expect((await db.select().from(schema.dealInvoiceRefs)).map((r) => [r.refKey, r.mailDate])).toEqual([["name:a|beispiel", "2026-03-20"]]);
    expect((await inbox()).map((i) => [i.reason, i.data.kind])).toEqual([["absender_ungeprueft", "angebot"]]);
    const emails = await db.select().from(schema.emails).orderBy(asc(schema.emails.receivedAt));
    expect(emails.map((e) => [e.folder, e.kind, e.direction, e.senderCheck])).toEqual([
      ["thunderbird-inbox", "anfrage", "ein", "eigen:dmarc"],
      ["thunderbird-sent", "angebot", "aus", "eigen:gesendet"],
      ["thunderbird-sent", "zusage", "aus", "eigen:gesendet"],
      ["thunderbird-inbox", "angebot", "aus", "eigen:ungeprueft"],
    ]);

    // Ein zweiter Aufruf mit derselben Eingabe ändert nichts
    const again = await readImport(input(exportLines()));
    await applyImport(s, again.mails, again.stats, { calendlyApiActive: false });
    expect(again.stats).toMatchObject({ processed: 0, known: 4 });
    expect(await db.select().from(schema.emails)).toHaveLength(4);
  });

  it("nimmt Zeilen genau so an, wie export_2026.py sie schreibt", async () => {
    const exported = JSON.stringify({
      messageId: "abc123@mail.example.org",
      folder: "inbox",
      date: "2026-03-02T08:00:00Z",
      from: "info@forms.example.test",
      fromName: null,
      to: ["info@team.example.test"],
      cc: [],
      subject: "New message from AgentFlux",
      text: "Lea Muster\nlea@example.org\nlea@example.org\nDeine Nachricht an mich: Hallo\n",
      attachments: [],
      inReplyTo: null,
      bulk: false,
      headers: { received: [LMTP, INBOUND], xSpamStatus: [ALLOW], xHamReport: [], xGetMessageSenderVia: [], xAuthenticatedSender: [] },
    });
    const { mails, stats } = await readImport(input(`${exported}\n`));
    expect(stats.invalid).toBe(0);
    expect(mails[0]!.mail).toMatchObject({ messageId: "<abc123@mail.example.org>", auth: { group: "eigen", trusted: true, via: "dmarc" } });
    expect(mails[0]!.parsed).toMatchObject({ kind: "anfrage", email: "lea@example.org" });
  });

  it("behält Anzeigenamen nur für erkannte Empfängerinnen und legt sie für Vorschläge in den Eingangskorb", async () => {
    const raw = line({ folder: "sent", from: "info@team.example.test", to: ['"Muster, Lea" <lea@example.org>', "Info <info@team.example.test>"], cc: ["Zora <zora@example.org>"], subject: "x", attachments: ["Angebote.pdf"] });
    const p = prepareMail(ImportLine.parse(JSON.parse(raw)), 1);
    expect(p.parsed).toMatchObject({ kind: "angebot", to: ["lea@example.org", "zora@example.org"] });
    expect(p.mail.recipientNames).toEqual({ "lea@example.org": "Muster, Lea", "zora@example.org": "Zora" });
    await ingestMail(s, p.mail, p.parsed, { folder: "thunderbird-sent", uid: null, direction: "aus", calendlyApiActive: false });
    expect((await inbox())[0]).toMatchObject({ reason: "angebot_unbekannte_adresse", data: { to: ["lea@example.org", "zora@example.org"], toNames: ["Muster, Lea", "Zora"] } });
  });

  it("gibt nur Zählungen aus, nie Inhalte", async () => {
    const { mails, stats } = await readImport(input(exportLines()));
    await applyImport(s, mails, stats, { calendlyApiActive: false });
    const text = importReport(stats).join("\n");
    for (const secret of ["anna@example.org", "Beispiel", "Klarheit", "Unser Gespräch", "kein json", "unbekannt: Feld", "gmail"]) expect(text).not.toContain(secret);
    expect(importReport(emptyStats())[0]).toContain("0 Zeilen");
  });

  it("speichert mit importMails in Portionen unter der Sperre des Postfachs", async () => {
    const log: string[] = [];
    const busy = await acquireLease(db, "postfach", "server:x");
    await expect(importMails(s, { input: input(exportLines()), owner: "cli:test", log: (l) => log.push(l) })).rejects.toThrow(/läuft gerade/);
    await busy!.release();
    await importMails(s, { input: input(exportLines()), owner: "cli:test", log: (l) => log.push(l) });
    expect(await db.select().from(schema.emails)).toHaveLength(4);
    expect(log.some((l) => l.startsWith("Übernahme: 9 Zeilen gelesen, 4 eingespielt"))).toBe(true);
    expect(log.some((l) => l.startsWith("Absenderprüfung: "))).toBe(true);
    expect(await acquireLease(db, "postfach", "cli:y")).not.toBeNull();
  });
});

// ---------------------------------------------------------------- Probelauf

describe("Probelauf über Übernahme und Quellen", () => {
  it("spielt die Übernahme und Bexio in einer Transaktion ein, zählt und verwirft alles", async () => {
    await connectBexio();
    stubFetch((u) => {
      if (/currencies/.test(u)) return { status: 200, body: [{ id: 1, name: "CHF" }] };
      if (/kb_invoice\?/.test(u))
        return { status: 200, body: [{ id: 31, document_nr: "RE-00731", contact_id: 9, kb_item_status_id: 16, total: "3600.00", total_received_payments: "1200.00", currency_id: 1, is_valid_from: "2026-03-21", updated_at: "a" }] };
      if (/kb_invoice\/31$/.test(u)) return { status: 200, body: { id: 31, positions: [{ text: "Coaching-Programm Premium Coaching" }] } };
      if (/contact\/9$/.test(u)) return { status: 200, body: { name_1: "Beispiel", name_2: "Anna", mail: "" } };
      return { status: 404, body: {} };
    });
    const log: string[] = [];
    await probe(s, { sources: ["postfach", "calendly", "bexio"], importInput: input(exportLines()), owner: "cli:test", log: (l) => log.push(l) });
    const text = log.join("\n");
    expect(text).toContain("Übernahme: 9 Zeilen gelesen, 4 eingespielt");
    expect(text).toContain(`Karten je Spalte nach der Übernahme: ${STAGE.gewonnen} Gewonnen / Auftrag bestätigt 1`);
    expect(text).toContain("Probelauf postfach: 0 verarbeitet");
    expect(text).toContain("übersprungen (unvollständig)");
    expect(text).toContain("Probelauf bexio: 1 verarbeitet");
    expect(text).toContain(`Karten je Spalte nach bexio: ${STAGE.bezahlt} Bezahlt 1`);
    expect(text).toContain("Rechnungen zugeordnet über: name_datum 1");
    expect(text).toContain(`Karten je Spalte und Quelle der letzten Bewegung: ${STAGE.bezahlt} Bezahlt / bexio 1`);
    expect(text).toContain("Absenderprüfung: eigen:gesendet 2 | eigen:dmarc 1 | eigen:ungeprueft 1");
    expect(text).toContain("Eigene Absender nicht bestätigt, je Typ: angebot 1");
    expect(text).toContain("Eingangskorb (offen): absender_ungeprueft 1");
    expect(text).toContain("Alles verworfen");
    for (const secret of ["anna@example.org", "Anna", "Klarheit", "Unser Gespräch", "RE-00731"]) expect(text).not.toContain(secret);
    // Nichts gespeichert, Sperren wieder frei
    expect(await db.select().from(schema.deals)).toEqual([]);
    expect(await db.select().from(schema.emails)).toEqual([]);
    expect(await db.select().from(schema.invoices)).toEqual([]);
    expect(await db.select().from(schema.inboxItems)).toEqual([]);
    for (const src of ["postfach", "calendly", "bexio"]) expect(await acquireLease(db, src, "cli:danach")).not.toBeNull();
  });

  it("startet nicht, solange ein anderer Prozess eine der Quellen verarbeitet", async () => {
    await acquireLease(db, "calendly", "server:x");
    await expect(probe(s, { sources: ["postfach", "calendly", "bexio"], owner: "cli:test", log: () => {} })).rejects.toThrow(/calendly läuft gerade/);
    // die schon genommene Sperre des Postfachs wurde wieder freigegeben
    expect(await acquireLease(db, "postfach", "cli:y")).not.toBeNull();
  });
});

describe("Rechnung über den eindeutigen vollen Namen", () => {
  it("vergleicht Namen ohne Akzente und ohne Reihenfolge", async () => {
    const { fullNameKey } = await import("./bexio.ts");
    expect(fullNameKey("Zoë Müller-Weiss")).toBe(fullNameKey("müller weiss zoe"));
    expect(fullNameKey("Anna Strauß")).toBe("anna strauss");
    expect(fullNameKey("Anna")).toBe("anna");
  });
});

describe("Formular nach dem Termin", () => {
  it("ergänzt Anliegen und Budget auf der bestehenden Karte, ohne etwas zu überschreiben", async () => {
    const deal = await createDeal(s, { name: "Nora", email: "nora@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    await run(form("nora@example.org", "Nora Test"));
    const [row] = await db.select().from(schema.deals).where(eq(schema.deals.id, deal.id));
    expect(row!.concernEnc).not.toBeNull();
    expect(row!.budgetRaw).toBe("1500_3500");
    expect(await db.select().from(schema.deals)).toHaveLength(1);
  });
});
