/**
 * Vorschläge im Eingangskorb: Karten, die vom Namen her passen könnten. Nur Vorschläge –
 * zugeordnet wird nie automatisch über den Namen, sondern erst mit einem Klick (4.4).
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Services } from "../ops/types.ts";
import { STAGE } from "./rules.ts";

type S = Pick<Services, "db">;

export interface Suggestion {
  dealId: string;
  name: string;
  /** Name der Spalte. */
  stage: string;
  reason: string;
}

export interface SuggestItem {
  source: string;
  reason: string;
  data: { contactName?: string; issuedAt?: string | null; toNames?: string[]; fromName?: string | null };
}

const MAX = 3;
const ZUSAGE_WINDOW_DAYS = 30;
const DAY = 86_400_000;

/** Namensteile ohne Akzente, klein, ß als ss; Bindestriche trennen. */
export function nameParts(name: string | null | undefined): string[] {
  return (name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[^a-z\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
}

/**
 * Wie gut passen zwei Namen? „voll“: alle Teile des kürzeren Namens (mindestens zwei) kommen im längeren vor;
 * „initiale“: gleicher Nachname und gleiche Initiale des Vornamens (auch „Nachname Vorname“).
 */
export function nameMatch(a: string | null | undefined, b: string | null | undefined): "voll" | "initiale" | null {
  const pa = nameParts(a);
  const pb = nameParts(b);
  if (pa.length < 2 || pb.length < 2) return null;
  const [short, long] = pa.length <= pb.length ? [pa, pb] : [pb, pa];
  if (short.every((p) => p.length > 1 && long.includes(p))) return "voll";
  const key = (first: string, last: string) => `${first[0]}|${last}`;
  const ka = key(pa[0]!, pa.at(-1)!);
  const kaRev = key(pa.at(-1)!, pa[0]!);
  const kb = key(pb[0]!, pb.at(-1)!);
  const kbRev = key(pb.at(-1)!, pb[0]!);
  if (ka === kb || ka === kbRev || kaRev === kb) return "initiale";
  return null;
}

interface DealInfo {
  id: string;
  name: string;
  stagePos: number;
  stage: string;
  closed: boolean;
  createdAt: number;
}

/** Lädt die Angaben für die Vorschläge einmal je Aufruf. */
export async function suggestionContext(s: S) {
  const deals: DealInfo[] = (
    await s.db
      .select({ id: schema.deals.id, name: schema.contacts.name, stagePos: schema.stages.position, stage: schema.stages.name, closedAt: schema.deals.closedAt, createdAt: schema.deals.createdAt })
      .from(schema.deals)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.deals.contactId))
      .innerJoin(schema.stages, eq(schema.stages.id, schema.deals.stageId))
  ).map((d) => ({ id: d.id, name: d.name, stagePos: d.stagePos, stage: d.stage, closed: d.closedAt !== null, createdAt: d.createdAt.getTime() }));
  const zusagen = new Map<string, number[]>();
  const rows = await s.db
    .select({ dealId: schema.emails.dealId, at: schema.emails.receivedAt })
    .from(schema.emails)
    .where(and(eq(schema.emails.kind, "zusage"), eq(schema.emails.status, "verarbeitet"), isNotNull(schema.emails.dealId)));
  for (const r of rows) zusagen.set(r.dealId!, [...(zusagen.get(r.dealId!) ?? []), r.at.getTime()]);
  return { deals, zusagen };
}

export type SuggestionContext = Awaited<ReturnType<typeof suggestionContext>>;

const label = (m: "voll" | "initiale", who: string) => (m === "voll" ? `Name wie ${who}` : `Initiale und Nachname wie ${who}`);

/** Bis zu drei Vorschläge für einen Eintrag im Eingangskorb. */
export function suggestFor(item: SuggestItem, ctx: SuggestionContext): Suggestion[] {
  const scored: { s: Suggestion; score: number; createdAt: number }[] = [];
  const add = (d: DealInfo, reason: string, score: number) => scored.push({ s: { dealId: d.id, name: d.name, stage: d.stage, reason }, score, createdAt: d.createdAt });

  if (item.source === "bexio" && item.reason === "rechnung_ohne_karte") {
    // Kontaktname aus Bexio; Karte in „Angebot verschickt“, „Nachfassen“, „Nachgefasst“ oder „Gewonnen“ oder mit Zusage nahe dem Rechnungsdatum
    const issued = item.data.issuedAt ? Date.parse(item.data.issuedAt) : Number.NaN;
    for (const d of ctx.deals) {
      const m = nameMatch(item.data.contactName, d.name);
      if (!m) continue;
      const near = Number.isFinite(issued) ? (ctx.zusagen.get(d.id) ?? []).map((t) => Math.round((t - issued) / DAY)).filter((days) => Math.abs(days) <= ZUSAGE_WINDOW_DAYS) : [];
      const stageOk = d.stagePos === STAGE.angebot || d.stagePos === STAGE.nachfassen || d.stagePos === STAGE.nachgefasst || d.stagePos === STAGE.gewonnen;
      if (!stageOk && !near.length) continue;
      const days = near.length ? near.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)) : null;
      const when = days === null ? null : days === 0 ? "Zusage am Rechnungstag" : days < 0 ? `Zusage ${-days} Tage vor der Rechnung` : `Zusage ${days} Tage nach der Rechnung`;
      add(d, [label(m, "Bexio-Kontakt"), when].filter(Boolean).join(", "), (m === "voll" ? 20 : 10) + (days !== null ? 5 : 0) + (stageOk ? 1 : 0));
    }
  } else if (item.source === "email" && (item.reason === "zusage_unbekannte_adresse" || item.reason === "angebot_unbekannte_adresse")) {
    // Anzeigename der Empfängerin; bevorzugt Karten in der Spalte davor
    const prefer: number[] = item.reason === "zusage_unbekannte_adresse" ? [STAGE.angebot, STAGE.gefuehrt] : [STAGE.gefuehrt, STAGE.gebucht, STAGE.anfrage];
    for (const d of ctx.deals) {
      if (d.closed || d.stagePos >= STAGE.bezahlt) continue;
      const best = (item.data.toNames ?? []).map((n) => nameMatch(n, d.name)).reduce<"voll" | "initiale" | null>((a, m) => (a === "voll" || m === null ? a : m), null);
      if (!best) continue;
      add(d, label(best, "Empfängerin"), (best === "voll" ? 20 : 10) + (prefer.includes(d.stagePos) ? 2 : 0));
    }
  } else if (item.source === "email" && item.reason === "unbekannter_absender") {
    for (const d of ctx.deals) {
      if (d.closed || d.stagePos >= STAGE.bezahlt) continue;
      const m = nameMatch(item.data.fromName, d.name);
      if (m) add(d, label(m, "Absenderin"), m === "voll" ? 20 : 10);
    }
  }
  return scored
    .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
    .slice(0, MAX)
    .map((x) => x.s);
}
