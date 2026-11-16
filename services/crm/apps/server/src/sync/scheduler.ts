/**
 * Startet die Abgleiche in regelmässigen Abständen (Architektur 4.1, 4.9, 4.10):
 * Postfach jede Minute, Calendly alle 2 Minuten, Bexio alle 15 Minuten, Zoom (erschienen?) alle 10 Minuten. Ein Lauf überholt sich nie
 * selbst, auch nicht über Prozesse hinweg (Sperre je Quelle in source_state, auch für die Befehle der
 * Kommandozeile); Ergebnis und Fehler stehen in source_state (Lebenszeichen fürs Dashboard).
 *
 * Dazu stündlich: offene Karten ohne Aktivität nach den eingestellten Fristen nach „Nachfassen“ bzw. „Verloren“
 * (rules.closeStale). Ebenfalls stündlich aufgerufen, läuft aber nur einmal am Tag ab 6 Uhr: die Selbstkontrolle
 * (selfcheck.ts), die Widersprüche zwischen Daten und Spalte im Eingangskorb meldet.
 *
 * Läuft im Server-Prozess, damit Änderungen sofort über den Live-Kanal an alle Browser gehen.
 */
import { inArray } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import { syncMailbox } from "./mail.ts";
import { syncCalendly } from "./calendly.ts";
import { syncBexio } from "./bexio.ts";
import { syncZoom } from "./zoom.ts";
import { acquireLease, leaseOwner, markRun, type Lease } from "./state.ts";
import { closeStale, noShowStillBooked } from "./rules.ts";
import { dailySelfCheck, SELFCHECK } from "./selfcheck.ts";
import { reminderTick, REMINDERS } from "./reminders.ts";
import { readValues } from "../settings/store.ts";

const TIDY_EVERY_MS = 3600_000;

type S = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export const SOURCES = {
  postfach: { every: 60_000, run: syncMailbox },
  calendly: { every: 120_000, run: syncCalendly },
  bexio: { every: 15 * 60_000, run: syncBexio },
  zoom: { every: 10 * 60_000, run: syncZoom },
} as const;

export type SourceName = keyof typeof SOURCES;

const running = new Set<SourceName>();

/** Fehlermeldung ohne Zugangsdaten oder Inhalte. */
function safeMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, "<Adresse>").replace(/Bearer\s+\S+/gi, "Bearer <…>").slice(0, 300);
}

export const BUSY = "läuft bereits";

/** Ein Lauf einer Quelle unter ihrer Sperre. kind: wer läuft (Server oder Kommandozeile), nur für die Kennung der Sperre. */
export async function runSource(s: S, name: SourceName, opts: { kind?: "server" | "cli" } = {}): Promise<{ ok: boolean; processed?: number; skipped?: string; error?: string }> {
  if (running.has(name)) return { ok: false, error: BUSY };
  running.add(name);
  let lease: Lease | null = null;
  try {
    lease = await acquireLease(s.db, name, leaseOwner(opts.kind ?? "server"));
    // Ein anderer Prozess (z. B. ein Befehl auf der Kommandozeile) verarbeitet die Quelle gerade: kein Fehler.
    if (!lease) return { ok: false, error: `${BUSY} (anderer Prozess)` };
    const r = await SOURCES[name].run({ ...s, lease });
    if (r.skipped) return { ok: true, processed: 0, skipped: r.skipped };
    await markRun(s, name, { ok: true });
    return { ok: true, processed: r.processed };
  } catch (err) {
    const error = safeMessage(err);
    await markRun(s, name, { ok: false, error }).catch(() => {});
    return { ok: false, error };
  } finally {
    await lease?.release().catch(() => {});
    running.delete(name);
  }
}

export async function tidyAsOf(s: Pick<Services, "db">, now = Date.now()): Promise<Date> {
  const rows = await s.db.select({ lastOkAt: schema.sourceState.lastOkAt }).from(schema.sourceState).where(inArray(schema.sourceState.source, ["postfach", "calendly"]));
  let asOf = now;
  for (const r of rows) {
    const t = r.lastOkAt?.getTime();
    if (t && t > now - 2 * 86_400_000 && t < asOf) asOf = t;
  }
  return new Date(asOf);
}

/** Offene Karten ohne Aktivität seit der Frist (Einstellungen → Allgemein) nach „Nachfassen“ bzw. „Verloren“. Wirft nie. */
export async function tidyStale(s: S): Promise<number> {
  try {
    const { autoCloseDays, followUpDays, maxFollowUps } = await readValues(s.db, "general");
    const asOf = await tidyAsOf(s);
    return (await noShowStillBooked(s, asOf)) + (await closeStale(s, asOf, autoCloseDays, followUpDays, maxFollowUps));
  } catch (err) {
    console.warn(`Aufräumen: ${safeMessage(err)}`);
    return 0;
  }
}

/** Selbstkontrolle, falls heute noch nicht gelaufen (selfcheck.ts). Wirft nie; ein Fehler steht in source_state. */
export async function selfCheckTick(s: S): Promise<void> {
  try {
    await dailySelfCheck(s, leaseOwner("server"));
  } catch (err) {
    const error = safeMessage(err);
    console.warn(`Selbstkontrolle: ${error}`);
    await markRun(s, SELFCHECK, { ok: false, error }).catch(() => {});
  }
}

/** Automatische Erinnerungen (reminders.ts), stündlich. Wirft nie; ein Fehler steht in source_state. */
export async function remindersTick(s: S): Promise<void> {
  try {
    const r = await reminderTick(s, leaseOwner("server"));
    if (r && (r.sent || r.failed)) console.log(`Erinnerungen: ${r.sent} verschickt, ${r.failed} fehlgeschlagen`);
  } catch (err) {
    const error = safeMessage(err);
    console.warn(`Erinnerungen: ${error}`);
    await markRun(s, REMINDERS, { ok: false, error }).catch(() => {});
  }
}

export function startSync(s: S): () => void {
  const timers: NodeJS.Timeout[] = [];
  for (const name of Object.keys(SOURCES) as SourceName[]) {
    const tick = () => void runSource(s, name);
    setTimeout(tick, 5_000 + Math.random() * 5_000);
    timers.push(setInterval(tick, SOURCES[name].every));
  }
  setTimeout(() => void tidyStale(s), 60_000);
  timers.push(setInterval(() => void tidyStale(s), TIDY_EVERY_MS));
  setTimeout(() => void selfCheckTick(s), 120_000);
  timers.push(setInterval(() => void selfCheckTick(s), TIDY_EVERY_MS));
  setTimeout(() => void remindersTick(s), 180_000);
  timers.push(setInterval(() => void remindersTick(s), TIDY_EVERY_MS));
  return () => timers.forEach(clearInterval);
}
