/**
 * Erschienen oder nicht (Zoom, nur lesend): Gäste ohne Host, Abfrage vergangener Meetings mit erfundenen Antworten,
 * Wirkung auf die Karte, Calendly wartet auf Zoom, Knopf „Nicht erschienen“.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { runMigrations, schema } from "@crm/db";
import { randomBytes } from "@crm/crypto";
import type { Db } from "../db.ts";
import { createDeal, dealById, STAGE } from "./rules.ts";
import { guestsOf, syncZoom } from "./zoom.ts";
import { resetZoomToken, scopeReport, zoomCheck, ZOOM_EXTRA_SCOPES, ZOOM_SCOPES } from "../integrations/zoom.ts";
import { updateSection } from "../settings/store.ts";
import { applyBooking } from "./signals.ts";

type S = Parameters<typeof syncZoom>[0];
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
  resetZoomToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const HOST = { host_id: "H1", user_email: "alex@team.example.test", user_name: "Alex Demo" };

/** Zoom-Antworten: Token (einziger POST, nur an zoom.us/oauth/token), sonst nur GET an api.zoom.us. */
function stubZoom(participants: Record<string, unknown[] | null>) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    seen.push(`${method} ${u}`);
    if (method === "POST") {
      if (u !== "https://zoom.us/oauth/token") throw new Error(`Schreibender Aufruf im Test: ${u}`);
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    }
    const m = u.match(/past_meetings\/(\d+)(\/participants)?/);
    const list = m ? participants[m[1]!] : undefined;
    if (!m || list === undefined || list === null) return new Response(JSON.stringify({ code: 3001, message: "Meeting does not exist" }), { status: 404 });
    return new Response(JSON.stringify(m[2] ? { participants: list } : { ...HOST, start_time: "2026-11-20T09:00:00Z" }), { status: 200 });
  });
  return seen;
}

async function setup() {
  await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
  // 2½ Stunden vorbei: nach der Wartezeit für „nicht erschienen“ (2 h), noch innerhalb der Calendly-Wartezeit (3 h)
  const end = new Date(Date.now() - 150 * 60_000);
  const mk = async (email: string, meetingId: string) => {
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 5 * 86_400_000) }, { name: email, email, stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    await db.insert(schema.bookings).values({ calendlyUri: `u-${meetingId}`, kind: "kennenlernen", startAt: new Date(end.getTime() - 30 * 60_000), endAt: end, status: "gebucht", dealId: deal.id, meetingId, inviteeEmailNorm: email });
    return deal.id;
  };
  return { da: await mk("anna@example.org", "111"), dl: await mk("lea@example.org", "222"), dn: await mk("nora@example.org", "333") };
}

