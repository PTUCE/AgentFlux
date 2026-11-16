/**
 * Zoom, nur lesend: Zugangs-Token über Server-to-Server OAuth (oauth.ts, einziger POST an den Token-Endpunkt),
 * Daten nur mit GET über die Lese-Funktion (readonly.ts). Gebraucht wird nur: Wer war in einem vergangenen
 * Meeting? (past_meetings/{id} und past_meetings/{id}/participants).
 */
import { and, desc, eq, isNotNull, lt } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import { readSection } from "../settings/store.ts";
import { getJson, type GetResult } from "./readonly.ts";
import { zoomTokenRequest } from "./oauth.ts";

export const ZOOM_API = "https://api.zoom.us/v2";
/** Berechtigungen, die die Zoom-App braucht (nur lesend): erschienen oder nicht. */
export const ZOOM_SCOPES = ["meeting:read:past_meeting:admin", "meeting:read:list_past_participants:admin"];
/**
 * Weitere lesende Berechtigungen für spätere Funktionen (Namen aus der Zoom-Dokumentation „Granular scopes“).
 * Das Tool ruft die zugehörigen Endpunkte erst auf, wenn eine Funktion sie braucht; alle nur GET.
 */
export const ZOOM_EXTRA_SCOPES = [
  "meeting:read:list_past_instances:admin", // Coachings im persönlichen Raum (dieselbe Meeting-ID mehrfach): je Termin
  "report:read:list_meeting_participants:admin", // Teilnahmebericht mit Dauer, auch für ältere Gespräche
  "report:read:meeting:admin", // Bericht zum Meeting (Dauer, Anzahl Teilnehmende)
  "report:read:user:admin", // Bericht aller Meetings, auch direkt in Zoom gestartete (Zoom: nur die letzten 6 Monate)
  "meeting:read:meeting:admin", // geplantes Meeting prüfen (noch vorhanden, Zeit geändert)
  "meeting:read:list_meetings:admin", // direkt in Zoom geplante Termine (ohne Calendly)
  "user:read:user:admin", // eigenes Zoom-Konto erkennen (Host), Name im Verbindungstest
  "meeting:read:summary:admin", // Zusammenfassung des Zoom AI Companion zu einem Gespräch
  "meeting:read:list_summaries:admin", // Liste dieser Zusammenfassungen
  "cloud_recording:read:meeting_transcript:admin", // Transkript eines aufgezeichneten Gesprächs
  "cloud_recording:read:list_user_recordings:admin", // Liste der Cloud-Aufzeichnungen
  "cloud_recording:read:list_recording_files:admin", // Aufzeichnung eines Meetings
];

export class ZoomError extends Error {}

/** Token im Speicher des Prozesses (gültig rund eine Stunde); nie in der Datenbank, nie im Protokoll. */
let cached: { key: string; token: string; until: number; scopes: string[] } | null = null;

async function tokenInfo(db: Db, fieldKey: CryptoKey, fresh = false): Promise<{ token: string; scopes: string[] }> {
  const { values, secrets } = await readSection(db, fieldKey, "zoom");
  if (!values.accountId || !values.clientId || !secrets.clientSecret) throw new ZoomError("Zoom ist nicht eingerichtet.");
  const key = `${values.accountId}:${values.clientId}`;
  if (!fresh && cached && cached.key === key && cached.until > Date.now() + 60_000) return cached;
  const t = await zoomTokenRequest(values.accountId, values.clientId, secrets.clientSecret);
  // Zoom nennt im Token die erteilten Berechtigungen (durch Leerzeichen getrennt)
  const scopes = (t.scope ?? "").split(/\s+/).filter(Boolean);
  cached = { key, token: t.access_token, until: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 120) * 1000, scopes };
  return cached;
}

async function token(db: Db, fieldKey: CryptoKey): Promise<string> {
  return (await tokenInfo(db, fieldKey)).token;
}

