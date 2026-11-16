/**
 * Abgleich mit Calendly, nur lesend über die Lese-Funktion (GET).
 * Termine der Arten Kennenlerngespräch und Coaching; Buchung, Absage, Verschiebung, nicht erschienen.
 * Zeitpunkt jeder Wirkung auf die Karte ist der Zeitpunkt bei Calendly (gebucht am, abgesagt am, Gespräch vorbei),
 * nicht der Moment des Abgleichs.
 */
import { and, eq, lt } from "drizzle-orm";
import { schema } from "@crm/db";
import { normEmail } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { readSection, readValues } from "../settings/store.ts";
import { getJson } from "../integrations/readonly.ts";
import { applyBooking } from "./signals.ts";
import { catchUpDeadlines, decJson, encJson, SYNC_SINCE } from "./rules.ts";
import { getState, setState, type LeaseRenewer } from "./state.ts";
import { WAIT_FOR_ZOOM_MS, zoomActive } from "./zoom.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { lease?: LeaseRenewer | undefined; at?: Date | undefined };

interface CalEvent {
  uri: string;
  name?: string;
  status?: "active" | "canceled";
  start_time?: string;
  end_time?: string;
  created_at?: string;
  updated_at?: string;
  event_type?: string;
  location?: { join_url?: string; type?: string };
}

interface CalInvitee {
  email?: string;
  name?: string;
  status?: "active" | "canceled";
  rescheduled?: boolean;
  created_at?: string;
  no_show?: { created_at?: string } | null;
  cancellation?: { created_at?: string; canceler_type?: "host" | "invitee" } | null;
}

interface Page<T> {
  collection: T[];
  pagination?: { next_page?: string | null };
}

export function eventKind(name: string | undefined): "kennenlernen" | "coaching" | "andere" {
  if (!name) return "andere";
  if (/Kennenlern|Probecoaching|Erstgespräch/i.test(name)) return "kennenlernen";
  if (/Coaching/i.test(name)) return "coaching";
  return "andere";
}

class CalendlyError extends Error {}

async function get<T>(url: string, token: string): Promise<T> {
  const r = await getJson<T>(url, token);
  if (!r.data) {
    const scopes = (r.error as { required_scopes?: string[] } | null)?.required_scopes;
    throw new CalendlyError(scopes?.length ? `Calendly: Berechtigung fehlt (${scopes.join(", ")})` : `Calendly antwortet mit Fehler ${r.status}`);
  }
  return r.data;
}

const toDate = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Konto und Terminarten (Name je Art). */
async function account(token: string): Promise<{ user: string; types: Map<string, string> }> {
  const me = await get<{ resource: { uri: string } }>("https://api.calendly.com/users/me", token);
  const user = me.resource.uri;
  const types = new Map<string, string>();
  let next: string | null | undefined = `https://api.calendly.com/event_types?user=${encodeURIComponent(user)}&count=100`;
  while (next) {
    const page: Page<{ uri: string; name: string }> = await get(next, token);
    for (const t of page.collection) types.set(t.uri, t.name);
    next = page.pagination?.next_page;
  }
  return { user, types };
}

const eventsUrl = (user: string, min: Date, max: Date) =>
  `https://api.calendly.com/scheduled_events?user=${encodeURIComponent(user)}&min_start_time=${min.toISOString()}&max_start_time=${max.toISOString()}&count=100&sort=start_time:asc`;

function bookingRow(ev: CalEvent, invitee: CalInvitee) {
  return {
    status: (ev.status === "canceled" ? "abgesagt" : invitee.no_show ? "nicht_erschienen" : "gebucht") as "gebucht" | "abgesagt" | "nicht_erschienen",
    startAt: toDate(ev.start_time) ?? new Date(),
    endAt: toDate(ev.end_time),
    inviteeEmailNorm: normEmail(invitee.email),
    meetingId: ev.location?.join_url?.match(/zoom\.us\/j\/(\d{9,})/)?.[1] ?? null,
  };
}

// ---------------------------------------------------------------- Neuaufbau: alle Termine auf der Zeitachse

export interface CalendlyItem {
  ev: CalEvent;
  kind: "kennenlernen" | "coaching";
  invitee: CalInvitee;
}

/** ersetzt: abgesagt, weil verschoben (der neue Termin ist ein eigener Termin); wirkt nicht auf die Karte. */
export type CalendlyAction = "neu" | "abgesagt" | "ersetzt" | "nicht_erschienen" | "vorbei";

/** Alle Termine ab dem Stichtag (bis ein Jahr voraus) mit Teilnehmerin, nur lesend. Für den Neuaufbau. */
export async function fetchCalendlyAll(s: S, onProgress?: () => Promise<void>): Promise<{ user: string; items: CalendlyItem[] }> {
  const { secrets } = await readSection(s.db, s.fieldKey, "calendly");
  if (!secrets.token) throw new CalendlyError("Calendly ist nicht eingerichtet");
  const token = secrets.token;
  const { user, types } = await account(token);
  const items: CalendlyItem[] = [];
  let next: string | null | undefined = eventsUrl(user, SYNC_SINCE, new Date(Date.now() + 365 * 86_400_000));
  while (next) {
    const page: Page<CalEvent> = await get(next, token);
    for (const ev of page.collection) {
      const kind = eventKind((ev.event_type && types.get(ev.event_type)) || ev.name);
      if (kind === "andere") continue;
      await onProgress?.();
      const inv: Page<CalInvitee> = await get(`${ev.uri}/invitees?count=100`, token);
      items.push({ ev, kind, invitee: inv.collection[0] ?? {} });
    }
    next = page.pagination?.next_page;
  }
  return { user, items };
}