describe("Zoom: erschienen oder nicht", () => {
  it("zählt nur Gäste, nicht den Host (auch nicht über ein zweites Gerät mit gleichem Namen)", () => {
    expect(guestsOf(HOST, [{ id: "H1", name: "Alex" }, { name: "Alex Demo" }, { user_email: "ALEX@team.example.test" }])).toEqual([]);
    expect(guestsOf(HOST, [{ id: "H1" }, { name: "Anna Beispiel", join_time: "2026-11-20T09:01:00Z" }])).toHaveLength(1);
  });

  it("verbucht Erschienene als geführt, Nichterschienene nach „Nicht erschienen“, Unbekanntes später erneut", async () => {
    const { da, dl, dn } = await setup();
    const seen = stubZoom({ "111": [{ id: "H1", name: "Alex Demo" }, { name: "Anna", join_time: "2026-11-20T09:01:00Z" }], "222": [{ id: "H1", name: "Alex Demo" }], "333": null });
    const r = await syncZoom(s);
    expect(r.processed).toBe(2);
    // nur der Token-Tausch als POST, sonst nur lesend
    expect(seen.filter((x) => x.startsWith("POST"))).toEqual(["POST https://zoom.us/oauth/token"]);
    expect(seen.filter((x) => !x.startsWith("POST")).every((x) => x.startsWith("GET https://api.zoom.us/v2/past_meetings/"))).toBe(true);

    expect((await dealById(s, da))!.actualPos).toBe(STAGE.gefuehrt);
    const lea = (await dealById(s, dl))!;
    expect(lea.actualPos).toBe(STAGE.nicht_erschienen);
    expect(lea.flags).toContain("nicht erschienen");
    expect((await dealById(s, dn))!.actualPos).toBe(STAGE.gebucht);
    const rows = await db.select().from(schema.bookings);
    expect(Object.fromEntries(rows.map((b) => [b.meetingId, b.attendance]))).toEqual({ "111": "erschienen", "222": "nicht_erschienen", "333": null });

    // Ihre Antwort holt die Karte nicht aus „Nicht erschienen“ (erst eine neue Buchung)
    const { applyMail } = await import("./signals.ts");
    const { classify, senderGroup } = await import("@crm/parsers");
    const reply = { messageId: "<lea@x>", date: new Date(), from: "lea@example.org", to: ["info@team.example.test"], cc: [], subject: "Entschuldigung", text: "Liebe Alex, es tut mir leid, ich hatte den Termin vergessen. Ich buche einen neuen Termin.", attachments: [], auth: { group: senderGroup("lea@example.org"), trusted: true, via: "dmarc" as const } };
    await applyMail({ ...s, at: reply.date }, reply, classify(reply), { calendlyApiActive: true });
    expect((await dealById(s, dl))!).toMatchObject({ actualPos: STAGE.nicht_erschienen, flags: ["nicht erschienen"] });
    // Erneut gebucht: zurück nach „gebucht“, die Markierung fällt schon mit der neuen Buchung weg; dann erschienen
    await applyBooking(s, { event: "kennenlernen", action: "neu", email: "lea@example.org", name: null }, "calendly");
    expect((await dealById(s, dl))!).toMatchObject({ actualPos: STAGE.gebucht, flags: [] });
    await applyBooking(s, { event: "kennenlernen", action: "vorbei", email: "lea@example.org", name: null }, "calendly");
    expect((await dealById(s, dl))!.flags).not.toContain("nicht erschienen");
  });

  it("ist ohne Einrichtung übersprungen und meldet fehlende Berechtigungen als Fehler", async () => {
    expect(await syncZoom(s)).toEqual({ processed: 0, skipped: "ausgeschaltet" });
    await setup();
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ code: 4711, message: "Invalid access token, does not contain scopes" }), { status: 400 });
    });
    await expect(syncZoom(s)).rejects.toThrow(/Berechtigungen/);
  });
});

describe("Calendly wartet auf Zoom", () => {
  it("verbucht ein eben beendetes Gespräch erst nach der Zoom-Prüfung als geführt", async () => {
    const { syncCalendly } = await import("./calendly.ts");
    const { dl } = await setup();
    await updateSection(db, s.fieldKey, adminId, "calendly", { enabled: true }, { token: "t" });
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/users/me")) return new Response(JSON.stringify({ resource: { uri: "https://api.calendly.com/users/U" } }), { status: 200 });
      return new Response(JSON.stringify({ collection: [], pagination: { next_page: null } }), { status: 200 });
    });
    await syncCalendly(s);
    expect((await dealById(s, dl))!.actualPos).toBe(STAGE.gebucht);
    // Ohne Zoom: sofort geführt
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: false, accountId: "acc", clientId: "cid" }, {});
    await syncCalendly(s);
    expect((await dealById(s, dl))!.actualPos).toBe(STAGE.gefuehrt);
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.dealId, dl));
    expect(b!.seenPast).toBe(true);
  });
});