/** Für Tests: Token-Speicher leeren. */
export function resetZoomToken() {
  cached = null;
}

export async function zoomGet<T>(db: Db, fieldKey: CryptoKey, path: string): Promise<GetResult<T>> {
  if (!path.startsWith("/")) throw new ZoomError("Ungültiger Pfad");
  return getJson<T>(`${ZOOM_API}${path}`, await token(db, fieldKey));
}

/** Fehlermeldung von Zoom in verständlichem Deutsch (fehlende Berechtigung, abgelehntes Token). */
export function zoomErrorText(res: GetResult<unknown>): string {
  const e = res.error as { code?: number; message?: string } | null | undefined;
  if (e?.code === 4711 || /scope/i.test(e?.message ?? "")) return `Der Zoom-App fehlen Berechtigungen. Nötig (nur lesend): ${ZOOM_SCOPES.join(", ")}.`;
  if (res.status === 401) return "Zoom lehnt das Zugangs-Token ab.";
  return `Zoom antwortet mit Fehler ${res.status}${e?.code ? ` (Code ${e.code})` : ""}.`;
}

/** Welche der nötigen und weiteren Berechtigungen fehlen (laut Token). */
export function scopeReport(granted: string[]): { missing: string[]; missingExtra: string[] } {
  const has = new Set(granted);
  return { missing: ZOOM_SCOPES.filter((s) => !has.has(s)), missingExtra: ZOOM_EXTRA_SCOPES.filter((s) => !has.has(s)) };
}

/**
 * Verbindungstest: Anmeldung, erteilte Berechtigungen (fehlt eine nötige: Fehler; fehlen weitere: Hinweis) und –
 * falls es schon ein vergangenes Kennenlerngespräch gibt – Lesen der Teilnehmenden.
 */
export async function zoomCheck(db: Db, fieldKey: CryptoKey): Promise<string> {
  const { scopes } = await tokenInfo(db, fieldKey, true);
  const { missing, missingExtra } = scopes.length ? scopeReport(scopes) : { missing: [], missingExtra: [] };
  if (missing.length) throw new ZoomError(`Der Zoom-App fehlen nötige Berechtigungen: ${missing.join(", ")}.`);
  const extraNote = !scopes.length
    ? ""
    : missingExtra.length
      ? ` Weitere Berechtigungen: ${ZOOM_EXTRA_SCOPES.length - missingExtra.length} von ${ZOOM_EXTRA_SCOPES.length}; es fehlen ${missingExtra.join(", ")}.`
      : ` Alle ${ZOOM_EXTRA_SCOPES.length} weiteren Berechtigungen sind erteilt.`;
  return (await checkParticipants(db, fieldKey)) + extraNote;
}

async function checkParticipants(db: Db, fieldKey: CryptoKey): Promise<string> {
  const [b] = await db
    .select({ meetingId: schema.bookings.meetingId })
    .from(schema.bookings)
    .where(and(eq(schema.bookings.kind, "kennenlernen"), isNotNull(schema.bookings.meetingId), lt(schema.bookings.endAt, new Date(Date.now() - 3600_000))))
    .orderBy(desc(schema.bookings.startAt))
    .limit(1);
  if (!b?.meetingId) return "Anmeldung bei Zoom ok. Die Teilnehmenden werden nach dem nächsten Kennenlerngespräch geprüft.";
  const res = await zoomGet<{ participants?: unknown[] }>(db, fieldKey, `/past_meetings/${encodeURIComponent(b.meetingId)}/participants?page_size=300`);
  if (res.data) return "Verbunden: Zoom liefert die Teilnehmenden vergangener Meetings.";
  if (res.status === 404) return "Anmeldung bei Zoom ok. Das letzte Kennenlerngespräch ist bei Zoom nicht (mehr) zu finden; geprüft werden die nächsten.";
  throw new ZoomError(zoomErrorText(res));
}
