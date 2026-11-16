/**
 * Einmal alle vergangenen Kennenlerngespräche seit dem Stichtag bei Zoom prüfen (zoom:scan), nicht nur die letzten
 * 30 Tage wie der laufende Abgleich. Nur lesend bei Zoom (sync/zoom.ts). Unter der Sperre der Quelle „zoom“, in
 * einer Transaktion; --probe rollt am Ende zurück. Ein Ergebnis wirkt auf eine Karte nur, wenn es ihr letztes
 * Kennenlerngespräch war; ältere Gespräche werden nur vermerkt (Verlauf). Ausgegeben werden nur
 * Zählungen und die Karten, die sich bewegen (Name, Spalte).
 */
import { sql } from "drizzle-orm";
import type { Services } from "../ops/types.ts";
import type { Db } from "../db.ts";
import { SYNC_SINCE } from "./rules.ts";
import { acquireLease } from "./state.ts";
import { syncZoom } from "./zoom.ts";

type Base = Pick<Services, "db" | "fieldKey" | "broadcaster">;

class Verwerfen extends Error {}

async function rows(db: Db, query: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
  const res = (await db.execute(query)) as unknown;
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Record<string, unknown>[];
}

const STATE = sql`SELECT d.id, c.name, s.name AS stage, array_to_string(d.flags, ', ') AS flags FROM deals d JOIN contacts c ON c.id = d.contact_id JOIN stages s ON s.id = d.stage_id`;

export async function scanZoom(base: Base, opts: { probe: boolean; owner: string; log: (line: string) => void }): Promise<void> {
  const lease = await acquireLease(base.db, "zoom", opts.owner);
  if (!lease) throw new Error("zoom läuft gerade in einem anderen Prozess; bitte später erneut versuchen");
  try {
    await base.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      const s = { ...base, db, lease };
      const before = new Map((await rows(db, STATE)).map((r) => [String(r.id), r]));
      const windowMs = Date.now() - SYNC_SINCE.getTime() + 86_400_000;
      let processed = 0;
      for (let round = 0; round < 50; round++) {
        const r = await syncZoom(s, { force: true, windowMs, perRun: 100 });
        if (r.skipped) throw new Error(`Zoom übersprungen (${r.skipped})`);
        processed += r.processed;
        if (!r.checked) break;
      }
      const counts = await rows(
        db,
        sql`SELECT coalesce(attendance, 'noch offen') AS a, count(*) AS n FROM bookings WHERE kind = 'kennenlernen' AND status = 'gebucht' AND meeting_id IS NOT NULL AND end_at < now() GROUP BY 1 ORDER BY 2 DESC`,
      );
      opts.log(`Geprüft: ${processed} Kennenlerngespräche mit bekanntem Ergebnis`);
      opts.log(`Alle vergangenen Kennenlerngespräche (gebucht, mit Zoom-Link): ${counts.map((c) => `${c.a} ${c.n}`).join(" | ")}`);
      const after = await rows(db, STATE);
      const changed = after.filter((r) => {
        const b = before.get(String(r.id));
        return b && (b.stage !== r.stage || b.flags !== r.flags);
      });
      opts.log(`Karten verändert: ${changed.length}`);
      for (const r of changed) {
        const b = before.get(String(r.id))!;
        opts.log(`  ${String(r.name)}: ${b.stage === r.stage ? String(r.stage) : `${String(b.stage)} → ${String(r.stage)}`}${r.flags ? ` (${String(r.flags)})` : ""}`);
      }
      if (opts.probe) throw new Verwerfen();
    });
    opts.log("Gespeichert.");
  } catch (err) {
    if (!(err instanceof Verwerfen)) throw err;
    opts.log("Probelauf: alles verworfen, nichts gespeichert.");
  } finally {
    await lease.release().catch(() => {});
  }
}