describe("Zoom: Berechtigungen im Verbindungstest", () => {
  const stubToken = (scope: string) =>
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600, scope }), { status: 200 });
      return new Response(JSON.stringify({ participants: [] }), { status: 200 });
    });

  it("nennt fehlende weitere Berechtigungen und bricht ab, wenn eine nötige fehlt", async () => {
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
    expect(scopeReport([...ZOOM_SCOPES, ...ZOOM_EXTRA_SCOPES])).toEqual({ missing: [], missingExtra: [] });

    stubToken([...ZOOM_SCOPES, ...ZOOM_EXTRA_SCOPES].join(" "));
    expect(await zoomCheck(db, s.fieldKey)).toContain(`Alle ${ZOOM_EXTRA_SCOPES.length} weiteren Berechtigungen sind erteilt.`);

    stubToken(ZOOM_SCOPES.join(" "));
    expect(await zoomCheck(db, s.fieldKey)).toContain(`Weitere Berechtigungen: 0 von ${ZOOM_EXTRA_SCOPES.length}`);

    stubToken("meeting:read:past_meeting:admin");
    await expect(zoomCheck(db, s.fieldKey)).rejects.toThrow(/meeting:read:list_past_participants:admin/);
  });
});

describe("Zoom: ältere Gespräche", () => {
  it("bewegt eine Karte nicht wegen eines älteren Gesprächs, wenn danach ein weiteres stattfand", async () => {
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
    const day = 86_400_000;
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 60 * day) }, { name: "Anna Beispiel", email: "anna@example.org", stagePos: STAGE.angebot, source: "formular" }, "postfach");
    const old = new Date(Date.now() - 50 * day);
    const later = new Date(Date.now() - 40 * day);
    await db.insert(schema.bookings).values({ calendlyUri: "k1", kind: "kennenlernen", startAt: old, endAt: new Date(old.getTime() + 1800_000), status: "gebucht", dealId: deal.id, meetingId: "701" });
    await db.insert(schema.bookings).values({ calendlyUri: "k2", kind: "kennenlernen", startAt: later, endAt: new Date(later.getTime() + 1800_000), status: "gebucht", dealId: deal.id, meetingId: "702", attendance: "erschienen" });
    stubZoom({ "701": [{ id: "H1", name: "Alex Demo" }] });
    const r = await syncZoom(s, { windowMs: 365 * day, perRun: 100 });
    expect(r).toMatchObject({ processed: 1, checked: 1 });
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.calendlyUri, "k1"));
    expect(b!.attendance).toBe("nicht_erschienen");
    expect((await dealById(s, deal.id))!).toMatchObject({ actualPos: STAGE.angebot, flags: [] });
  });
});

describe("Zoom: Absage per Mail und Zoom-Probleme sind kein Nichterscheinen", () => {
  const mk = async (email: string, meetingId: string, endAgoMs: number) => {
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 5 * 86_400_000) }, { name: email, email, stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    const end = new Date(Date.now() - endAgoMs);
    await db.insert(schema.bookings).values({ calendlyUri: `u-${meetingId}`, kind: "kennenlernen", startAt: new Date(end.getTime() - 30 * 60_000), endAt: end, status: "gebucht", dealId: deal.id, meetingId, inviteeEmailNorm: email, createdAt: new Date(Date.now() - 4 * 86_400_000) });
    return deal.id;
  };
  const mailEvent = async (dealId: string, termin: string, agoMs: number) =>
    db.insert(schema.events).values({ dealId, kind: "mail_eingegangen", actorSystem: "postfach", details: { anhang: false, termin }, createdAt: new Date(Date.now() - agoMs) });

  it("wartet 2 Stunden; Zoom-Problem → unklar, Absage per Mail → abgesagt, sonst nicht erschienen", async () => {
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
    const H = 3600_000;
    const dTech = await mk("tech@example.org", "801", 3 * H);
    const dCancel = await mk("absage@example.org", "802", 3 * H);
    const dNo = await mk("weg@example.org", "803", 3 * H);
    const dWait = await mk("bald@example.org", "804", 30 * 60_000);
    await mailEvent(dTech, "technik", 3.2 * H); // „komme nicht ins Meeting“ während des Termins
    await mailEvent(dCancel, "absage", 30 * H); // Absage am Vortag (hier nicht schon beim Eingang erkannt)
    const onlyHost = [{ id: "H1", name: "Alex Demo" }];
    stubZoom({ "801": onlyHost, "802": onlyHost, "803": onlyHost, "804": onlyHost });
    await syncZoom(s);
    const att = Object.fromEntries((await db.select().from(schema.bookings)).map((b) => [b.meetingId, b.attendance]));
    expect(att).toEqual({ "801": "unbekannt", "802": "abgesagt", "803": "nicht_erschienen", "804": null });
    expect((await dealById(s, dTech))!).toMatchObject({ actualPos: STAGE.gebucht, flags: [] });
    expect((await dealById(s, dCancel))!).toMatchObject({ actualPos: STAGE.verloren, flags: ["Termin abgesagt"] });
    expect((await dealById(s, dNo))!).toMatchObject({ actualPos: STAGE.nicht_erschienen, flags: ["nicht erschienen"] });
    // das noch laufende Fenster wird erst nach Ablauf der 2 Stunden wieder geprüft
    const [w] = await db.select().from(schema.bookings).where(eq(schema.bookings.meetingId, "804"));
    expect(w!.attendanceCheckedAt).not.toBeNull();
  });
});

