/**
 * Probelauf und Übernahme über die Kommandozeile.
 *
 * Probelauf: liest Quellen mit den echten Zugängen (nur lesend) und optional eine Übernahme aus der
 * Standardeingabe, alles in EINER Datenbank-Transaktion, die am Ende immer zurückgerollt wird. Erneuerte
 * Bexio-Tokens werden ausserhalb gespeichert (tokenDb), sonst ginge die Verbindung verloren. Ausgegeben werden
 * nur Zählungen. Für die Dauer des Laufs hält er die Sperren der betroffenen Quellen, damit der Abgleich im
 * Server nicht gleichzeitig dieselben Mails verarbeitet.
 */
import { sql } from "drizzle-orm";
import type { Services } from "../ops/types.ts";
import type { Db } from "../db.ts";
import { readSection, readValues } from "../settings/store.ts";
import { syncMailbox } from "./mail.ts";
import { syncCalendly } from "./calendly.ts";
import { syncBexio } from "./bexio.ts";
import { applyImport, importReport, readImport } from "./importer.ts";
import { acquireLease, acquireLeases, renewAll, type Lease } from "./state.ts";

type Base = Pick<Services, "db" | "fieldKey" | "broadcaster">;

export type ProbeSource = "postfach" | "calendly" | "bexio";
/** Reihenfolge im Probelauf über alle Quellen. */
export const ALL_SOURCES: ProbeSource[] = ["postfach", "calendly", "bexio"];
/** Höchstens so viele Durchgänge durch das Postfach (je 200 Mails pro Ordner). */
const MAX_MAILBOX_ROUNDS = 100;

export interface ProbeOptions {
  sources: ProbeSource[];
  /** Mails als JSON Lines (Übernahme aus Thunderbird), vor den Quellen eingespielt. */
  importInput?: AsyncIterable<Buffer | string> | undefined;
  /** Wohin erneuerte Bexio-Tokens geschrieben werden (im Betrieb: die Datenbank ausserhalb der Transaktion). */
  tokenDb?: Db | undefined;
  /** Kennung für die Sperren. */
  owner: string;
  log: (line: string) => void;
}

class Verwerfen extends Error {}

async function rows(db: Db, query: string): Promise<Record<string, unknown>[]> {
  const res = (await db.execute(sql.raw(query))) as unknown;
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
}

async function line(db: Db, title: string, query: string): Promise<string> {
  const r = await rows(db, query);
  return `${title}: ${r.map((x) => Object.values(x).join(" ")).join(" | ") || "–"}`;
}

const COLUMNS = "select s.position || ' ' || s.name, count(*) from deals d join stages s on s.id = d.stage_id group by s.position, s.name order by s.position";

/** Zählungen über den Stand der Datenbank (keine Inhalte: nur Spalten, Typen, Gründe, Zustände). */
export async function summary(db: Db): Promise<string[]> {
  return [
    await line(db, "Karten je Spalte", COLUMNS),
    await line(db, "Karten je Herkunft", "select source, count(*) from deals group by source order by 2 desc"),
    await line(db, "Karten je Spalte und Herkunft", "select s.position || ' ' || s.name || ' / ' || d.source, count(*) from deals d join stages s on s.id = d.stage_id group by s.position, s.name, d.source order by s.position, 2 desc"),
    await line(
      db,
      "Karten je Spalte und Quelle der letzten Bewegung",
      "select s.position || ' ' || s.name || ' / ' || coalesce(e.actor_system, case when e.actor_user is not null then 'von Hand' else 'unbekannt' end), count(*) from deals d join stages s on s.id = d.stage_id left join lateral (select actor_system, actor_user from events where deal_id = d.id and to_stage is not null order by id desc limit 1) e on true group by 1 order by 1",
    ),
    await line(db, "Markierungen", "select f, count(*) from deals, unnest(flags) f group by f order by 2 desc"),
    await line(db, "Offene Karten je Spalte und Monat seit", "select s.position || ' ' || to_char(d.stage_since, 'YYYY-MM'), count(*) from deals d join stages s on s.id = d.stage_id where s.kind = 'open' group by s.position, 1 order by 1"),
    await line(db, "Abgeschlossen je Monat (Bezahlt/Verloren)", "select s.position || ' ' || to_char(d.closed_at, 'YYYY-MM'), count(*) from deals d join stages s on s.id = d.stage_id where d.closed_at is not null group by s.position, 1 order by 1"),
    await line(db, "Personen: gesamt, mit weiteren Adressen, Name nur ein Wort", "select (select count(*) from contacts) || ' / ' || (select count(distinct contact_id) from contact_emails) || ' / ' || (select count(*) from contacts where name !~ '[[:alpha:]][^[:alpha:]]+[[:alpha:]]')"),
    await line(db, "Personen mit mehreren Karten", "select n || ' Karten', count(*) from (select contact_id, count(*) n from deals group by 1 having count(*) > 1) x group by n order by n"),
    await line(db, "Mails je Ordner", "select folder, count(*) from emails group by 1 order by 2 desc"),
    await line(db, "Mails je Typ und Status", "select kind || '/' || status, count(*) from emails group by 1 order by 2 desc"),
    await line(db, "Absenderprüfung", "select sender_check, count(*) from emails where sender_check is not null group by 1 order by 2 desc"),
    await line(db, "Eigene Absender nicht bestätigt, je Typ", "select kind, count(*) from emails where sender_check = 'eigen:ungeprueft' group by 1 order by 2 desc"),
    await line(db, "Termine", "select kind || '/' || status, count(*) from bookings group by 1 order by 2 desc"),
    await line(db, "Rechnungen je Status", "select status, count(*) from invoices group by 1 order by 2 desc"),
    await line(db, "Rechnungen zugeordnet über", "select coalesce(match_via, 'nicht zugeordnet'), count(*) from invoices group by 1 order by 2 desc"),
    await line(db, "Eingangskorb (offen)", "select reason, count(*) from inbox_items where status = 'offen' group by 1 order by 2 desc"),
  ];
}

