/**
 * Erschienen oder nicht? (Zoom, nur lesend.) Nach jedem Kennenlerngespräch mit Zoom-Link fragt das Tool bei Zoom,
 * wer im Meeting war (past_meetings/{id} und …/participants). War ausser uns niemand da, gilt die Person als nicht
 * erschienen: Markierung „nicht erschienen“, Karte nach „Nicht erschienen“ (neuen Termin anbieten). War jemand da,
 * wird das Gespräch als geführt verbucht.
 *
 * - Geprüft wird 20 Minuten nach dem Ende, Gespräche der letzten 30 Tage, höchstens 40 je Lauf.
 * - Findet Zoom das Meeting nicht (nie gestartet, gelöscht, anderer Link), wird es bis 3 Tage nach dem Termin
 *   erneut versucht, danach „unbekannt“ (dann gilt wie ohne Zoom: nach dem Ende „geführt“).
 * - Wir selbst: der Host des Meetings (host_id, Adresse oder Name des Hosts), auch wenn er über ein zweites Gerät
 *   ohne Anmeldung dazukommt (gleicher Name).
 * - Calendly wartet bis 3 Stunden nach dem Ende mit „geführt“, solange Zoom noch nicht geprüft hat
 *   (sync/calendly.ts), damit eine Karte bei Nichterscheinen nicht erst nach „geführt“ und dann zurück wandert.
 */
import { and, asc, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import { readSection } from "../settings/store.ts";
import { zoomErrorText, zoomGet, ZoomError } from "../integrations/zoom.ts";
import { applyBooking, cancelIntroByMail } from "./signals.ts";
import type { LeaseRenewer } from "./state.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { lease?: LeaseRenewer | undefined; at?: Date | undefined };

export const CHECK_AFTER_MS = 20 * 60_000;
/** „Nicht erschienen“ erst so lange nach dem Ende: Bis dann kann ihre Mail ankommen (Absage, „komme nicht rein“). */
export const NO_SHOW_AFTER_MS = 2 * 3600_000;
/** Solange wartet Calendly mit „geführt“ auf das Ergebnis von Zoom. */
export const WAIT_FOR_ZOOM_MS = 3 * 3600_000;
const WINDOW_MS = 30 * 86_400_000;
const GIVE_UP_MS = 3 * 86_400_000;
const RETRY_MS = 2 * 3600_000;
const PER_RUN = 40;

interface PastMeeting {
  host_id?: string;
  user_email?: string;
  user_name?: string;
  start_time?: string;
}

interface Participant {
  id?: string;
  user_id?: string;
  name?: string;
  user_email?: string;
  join_time?: string;
}

/** Ist Zoom eingeschaltet und eingerichtet? */
export async function zoomActive(s: Pick<Services, "db" | "fieldKey">): Promise<boolean> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "zoom");
  return Boolean(values.enabled && values.accountId && values.clientId && secrets.clientSecret);
}

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

/** Teilnehmende ausser dem Host (über Kennung, Adresse oder gleichen Namen). */
export function guestsOf(meeting: PastMeeting, participants: Participant[]): Participant[] {
  const hostId = norm(meeting.host_id);
  const hostEmail = norm(meeting.user_email);
  const hostName = norm(meeting.user_name);
  return participants.filter((p) => {
    if (hostId && (norm(p.id) === hostId || norm(p.user_id) === hostId)) return false;
    if (hostEmail && norm(p.user_email) === hostEmail) return false;
    if (hostName && norm(p.name) === hostName) return false;
    return true;
  });
}

/**
 * Was sie rund um ein Kennenlerngespräch per Mail geschrieben hat (aus dem Verlauf, events.details.termin): Zoom-
 * Problem von 2 Stunden vor Beginn bis 2 Stunden nach dem Ende; Absage oder Verschieben von 7 Tagen vorher bis vor Beginn (danach ist es Nichterscheinen).
 */
async function introMailNote(s: S, booking: typeof schema.bookings.$inferSelect): Promise<"technik" | "absage" | "verschieben" | null> {
  if (!booking.dealId) return null;
  const end = booking.endAt ?? booking.startAt;
  const rows = await s.db
    .select({ details: schema.events.details, at: schema.events.createdAt })
    .from(schema.events)
    .where(
      and(
        eq(schema.events.dealId, booking.dealId),
        eq(schema.events.kind, "mail_eingegangen"),
        gt(schema.events.createdAt, new Date(booking.startAt.getTime() - 7 * 86_400_000)),
        lt(schema.events.createdAt, new Date(end.getTime() + NO_SHOW_AFTER_MS)),
      ),
    );
  const notes = rows.map((r) => ({ at: r.at.getTime(), note: (r.details as { termin?: string }).termin }));
  if (notes.some((n) => n.note === "technik" && n.at >= booking.startAt.getTime() - 2 * 3600_000)) return "technik";
  const before = notes.filter((n) => n.at < booking.startAt.getTime()); // Absage zählt nur vor Beginn; danach ist es Nichterscheinen
  if (before.some((n) => n.note === "verschieben")) return "verschieben";
  if (before.some((n) => n.note === "absage")) return "absage";
  return null;
}

/**
 * Ist dies das letzte (nicht abgesagte) Kennenlerngespräch der Karte? Nur dann wirkt das Ergebnis auf die Karte; bei
 * älteren Gesprächen (z. B. beim Nachholen aller Gespräche) wird es nur vermerkt.
 */
async function isLatestIntro(s: S, booking: typeof schema.bookings.$inferSelect): Promise<boolean> {
  if (!booking.dealId) return false;
  const b = schema.bookings;
  const [later] = await s.db
    .select({ id: b.id })
    .from(b)
    .where(and(eq(b.dealId, booking.dealId), eq(b.kind, "kennenlernen"), sql`${b.status} <> 'abgesagt'`, gt(b.startAt, booking.startAt)))
    .limit(1);
  return !later;
}