describe("Zoom: spätere Meldung eines Zoom-Problems", () => {
  it("nimmt „nicht erschienen“ zurück, wenn sie bis 24 Stunden danach schreibt, dass Zoom nicht ging", async () => {
    const { applyMail } = await import("./signals.ts");
    const { classify, senderGroup } = await import("@crm/parsers");
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 5 * 86_400_000) }, { name: "Britta Beispiel", email: "britta@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    const end = new Date(Date.now() - 5 * 3600_000);
    await db.insert(schema.bookings).values({ calendlyUri: "z1", kind: "kennenlernen", startAt: new Date(end.getTime() - 1800_000), endAt: end, status: "gebucht", dealId: deal.id, meetingId: "901", inviteeEmailNorm: "britta@example.org", attendance: "nicht_erschienen", seenPast: true });
    const { moveDeal } = await import("./rules.ts");
    await moveDeal(s, (await dealById(s, deal.id))!, STAGE.nicht_erschienen, "zoom", { addFlags: ["nicht erschienen"], signal: "nicht_erschienen" });
    const m = { messageId: "<z@x>", date: new Date(), from: "britta@example.org", to: ["info@team.example.test"], cc: [], subject: "Zoom Termin hat nicht funktioniert", text: "Guten Tag, ich hatte heute einen Kennenlerntermin auf Zoom. Leider hat der Zoom Termin nicht funktioniert.", attachments: [], auth: { group: senderGroup("britta@example.org"), trusted: true, via: "dmarc" as const } };
    await applyMail({ ...s, at: m.date }, m, classify(m), { calendlyApiActive: true });
    expect((await dealById(s, deal.id))!).toMatchObject({ actualPos: STAGE.gefuehrt, flags: [] });
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.calendlyUri, "z1"));
    expect(b!.attendance).toBe("unbekannt");
  });
});