/** Calendly-Mails übergehen, wenn die Schnittstelle massgeblich ist: im Probelauf, sobald er Calendly mitliest. */
async function calendlyActive(base: Base, sources: ProbeSource[]): Promise<boolean> {
  const { values, secrets } = await readSection(base.db, base.fieldKey, "calendly");
  return (sources.includes("calendly") && Boolean(secrets.token)) || Boolean(values.enabled);
}

export async function probe(base: Base, opts: ProbeOptions): Promise<void> {
  const needed = [...new Set<ProbeSource>([...(opts.importInput ? (["postfach"] as const) : []), ...opts.sources])];
  const { leases, busy } = await acquireLeases(base.db, needed, opts.owner);
  if (busy) throw new Error(`${busy} läuft gerade in einem anderen Prozess; bitte später erneut versuchen`);
  try {
    const calendlyApiActive = await calendlyActive(base, opts.sources);
    // Eingabe lesen und prüfen, bevor die Transaktion beginnt
    const prepared = opts.importInput ? await readImport(opts.importInput) : null;
    await base.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      const s = { ...base, db, tokenDb: opts.tokenDb, lease: renewAll(leases) };
      if (prepared) {
        const t0 = Date.now();
        await applyImport(s, prepared.mails, prepared.stats, { calendlyApiActive });
        for (const l of importReport(prepared.stats)) opts.log(l);
        opts.log(`  in ${Math.round((Date.now() - t0) / 1000)} s; ${await line(db, "Karten je Spalte nach der Übernahme", COLUMNS)}`);
      }
      for (const name of opts.sources) {
        const t0 = Date.now();
        let processed = 0;
        let skipped: string | undefined;
        let failed = 0;
        if (name === "postfach") {
          // Im Probelauf das ganze Postfach, nicht nur die ersten 200 Mails je Ordner
          for (let round = 1; ; round++) {
            const r = await syncMailbox(s, { force: true, calendlyApiActive });
            processed += r.processed;
            skipped = r.skipped;
            if (!r.more || round >= MAX_MAILBOX_ROUNDS) break;
          }
        } else if (name === "calendly") {
          const r = await syncCalendly(s, { force: true });
          processed = r.processed;
          skipped = r.skipped;
        } else {
          const r = await syncBexio(s, { force: true });
          processed = r.processed;
          skipped = r.skipped;
          failed = r.failed ?? 0;
        }
        opts.log(`Probelauf ${name}: ${processed} verarbeitet in ${Math.round((Date.now() - t0) / 1000)} s${skipped ? ` – übersprungen (${skipped})` : ""}${failed ? ` – ${failed} nicht abrufbar (übersprungen)` : ""}`);
        opts.log(`  ${await line(db, `Karten je Spalte nach ${name}`, COLUMNS)}`);
      }
      for (const l of await summary(db)) opts.log(l);
      throw new Verwerfen();
    });
  } catch (err) {
    if (!(err instanceof Verwerfen)) throw err;
    opts.log("Alles verworfen: Es wurden keine Daten gespeichert.");
  } finally {
    await Promise.all(leases.map((l) => l.release().catch(() => {})));
  }
}

/**
 * Übernahme mit Speichern (sync:import ohne --probe): unter der Sperre des Postfachs, in Portionen gespeichert.
 * Ein erneuter Aufruf mit derselben Eingabe überspringt schon Übernommenes.
 */
export async function importMails(base: Base, opts: { input: AsyncIterable<Buffer | string>; owner: string; log: (line: string) => void }): Promise<void> {
  const lease: Lease | null = await acquireLease(base.db, "postfach", opts.owner);
  if (!lease) throw new Error("postfach läuft gerade in einem anderen Prozess; bitte später erneut versuchen");
  try {
    const calendly = await readValues(base.db, "calendly");
    const { mails, stats } = await readImport(opts.input);
    await lease.renew(true);
    await applyImport({ ...base, lease }, mails, stats, { calendlyApiActive: Boolean(calendly.enabled) });
    for (const l of importReport(stats)) opts.log(l);
    for (const l of await summary(base.db)) opts.log(l);
  } finally {
    await lease.release().catch(() => {});
  }
}