/**
 * opts.windowMs: wie weit zurück (üblich 30 Tage; zoom:scan nimmt alles seit dem Stichtag), opts.perRun: höchstens
 * so viele Gespräche je Lauf. Ergebnis: verarbeitet (Teilnahme bekannt), geprüft (inkl. bei Zoom nicht gefunden).
 */
export async function syncZoom(s: S, opts: { force?: boolean; windowMs?: number; perRun?: number } = {}): Promise<{ processed: number; checked?: number; skipped?: string }> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "zoom");
  if (!values.enabled && !opts.force) return { processed: 0, skipped: "ausgeschaltet" };
  if (!values.accountId || !values.clientId || !secrets.clientSecret) return { processed: 0, skipped: "unvollständig" };
  const now = Date.now();
  const b = schema.bookings;
  const due = await s.db
    .select()
    .from(b)
    .where(
      and(
        eq(b.kind, "kennenlernen"),
        eq(b.status, "gebucht"),
        isNotNull(b.meetingId),
        isNull(b.attendance),
        lt(b.endAt, new Date(now - CHECK_AFTER_MS)),
        gt(b.endAt, new Date(now - (opts.windowMs ?? WINDOW_MS))),
        or(isNull(b.attendanceCheckedAt), lt(b.attendanceCheckedAt, new Date(now - RETRY_MS))),
      ),
    )
    .orderBy(asc(b.endAt))
    .limit(opts.perRun ?? PER_RUN);

  let processed = 0;
  for (const booking of due) {
    await s.lease?.renew();
    const id = encodeURIComponent(booking.meetingId!);
    const meeting = await zoomGet<PastMeeting>(s.db, s.fieldKey, `/past_meetings/${id}`);
    const parts = meeting.data ? await zoomGet<{ participants?: Participant[] }>(s.db, s.fieldKey, `/past_meetings/${id}/participants?page_size=300`) : null;
    if (!meeting.data || !parts?.data) {
      const res = parts ?? meeting;
      // Nicht gefunden: nie gestartet oder nicht mehr vorhanden. Später erneut, nach 3 Tagen „unbekannt“.
      if (res.status === 404) {
        const giveUp = (booking.endAt?.getTime() ?? now) < now - GIVE_UP_MS;
        await s.db.update(b).set({ attendanceCheckedAt: new Date(), ...(giveUp ? { attendance: "unbekannt" as const } : {}) }).where(eq(b.id, booking.id));
        continue;
      }
      // Anmeldung oder Berechtigung: der ganze Lauf scheitert (steht im Abgleich-Status)
      throw new ZoomError(zoomErrorText(res));
    }
    const guests = guestsOf(meeting.data, parts.data.participants ?? []);
    const attended = guests.length > 0;
    // Niemand ausser uns: vor dem Entscheid ihre Mails rund um den Termin ansehen
    if (!attended && booking.kind === "kennenlernen") {
      const endMs = booking.endAt?.getTime() ?? now;
      if (endMs > now - NO_SHOW_AFTER_MS) {
        // Noch warten: erneut geprüft, sobald die 2 Stunden um sind (attendance_checked_at + RETRY_MS)
        await s.db.update(b).set({ attendanceCheckedAt: new Date(endMs + NO_SHOW_AFTER_MS - RETRY_MS) }).where(eq(b.id, booking.id));
        continue;
      }
      const note = await introMailNote(s, booking);
      if (note === "technik") {
        // „Komme nicht ins Meeting“, „bitte anrufen“: kein Nichterscheinen; zählt wie ohne Zoom (nach dem Ende „geführt“)
        await s.db.update(b).set({ attendance: "unbekannt", attendanceCheckedAt: new Date() }).where(eq(b.id, booking.id));
        processed++;
        continue;
      }
      if (note === "absage" || note === "verschieben") {
        const deal = booking.dealId ? await (await import("./rules.ts")).dealById(s, booking.dealId) : null;
        if (deal) await cancelIntroByMail({ ...s, at: booking.startAt }, deal, booking.id, note, "zoom");
        else await s.db.update(b).set({ attendance: "abgesagt", attendanceCheckedAt: new Date(), seenPast: true }).where(eq(b.id, booking.id));
        processed++;
        continue;
      }
    }
    await s.db.update(b).set({ attendance: attended ? "erschienen" : "nicht_erschienen", attendanceCheckedAt: new Date(), seenPast: true }).where(eq(b.id, booking.id));
    const firstJoin = guests.map((g) => (g.join_time ? new Date(g.join_time) : null)).filter((d): d is Date => d !== null && !Number.isNaN(d.getTime())).sort((x, y) => x.getTime() - y.getTime())[0];
    // Älteres Gespräch einer Karte, die danach ein weiteres Kennenlerngespräch hatte: nur vermerken (steht im
    // Verlauf), Karte und Markierungen bleiben – „nicht erschienen“ wäre überholt
    if (!(await isLatestIntro(s, booking))) {
      processed++;
      continue;
    }
    if (attended) {
      await applyBooking({ ...s, at: booking.endAt ?? firstJoin ?? booking.startAt }, { event: "kennenlernen", action: "vorbei", email: booking.inviteeEmailNorm, name: null, dealId: booking.dealId }, "zoom");
    } else {
      await applyBooking({ ...s, at: booking.endAt ?? booking.startAt }, { event: "kennenlernen", action: "nicht_erschienen", email: booking.inviteeEmailNorm, name: null, dealId: booking.dealId }, "zoom");
    }
    processed++;
  }
  return { processed, checked: due.length };
}