describe("Zoom: Beitrittsmail", () => {
  const joinMail = async (meetingId: string) => {
    const { applyMail } = await import("./signals.ts");
    const { classify, senderGroup } = await import("@crm/parsers");
    const from = "no-reply@zoom.us";
    const m = { messageId: `<j${meetingId}@zoom>`, date: new Date(), from, to: ["info@team.example.test"], cc: [], subject: "AB ist dem Meeting beigetreten", text: `Meeting-ID\n${meetingId.replace(/(\d{3})(\d{4})(\d{4})/, "$1 $2 $3")}`, attachments: [], auth: { group: senderGroup(from), trusted: true, via: "dmarc" as const } };
    return applyMail({ ...s, at: m.date }, m, classify(m), { calendlyApiActive: true });
  };
  const mk = async (email: string, meetingId: string, extra: Partial<typeof schema.bookings.$inferInsert> = {}) => {
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 5 * 86_400_000) }, { name: email, email, stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    const start = new Date(Date.now() - 10 * 60_000);
    await db.insert(schema.bookings).values({ calendlyUri: `j-${meetingId}`, kind: "kennenlernen", startAt: start, endAt: new Date(start.getTime() + 1800_000), status: "gebucht", dealId: deal.id, meetingId, inviteeEmailNorm: email, ...extra });
    return deal.id;
  };
  const att = async (meetingId: string) => (await db.select().from(schema.bookings).where(eq(schema.bookings.meetingId, meetingId)))[0]!.attendance;

  it("zählt sofort als erschienen, auch wenn Zoom das Meeting danach nicht findet", async () => {
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
    const id = await mk("gast@example.org", "81234567890");
    await joinMail("81234567890");
    expect(await att("81234567890")).toBe("erschienen");
    expect((await dealById(s, id))!.actualPos).toBe(STAGE.gefuehrt);
    // Zoom prüft ein schon bestätigtes Gespräch nicht mehr (kein „unbekannt“ nach 404)
    const seen = stubZoom({});
    await syncZoom(s, { windowMs: 86_400_000 });
    expect(seen.some((x) => x.includes("81234567890"))).toBe(false);
    expect(await att("81234567890")).toBe("erschienen");
  });

  it("hebt ein früheres „nicht erschienen“ auf und holt die Karte aus „Nicht erschienen“ (oder Nachfassen) zurück", async () => {
    const id = await mk("spaet@example.org", "81200001111", { attendance: "nicht_erschienen" });
    const alt = await mk("alt@example.org", "81200002222", { attendance: "nicht_erschienen" });
    const { moveDeal } = await import("./rules.ts");
    await moveDeal(s, (await dealById(s, id))!, STAGE.nicht_erschienen, "zoom", { addFlags: ["nicht erschienen"], signal: "nicht_erschienen" });
    // von früher (vor der Spalte „Nicht erschienen“): Markierung in „Nachfassen“
    await moveDeal(s, (await dealById(s, alt))!, STAGE.nachfassen, "zoom", { addFlags: ["nicht erschienen"], signal: "nicht_erschienen" });
    await joinMail("81200001111");
    await joinMail("81200002222");
    expect(await att("81200001111")).toBe("erschienen");
    expect((await dealById(s, id))!).toMatchObject({ actualPos: STAGE.gefuehrt, flags: [] });
    expect((await dealById(s, alt))!).toMatchObject({ actualPos: STAGE.gefuehrt, flags: [] });
  });

  it("lässt ein Coaching unverändert (nur Kennenlerngespräche)", async () => {
    const id = await mk("coach@example.org", "81299998888", { kind: "coaching" });
    await joinMail("81299998888");
    expect(await att("81299998888")).toBeNull();
    expect((await dealById(s, id))!.actualPos).toBe(STAGE.gefuehrt);
  });
});

describe("Zoom: Mail erst nach Beginn", () => {
  it("bleibt „nicht erschienen“, wenn sie erst nach Beginn schreibt, sie möchte einen neuen Termin", async () => {
    await updateSection(db, s.fieldKey, adminId, "zoom", { enabled: true, accountId: "acc", clientId: "cid" }, { clientSecret: "sec" });
    const deal = await createDeal({ ...s, at: new Date(Date.now() - 5 * 86_400_000) }, { name: "Sarah Beispiel", email: "sarah@example.org", stagePos: STAGE.gebucht, source: "calendly" }, "calendly");
    const end = new Date(Date.now() - 3 * 3600_000);
    const start = new Date(end.getTime() - 30 * 60_000);
    await db.insert(schema.bookings).values({ calendlyUri: "late", kind: "kennenlernen", startAt: start, endAt: end, status: "gebucht", dealId: deal.id, meetingId: "990", inviteeEmailNorm: "sarah@example.org" });
    await db.insert(schema.events).values({ dealId: deal.id, kind: "mail_eingegangen", actorSystem: "postfach", details: { anhang: false, termin: "verschieben" }, createdAt: new Date(start.getTime() + 10 * 60_000) });
    stubZoom({ "990": [{ id: "H1", name: "Alex Demo" }] });
    await syncZoom(s);
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.calendlyUri, "late"));
    expect(b!.attendance).toBe("nicht_erschienen");
  });
});