/**
 * Schritte eines Termins auf der Zeitachse: gebucht (bei Calendly erstellt), dann abgesagt (verschoben: „ersetzt“,
 * ohne Wirkung auf die Karte), nicht erschienen, oder – beim Kennenlerngespräch – vorbei, sobald das Ende in der
 * Vergangenheit liegt.
 */
export function calendlySteps(item: CalendlyItem, now = Date.now()): { at: Date; action: CalendlyAction }[] {
  const { ev, invitee, kind } = item;
  const start = toDate(ev.start_time);
  const end = toDate(ev.end_time) ?? start;
  const booked = toDate(ev.created_at) ?? toDate(invitee.created_at) ?? start ?? new Date(now);
  const steps: { at: Date; action: CalendlyAction }[] = [{ at: booked, action: "neu" }];
  if (ev.status === "canceled") {
    steps.push({ at: toDate(invitee.cancellation?.created_at) ?? toDate(ev.updated_at) ?? booked, action: invitee.rescheduled ? "ersetzt" : "abgesagt" });
  } else if (invitee.no_show) {
    steps.push({ at: toDate(invitee.no_show.created_at) ?? end ?? booked, action: "nicht_erschienen" });
  } else if (kind === "kennenlernen" && end && end.getTime() < now) {
    steps.push({ at: end, action: "vorbei" });
  }
  return steps.map((st) => ({ ...st, at: st.at.getTime() < booked.getTime() ? booked : st.at }));
}

export async function applyCalendlyStep(s: S, item: CalendlyItem, step: { at: Date; action: CalendlyAction }, dealIds: Map<string, string | null>): Promise<void> {
  const ts = { ...s, at: step.at };
  const email = normEmail(item.invitee.email);
  const name = item.invitee.name ?? null;
  const canceledBy = item.invitee.cancellation?.canceler_type ?? null;
  const uri = item.ev.uri;
  const b = schema.bookings;
  if (step.action === "neu") {
    const deal = await applyBooking(ts, { event: item.kind, action: "neu", email, name, bookingUri: uri }, "calendly");
    const id = crypto.randomUUID();
    const dataEnc = await encJson(s, { updatedAt: item.ev.updated_at, name }, `booking:${id}`);
    await s.db
      .insert(b)
      .values({ id, calendlyUri: uri, kind: item.kind, ...bookingRow(item.ev, item.invitee), status: "gebucht", dealId: deal?.id ?? null, dataEnc, seenPast: false, createdAt: step.at })
      .onConflictDoNothing();
    dealIds.set(uri, deal?.id ?? null);
    return;
  }
  if (step.action === "abgesagt" || step.action === "ersetzt") await s.db.update(b).set({ status: "abgesagt" }).where(eq(b.calendlyUri, uri));
  if (step.action === "nicht_erschienen") await s.db.update(b).set(item.invitee.no_show ? { status: "nicht_erschienen" } : { attendance: "nicht_erschienen", seenPast: true }).where(eq(b.calendlyUri, uri));
  if (step.action === "ersetzt") return;
  const dealId = dealIds.get(uri) ?? null;
  await applyBooking(ts, { event: item.kind, action: step.action, email, name, dealId, canceledBy, bookingUri: uri }, "calendly");
  if (step.action === "vorbei") await s.db.update(b).set({ seenPast: true }).where(eq(b.calendlyUri, uri));
}

// ---------------------------------------------------------------- Laufender Abgleich

export async function syncCalendly(s: S, opts: { force?: boolean } = {}): Promise<{ processed: number; skipped?: string }> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "calendly");
  if (!values.enabled && !opts.force) return { processed: 0, skipped: "ausgeschaltet" };
  if (!secrets.token) return { processed: 0, skipped: "unvollständig" };
  const token = secrets.token;
  const state = (await getState(s, "calendly")) as { userUri?: string; initialDone?: boolean; lastRunAt?: number };
  const { user, types } = await account(token);

  const now = Date.now();
  const deadlines = await readValues(s.db, "general");
  // Erster Lauf: alle Termine ab dem Stichtag. Danach ab drei Tagen vor dem letzten erfolgreichen Lauf (nach einem
  // Ausfall also auch die verpassten Tage) und alles Kommende.
  const since = Math.min(now, state.lastRunAt ?? now) - 3 * 86_400_000;
  const min = state.initialDone ? new Date(Math.max(since, SYNC_SINCE.getTime())) : SYNC_SINCE;
  const max = new Date(now + 365 * 86_400_000);
  let processed = 0;
  let next: string | null | undefined = eventsUrl(user, min, max);
  while (next) {
    const page: Page<CalEvent> = await get(next, token);
    for (const ev of page.collection) {
      await s.lease?.renew();
      const kind = eventKind((ev.event_type && types.get(ev.event_type)) || ev.name);
      if (kind === "andere") continue;
      const [existing] = await s.db.select().from(schema.bookings).where(eq(schema.bookings.calendlyUri, ev.uri));
      const prev = existing ? await decJson<{ updatedAt?: string; name?: string }>(s, existing.dataEnc, `booking:${existing.id}`) : null;
      if (existing && prev?.updatedAt === ev.updated_at) continue;

      const inv: Page<CalInvitee> = await get(`${ev.uri}/invitees?count=100`, token);
      const invitee = inv.collection[0] ?? {};
      const email = normEmail(invitee.email);
      const row = bookingRow(ev, invitee);
      const status = row.status;

      let action: "neu" | "verschoben" | "abgesagt" | "nicht_erschienen" | null = null;
      // Zeitpunkt bei Calendly: gebucht am, abgesagt am, als nicht erschienen markiert am; sonst zuletzt geändert
      let at: Date | null = null;
      let first: Awaited<ReturnType<typeof applyBooking>> = null;
      const name = invitee.name ?? null;
      if (!existing && status !== "gebucht") {
        const bookedAt = toDate(ev.created_at) ?? toDate(invitee.created_at) ?? undefined;
        if (bookedAt) await catchUpDeadlines(s, bookedAt, deadlines);
        first = await applyBooking({ ...s, at: bookedAt }, { event: kind, action: "neu", email, name, bookingUri: ev.uri }, "calendly");
      }
      if (!existing) {
        action = status === "gebucht" ? "neu" : status === "nicht_erschienen" ? "nicht_erschienen" : invitee.rescheduled ? null : "abgesagt";
        at = status === "nicht_erschienen" ? toDate(invitee.no_show?.created_at) : status === "abgesagt" ? toDate(invitee.cancellation?.created_at) : toDate(ev.created_at);
      } else if (existing.status !== status) {
        action = status === "abgesagt" ? (invitee.rescheduled ? null : "abgesagt") : status === "nicht_erschienen" ? "nicht_erschienen" : "neu";
        at = status === "abgesagt" ? toDate(invitee.cancellation?.created_at) : status === "nicht_erschienen" ? toDate(invitee.no_show?.created_at) : null;
      } else if (existing.startAt.getTime() !== row.startAt.getTime() && status === "gebucht") action = "verschoben";
      at = at ?? toDate(ev.updated_at);

      const id = existing?.id ?? crypto.randomUUID();
      const dataEnc = await encJson(s, { updatedAt: ev.updated_at, name: invitee.name ?? null }, `booking:${id}`);
      // Fristen bis zu diesem Zeitpunkt nachholen (wie das stündliche Aufräumen), dann wirken lassen
      if (action && at) await catchUpDeadlines(s, at, deadlines);
      const deal = action
        ? await applyBooking({ ...s, at: at ?? undefined }, { event: kind, action, email, name, dealId: existing?.dealId ?? first?.id ?? null, canceledBy: invitee.cancellation?.canceler_type ?? null, bookingUri: ev.uri }, "calendly")
        : null;
      const dealId = deal?.id ?? first?.id ?? existing?.dealId ?? null;
      if (existing) {
        await s.db.update(schema.bookings).set({ ...row, dealId, dataEnc, updatedAt: new Date() }).where(eq(schema.bookings.id, id));
      } else {
        await s.db.insert(schema.bookings).values({ id, calendlyUri: ev.uri, kind, ...row, dealId, dataEnc, seenPast: false });
      }
      processed++;
    }
    next = page.pagination?.next_page;
  }

  // Kennenlerngespräche, die vorbei und nicht abgesagt sind: „geführt“ (Zeitpunkt: Ende des Gesprächs)
  const past = await s.db
    .select()
    .from(schema.bookings)
    .where(and(eq(schema.bookings.kind, "kennenlernen"), eq(schema.bookings.status, "gebucht"), eq(schema.bookings.seenPast, false), lt(schema.bookings.endAt, new Date())));
  // Mit Zoom: bis 3 Stunden nach dem Ende auf das Ergebnis warten (erschienen oder nicht), sync/zoom.ts
  const waitForZoom = past.some((b) => b.meetingId) ? await zoomActive(s) : false;
  for (const b of past) {
    if (waitForZoom && b.meetingId && b.attendance === null && (b.endAt?.getTime() ?? 0) > Date.now() - WAIT_FOR_ZOOM_MS) continue;
    if (b.endAt) await catchUpDeadlines(s, b.endAt, deadlines);
    await applyBooking({ ...s, at: b.endAt ?? undefined }, { event: "kennenlernen", action: "vorbei", email: b.inviteeEmailNorm, name: null, dealId: b.dealId }, "calendly");
    await s.db.update(schema.bookings).set({ seenPast: true }).where(eq(schema.bookings.id, b.id));
  }

  await setState(s, "calendly", { userUri: user, initialDone: true, lastRunAt: now });
  return { processed };
}
