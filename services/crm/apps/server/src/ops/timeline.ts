/**
 * Verlauf einer Karte oder Person: was wirklich passiert ist, in lesbaren Zeilen.
 *
 * Grundlage sind die Tatsachen (Mails, Termine, Rechnungen, Notizen) und der Verlauf der Karte (events).
 * Eine Bewegung der Karte und das Ereignis, das sie ausgelöst hat, werden zu EINER Zeile (z. B. Angebots-Mail
 * und Bewegung nach „Angebot verschickt“). Reine Wiederholungen fallen weg (Markierungen ohne eigene Aussage,
 * abgesagte Coaching-Termine, Zoom- und Calendly-Mails, die nur einen Termin wiederholen).
 *
 * Datenschutz: Betreff und Notiztext sind Inhalte der Kundin. Sie werden nur hier für die Antwort von
 * deal.get / customers.get entschlüsselt (beide verlangen eine Sitzung und stehen im Zugriffsprotokoll),
 * und nur für die Zeilen, die tatsächlich angezeigt werden. Nichts davon wird gespeichert oder protokolliert.
 */
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { schema } from "@crm/db";
import { decryptField } from "../fieldCrypto.ts";
import { decJson } from "../sync/rules.ts";
import type { Services } from "./types.ts";

type S = Pick<Services, "db" | "fieldKey">;

export type TimelineType = "anfrage" | "mail_ein" | "mail_aus" | "termin" | "angebot" | "zusage" | "rechnung" | "zahlung" | "auto" | "person" | "notiz" | "karte";
export type TimelineTone = "neutral" | "ok" | "warn" | "muted";

export interface TimelineMove {
  fromId: number | null;
  fromName: string | null;
  toId: number;
  toName: string;
  /** Karte wurde in dieser Spalte angelegt (keine Bewegung von einer anderen Spalte). */
  created: boolean;
}

export interface TimelineEntry {
  id: string;
  /** Zeitpunkt des Ereignisses (ISO). */
  at: string;
  /** Nur der Tag ist bekannt (Bexio liefert Daten ohne Uhrzeit). */
  dateOnly: boolean;
  type: TimelineType;
  tone: TimelineTone;
  title: string;
  /** Betreff der Mail oder Anfang der Notiz; steht in der Oberfläche in Anführungszeichen. */
  quote: string | null;
  /** Kurze Ergänzung, z. B. „mit Anhang“, „Termin war Do 28.11., 10:00“. */
  note: string | null;
  /** Bewegung der Karte, die zu diesem Ereignis gehört. */
  move: TimelineMove | null;
  /** „Mail“, „Calendly“, „Bexio“, „Zoom“, „CRM“ oder der Name der Person, die gehandelt hat. */
  source: string;
  byUser: boolean;
  dealId: string | null;
}

export interface Timeline {
  /** Neueste zuerst. */
  entries: TimelineEntry[];
  /** So viele ältere Einträge wurden weggelassen. */
  older: number;
}

/** Höchstens so viele Zeilen werden zurückgegeben (und nur für diese wird entschlüsselt). */
export const TIMELINE_LIMIT = 200;
/** Obergrenze je Tabelle; mehr braucht keine Karte, und die Abfrage bleibt begrenzt. */
const ROW_LIMIT = 1500;

const H = 3_600_000;
const SOURCE: Record<string, string> = { postfach: "Mail", calendly: "Calendly", bexio: "Bexio", abgleich: "CRM", zoom: "Zoom", erinnerung: "Erinnerung" };
const FIELD: Record<string, string> = {
  name: "Name",
  email: "E-Mail",
  phone: "Telefon",
  concern: "Anliegen",
  budget: "Budget",
  budgetRaw: "Budget",
  budgetNorm: "Budget",
  concernEnc: "Anliegen",
  package: "Paket",
  program: "Programm",
  paymentState: "Zahlungsstand",
  ownerId: "Zuständig",
  flags: "Markierungen",
  cardNote: "Kurznotiz",
};

// ---------------------------------------------------------------- Formate (Zeitzone Zürich, unabhängig vom Server)

const ZRH = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", weekday: "short", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** „Do 28.11., 10:00“ – mit Jahr nur, wenn es nicht das laufende ist. */
export function fmtAppointment(d: Date, now = new Date()): string {
  const p = Object.fromEntries(ZRH.formatToParts(d).map((x) => [x.type, x.value])) as Record<string, string>;
  const thisYear = Object.fromEntries(ZRH.formatToParts(now).map((x) => [x.type, x.value])).year;
  return `${(p.weekday ?? "").replace(".", "")} ${p.day}.${p.month}.${p.year === thisYear ? "" : p.year}, ${p.hour}:${p.minute}`;
}

/** „1'500 CHF“, Rappen nur, wenn es welche gibt. */
export function fmtAmount(amount: number, currency: string | null | undefined): string {
  const fixed = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  const [int, frac] = fixed.split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${grouped}${frac ? `.${frac}` : ""}${currency ? ` ${currency}` : ""}`;
}

const oneLine = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

// ---------------------------------------------------------------- Zeilen aus der Datenbank

interface Ev {
  id: number;
  dealId: string | null;
  kind: string;
  fromStage: number | null;
  toStage: number | null;
  actorUser: string | null;
  actorSystem: string | null;
  details: Record<string, unknown>;
  createdAt: Date;
  userName: string | null;
}
interface MailRow {
  id: string;
  receivedAt: Date;
  direction: "ein" | "aus";
  kind: string;
  status: string;
  dealId: string | null;
  dataEnc: Uint8Array | null;
}
type BookingRow = typeof schema.bookings.$inferSelect;
interface InvoiceRow {
  id: string;
  documentNr: string;
  status: string;
  currency: string | null;
  total: string | null;
  paid: string;
  issuedAt: string | null;
  createdAt: Date;
  dealId: string | null;
}
interface NoteRow {
  id: string;
  dealId: string;
  bodyEnc: Uint8Array;
  createdAt: Date;
  author: string;
}

interface Item {
  key: string;
  at: Date;
  /** Reihenfolge bei gleichem Zeitpunkt: kleinste Kennung der zugehörigen Verlaufszeilen. */
  ord: number;
  dateOnly: boolean;
  type: TimelineType;
  tone: TimelineTone;
  title: string;
  quote: string | null;
  mail?: MailRow;
  noteRow?: NoteRow;
  notes: string[];
  move: { from: number | null; to: number; created: boolean } | null;
  source: string;
  byUser: boolean;
  dealId: string | null;
}

const sig = (e: Ev): string | null => (typeof e.details?.signal === "string" ? e.details.signal : null);
const isMove = (e: Ev) => e.toStage !== null && (e.kind === "verschoben" || e.kind === "angelegt");
const attendanceOf = (b: BookingRow): string | null => (b as { attendance?: string | null }).attendance ?? null;

/** Welche Verlaufszeilen zu einer Mail dieser Art gehören (gleicher Zeitpunkt, aus dem Postfach). */
const MAIL_EVENTS: Record<string, (e: Ev) => boolean> = {
  anfrage: (e) => e.kind === "anfrage_erneut" || sig(e) === "anfrage",
  angebot: (e) => sig(e) === "angebot",
  zusage: (e) => sig(e) === "zusage",
  einladung: (e) => sig(e) === "einladung",
  gesendet: (e) => e.kind === "mail_gesendet" || sig(e) === "nachgefasst",
  eingang: (e) => e.kind === "mail_eingegangen" || sig(e) === "unterlagen" || sig(e) === "antwort" || sig(e) === "zusage_kundin",
  zoom_beitritt: (e) => e.kind === "zoom_beitritt" || sig(e) === "zoom_beitritt",
};
/** Mails, die nie eine eigene Zeile bekommen: Calendly wiederholt nur den Termin, der Rest ist ohne Aussage. */
const MAIL_SKIP = new Set(["calendly", "ignoriert", "anmeldung", "fehler"]);

/** Titel für eine Bewegung oder Anlage ohne passende Mail, ohne passenden Termin (nach Auslöser). */
function signalTitle(signal: string | null, e: Ev): { title: string; type: TimelineType; tone?: TimelineTone } {
  const tage = typeof e.details?.tage === "number" ? e.details.tage : null;
  switch (signal) {
    case "anfrage":
      return { title: e.kind === "angelegt" ? "Anfrage über das Kontaktformular" : "Erneute Anfrage über das Kontaktformular", type: "anfrage" };
    case "termin_gebucht":
      return { title: "Kennenlerngespräch gebucht", type: "termin" };
    case "termin_verschoben":
      return { title: "Kennenlerngespräch verschoben", type: "termin" };
    case "termin_abgesagt":
      return { title: "Kennenlerngespräch abgesagt (von ihr)", type: "termin", tone: "warn" };
    case "termin_abgesagt_von_uns":
      return { title: "Kennenlerngespräch abgesagt (von uns)", type: "termin", tone: "warn" };
    case "gespraech_vorbei":
      return { title: "Kennenlerngespräch vorbei", type: "termin" };
    case "zoom_beitritt":
      return { title: "Kennenlerngespräch fand statt", type: "termin", tone: "ok" };
    case "nicht_erschienen":
      return { title: "Nicht zum Kennenlerngespräch erschienen", type: "termin", tone: "warn" };
    case "coaching_gebucht":
      return { title: "Coaching gebucht", type: "termin", tone: "ok" };
    case "angebot":
      return { title: "Angebot verschickt", type: "angebot" };
    case "zusage":
      return { title: "Zusage verschickt", type: "zusage", tone: "ok" };
    case "einladung":
      return { title: "Einladung zum Kennenlerngespräch verschickt", type: "mail_aus" };
    case "zahlung":
      return { title: "Zahlung erfasst", type: "zahlung", tone: "ok" };
    case "eingangskorb":
      return { title: "Aus dem Eingangskorb übernommen", type: "karte" };
    case "nachfassen":
      return { title: `Automatisch verschoben: ${tage ? `${tage} Tage keine Reaktion` : "keine Reaktion"}`, type: "auto" };
    case "ohne_rueckmeldung":
      return { title: `Automatisch verschoben: ${tage ? `${tage} Tage ohne Aktivität` : "lange ohne Aktivität"}`, type: "auto", tone: "muted" };
    case "antwort":
      return { title: "Zurück in den Ablauf: Antwort erhalten", type: "auto" };
    case "nicht_erschienen_nachgetragen":
      return { title: "Nach „Nicht erschienen“: Termin vorbei, nicht erschienen, kein neuer gebucht", type: "auto", tone: "warn" };
    case "nachfassen_erneut":
      return { title: `Automatisch verschoben: ${tage ? `${tage} Tage keine Antwort nach dem Nachfassen` : "keine Antwort nach dem Nachfassen"}`, type: "auto" };
    case "neue_spalte":
      return { title: "In die neue Spalte verschoben", type: "auto", tone: "muted" };
    case "erinnerung":
      return { title: "Nach der automatischen Erinnerung: nachgefasst", type: "auto" };
    case "angleichung": {
      // Einmalige Angleichung an das, was die Regeln ergeben (Vergleichslauf), auf Wunsch eines Superadmins
      const grund = typeof e.details?.grund === "string" ? e.details.grund : null;
      return { title: `An den Stand der Regeln angeglichen${grund ? `: ${grund}` : ""}`, type: "auto", tone: "muted" };
    }
    default:
      return { title: e.kind === "angelegt" ? "Karte angelegt" : "Automatisch verschoben", type: e.kind === "angelegt" ? "karte" : "auto" };
  }
}

// ---------------------------------------------------------------- Aufbau je Karte

interface Group {
  events: Ev[];
  mails: MailRow[];
  bookings: BookingRow[];
  invoices: InvoiceRow[];
  notes: NoteRow[];
}

function buildGroup(dealId: string | null, g: Group, budget: string | null, now: Date): Item[] {
  const items: Item[] = [];
  const used = new Set<number>();
  const usedMails = new Set<string>();
  const events = [...g.events].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  const free = (pred: (e: Ev) => boolean) => events.filter((e) => !used.has(e.id) && pred(e));
  const nearest = (pred: (e: Ev) => boolean, at: Date, windowMs: number): Ev | null => {
    let best: Ev | null = null;
    for (const e of free(pred)) {
      const diff = Math.abs(e.createdAt.getTime() - at.getTime());
      if (diff <= windowMs && (!best || diff < Math.abs(best.createdAt.getTime() - at.getTime()))) best = e;
    }
    return best;
  };
  const appt = (d: Date) => fmtAppointment(d, now);

  const add = (init: Partial<Item> & Pick<Item, "key" | "at" | "type" | "title" | "source">): Item => {
    const item: Item = { ord: Number.MAX_SAFE_INTEGER, dateOnly: false, tone: "neutral", quote: null, notes: [], move: null, byUser: false, dealId, ...init };
    items.push(item);
    return item;
  };
  /** Verlaufszeile gehört zu diesem Eintrag. Eine zweite Bewegung bleibt frei und bekommt ihre eigene Zeile. */
  const attach = (item: Item, e: Ev | null | undefined): boolean => {
    if (!e || used.has(e.id)) return false;
    if (isMove(e)) {
      if (item.move) return false;
      item.move = { from: e.kind === "angelegt" ? null : e.fromStage, to: e.toStage!, created: e.kind === "angelegt" };
    }
    used.add(e.id);
    item.ord = Math.min(item.ord, e.id);
    return true;
  };
  const actor = (e: Ev) => (e.actorUser ? { source: e.userName ?? "Team", byUser: true } : { source: SOURCE[e.actorSystem ?? ""] ?? e.actorSystem ?? "CRM", byUser: false });

  // ---------- Termine: Kennenlerngespräche
  const talks = g.bookings.filter((b) => b.kind === "kennenlernen").sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const endOf = (b: BookingRow) => b.endAt ?? new Date(b.startAt.getTime() + H / 2);

  // Absagen aus dem Verlauf (dort steht der Zeitpunkt) dem zuletzt gebuchten, abgesagten Termin zuordnen
  const cancelOf = new Map<string, Ev>();
  for (const e of free((x) => sig(x) === "termin_abgesagt" || sig(x) === "termin_abgesagt_von_uns")) {
    const candidates = talks.filter((b) => b.status === "abgesagt" && !cancelOf.has(b.id) && b.createdAt.getTime() <= e.createdAt.getTime() + 36 * H);
    const b = candidates[candidates.length - 1];
    if (b) cancelOf.set(b.id, e);
  }
  // Abgesagt ohne Absage im Verlauf und kurz darauf neu gebucht: verschoben
  const movedFrom = new Map<string, BookingRow>();
  const movedAway = new Set<string>();
  for (const b of talks) {
    const prev = [...talks].reverse().find((p) => p.id !== b.id && p.status === "abgesagt" && !cancelOf.has(p.id) && !movedAway.has(p.id) && p.createdAt.getTime() <= b.createdAt.getTime() && b.createdAt.getTime() <= p.startAt.getTime() + 24 * H);
    if (prev) {
      movedFrom.set(b.id, prev);
      movedAway.add(prev.id);
    }
  }

  for (const b of talks) {
    const ev = nearest((e) => sig(e) === "termin_gebucht" || sig(e) === "termin_verschoben", b.createdAt, 36 * H);
    const prev = movedFrom.get(b.id);
    const moved = !!prev || (ev ? sig(ev) === "termin_verschoben" : false);
    const item = add({
      key: `b:${b.id}`,
      at: ev?.createdAt ?? b.createdAt,
      type: "termin",
      title: moved ? `Kennenlerngespräch verschoben auf ${appt(b.startAt)}` : `Kennenlerngespräch gebucht für ${appt(b.startAt)}`,
      source: "Calendly",
    });
    attach(item, ev);
    if (prev) item.notes.push(`vorher ${appt(prev.startAt)}`);
    if (b.status === "abgesagt" && !cancelOf.has(b.id)) item.notes.push(movedAway.has(b.id) ? "später verschoben" : "später abgesagt");

    const cancel = cancelOf.get(b.id);
    if (cancel) {
      const c = add({
        key: `b:${b.id}:abgesagt`,
        at: cancel.createdAt,
        type: "termin",
        tone: "warn",
        title: `Kennenlerngespräch abgesagt (${sig(cancel) === "termin_abgesagt_von_uns" ? "von uns" : "von ihr"})`,
        source: "Calendly",
        notes: [`Termin war ${appt(b.startAt)}`],
      });
      attach(c, cancel);
    }
  }

  // Ausgang der nicht abgesagten Gespräche, in der Reihenfolge der Termine
  const held = talks.filter((b) => b.status !== "abgesagt").sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  held.forEach((b, i) => {
    const start = b.startAt.getTime();
    const end = endOf(b);
    const until = held[i + 1] ? held[i + 1]!.startAt.getTime() - H : Number.POSITIVE_INFINITY;
    const inMeeting = (t: Date) => t.getTime() >= start - H && t.getTime() <= end.getTime() + H;
    const zoomEvents = free((e) => MAIL_EVENTS.zoom_beitritt!(e) && inMeeting(e.createdAt));
    const zoomMails = g.mails.filter((m) => m.kind === "zoom_beitritt" && !usedMails.has(m.id) && inMeeting(m.receivedAt));
    const noShowEv = free((e) => (sig(e) === "nicht_erschienen" || e.kind === "nicht_erschienen") && e.createdAt.getTime() >= start - H && e.createdAt.getTime() < until)[0] ?? null;
    const overEv = nearest((e) => sig(e) === "gespraech_vorbei", end, 72 * H);
    const attendance = attendanceOf(b);
    const noShow = b.status === "nicht_erschienen" || attendance === "nicht_erschienen" || !!noShowEv;
    // Per Mail abgesagt (nicht in Calendly): eine eigene Zeile, nie „nicht erschienen“
    if (attendance === "abgesagt") {
      const cancelEv = free((e) => (sig(e) === "termin_abgesagt" || sig(e) === "termin_verschieben") && (e.details as { per?: string } | null)?.per === "mail" && e.createdAt.getTime() >= start - 15 * 24 * H && e.createdAt.getTime() <= end.getTime() + 3 * H)[0] ?? null;
      const wish = cancelEv && sig(cancelEv) === "termin_verschieben";
      const item = add({ key: `b:${b.id}:ausgang`, at: cancelEv?.createdAt ?? b.startAt, type: "termin", tone: "warn", title: wish ? "Kennenlerngespräch: sie möchte verschieben (per Mail)" : "Kennenlerngespräch per Mail abgesagt", notes: [`Termin war ${appt(b.startAt)}`], source: "Mail" });
      attach(item, cancelEv);
      return;
    }
    const joined = attendance === "erschienen" || zoomEvents.length > 0 || zoomMails.length > 0;
    const past = end.getTime() < now.getTime();
    if (!noShow && !joined && !past) return;
    for (const m of zoomMails) usedMails.add(m.id);
    const was = `Termin war ${appt(b.startAt)}`;

    if (noShow) {
      const who = noShowEv ? actor(noShowEv) : { source: b.status === "nicht_erschienen" ? "Calendly" : "Zoom", byUser: false };
      const item = add({ key: `b:${b.id}:ausgang`, at: noShowEv?.createdAt ?? end, type: "termin", tone: "warn", title: "Nicht zum Kennenlerngespräch erschienen", notes: who.source === "Zoom" ? ["laut Zoom", was] : who.byUser ? ["von Hand vermerkt", was] : [was], ...who });
      attach(item, noShowEv);
      attach(item, overEv);
      for (const e of zoomEvents) attach(item, e);
      return;
    }
    if (joined) {
      const firstAt = [...zoomEvents.map((e) => e.createdAt), ...zoomMails.map((m) => m.receivedAt)].sort((a, b) => a.getTime() - b.getTime())[0];
      const item = add({ key: `b:${b.id}:ausgang`, at: firstAt ?? end, type: "termin", tone: "ok", title: "Kennenlerngespräch fand statt", notes: [attendance === "erschienen" ? "laut Zoom" : "im Zoom erschienen"], source: "Zoom" });
      for (const e of zoomEvents) attach(item, e);
      attach(item, overEv);
      return;
    }
    const item = add({ key: `b:${b.id}:ausgang`, at: overEv?.createdAt ?? end, type: "termin", title: "Kennenlerngespräch vorbei", notes: [was, "nicht abgesagt, Teilnahme nicht bestätigt"], source: "Calendly" });
    attach(item, overEv);
  });

  // ---------- Termine: Coaching (abgesagte Sitzungen fallen weg; zur gleichen Zeit gebuchte stehen in einer Zeile)
  const sessions = g.bookings.filter((b) => b.kind === "coaching" && b.status !== "abgesagt").sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  let batch: { item: Item; last: number; dates: string[] } | null = null;
  for (const b of sessions) {
    const ev = nearest((e) => e.kind === "coaching_termin" || sig(e) === "coaching_gebucht", b.createdAt, 36 * H);
    const at = ev?.createdAt ?? b.createdAt;
    const label = `${appt(b.startAt)}${b.status === "nicht_erschienen" ? " (nicht erschienen)" : ""}`;
    if (batch && Math.abs(at.getTime() - batch.last) <= 10 * 60_000) {
      batch.dates.push(label);
      batch.last = at.getTime();
      batch.item.title = `${batch.dates.length} Coaching-Termine gebucht`;
      batch.item.notes = [batch.dates.join(" · ")];
      attach(batch.item, ev);
    } else {
      const item = add({ key: `b:${b.id}`, at, type: "termin", tone: "ok", title: `Coaching-Termin gebucht für ${label}`, source: "Calendly" });
      attach(item, ev);
      batch = { item, last: at.getTime(), dates: [label] };
    }
    // Zoom-Beitritte zu einer Coaching-Sitzung wiederholen nur den Termin
    const inMeeting = (t: Date) => t.getTime() >= b.startAt.getTime() - H && t.getTime() <= endOf(b).getTime() + H;
    for (const e of free((x) => x.kind === "zoom_beitritt" && inMeeting(x.createdAt))) used.add(e.id);
    for (const m of g.mails) if (m.kind === "zoom_beitritt" && inMeeting(m.receivedAt)) usedMails.add(m.id);
  }

  // ---------- Mails (mit Betreff) und Verlaufszeilen von Mails ohne gespeicherte Mail (z. B. mehrere Empfängerinnen)
  const mailEvents = (kind: string, at: Date): Ev[] => {
    const pred = MAIL_EVENTS[kind];
    if (!pred) return [];
    const seen = new Set<string>();
    return free((e) => e.actorSystem === "postfach" && Math.abs(e.createdAt.getTime() - at.getTime()) <= 5000 && pred(e)).filter((e) => {
      const k = `${e.kind}|${sig(e) ?? ""}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  let inquiries = 0;
  const mailItem = (kind: string, direction: "ein" | "aus", at: Date, key: string, mail: MailRow | undefined) => {
    const evs = mailEvents(kind, at);
    const has = (f: (e: Ev) => boolean) => evs.some(f);
    const base = { key, at, source: "Mail", ...(mail ? { mail } : {}) };
    let item: Item;
    switch (kind) {
      case "anfrage": {
        const again = !has((e) => e.kind === "angelegt") && (inquiries > 0 || has((e) => e.kind === "anfrage_erneut" || e.kind === "verschoben"));
        item = add({ ...base, type: "anfrage", title: again ? "Erneute Anfrage über das Kontaktformular" : "Anfrage über das Kontaktformular" });
        // Der Betreff der Formular-Mail ist technisch und sagt nichts aus
        delete item.mail;
        if (inquiries === 0 && budget) item.notes.push(`Budget ${budget}`);
        inquiries++;
        break;
      }
      case "angebot":
        item = add({ ...base, type: "angebot", title: "Angebot verschickt" });
        break;
      case "zusage":
        item = add({ ...base, type: "zusage", tone: "ok", title: "Zusage verschickt" });
        break;
      case "einladung":
        item = add({ ...base, type: "mail_aus", title: "Einladung zum Kennenlerngespräch verschickt" });
        break;
      case "zoom_beitritt":
        item = add({ ...base, type: "termin", tone: "ok", title: "Im Zoom-Gespräch erschienen", source: "Zoom" });
        delete item.mail;
        break;
      case "eingang":
        item = add({ ...base, type: "mail_ein", title: "Mail von ihr" });
        if (has((e) => e.kind === "mail_eingegangen" && e.details?.anhang === true)) item.notes.push("mit Anhang");
        if (has((e) => sig(e) === "unterlagen")) item.notes.push("Unterlagen eingegangen");
        if (has((e) => sig(e) === "zusage_kundin")) {
          item.type = "zusage";
          item.tone = "ok";
          item.title = "Zusage von ihr: unterschriebene Unterlagen";
        }
        if (has((e) => sig(e) === "antwort")) item.notes.push("zurück in den Ablauf");
        break;
      case "gesendet":
        item = add({ ...base, type: "mail_aus", title: "Mail an sie" });
        if (has((e) => sig(e) === "nachgefasst")) item.notes.push("nachgefasst");
        break;
      default:
        item = add({ ...base, type: direction === "aus" ? "mail_aus" : "mail_ein", title: direction === "aus" ? "Mail an sie" : "Mail von ihr" });
    }
    for (const e of evs) attach(item, e);
  };
  for (const m of [...g.mails].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())) {
    if (usedMails.has(m.id) || m.status === "ignoriert" || MAIL_SKIP.has(m.kind)) continue;
    mailItem(m.kind, m.direction, m.receivedAt, `m:${m.id}`, m);
  }
  for (const e of free((x) => x.kind === "mail_gesendet" || x.kind === "mail_eingegangen")) {
    if (used.has(e.id)) continue;
    mailItem(e.kind === "mail_gesendet" ? "gesendet" : "eingang", e.kind === "mail_gesendet" ? "aus" : "ein", e.createdAt, `e:${e.id}`, undefined);
  }

  // ---------- Rechnungen und Zahlungen
  const money = g.invoices.filter((i) => ["offen", "bezahlt", "teilweise_bezahlt"].includes(i.status));
  for (const inv of g.invoices) {
    const total = inv.total === null ? null : Number(inv.total);
    const paid = Number(inv.paid);
    const state =
      inv.status === "bezahlt" ? "bezahlt" : inv.status === "teilweise_bezahlt" ? `${fmtAmount(paid, inv.currency)} bezahlt` : inv.status === "offen" ? "offen" : inv.status.replaceAll("_", " ");
    add({
      key: `i:${inv.id}`,
      at: inv.issuedAt ? new Date(`${inv.issuedAt.slice(0, 10)}T12:00:00Z`) : inv.createdAt,
      dateOnly: true,
      type: "rechnung",
      tone: inv.status === "storniert" ? "muted" : "neutral",
      title: `Rechnung ${inv.documentNr}${total === null ? "" : ` über ${fmtAmount(total, inv.currency)}`}`,
      source: "Bexio",
      notes: [state],
    });
  }
  for (const e of free((x) => sig(x) === "zahlung" && isMove(x))) {
    const total = money.reduce((a, i) => a + Number(i.total ?? 0), 0);
    const paid = money.reduce((a, i) => a + Number(i.paid ?? 0), 0);
    const cur = money[0]?.currency ?? null;
    const detail = !money.length || !(paid > 0) ? "" : paid >= total ? ` (${fmtAmount(total, cur)}, vollständig)` : ` (${fmtAmount(paid, null)} von ${fmtAmount(total, cur)})`;
    const item = add({ key: `e:${e.id}`, at: e.createdAt, dateOnly: true, type: "zahlung", tone: "ok", title: `Zahlung erfasst${detail}`, source: "Bexio" });
    attach(item, e);
  }

  // ---------- Notizen (der Eintrag „notiz“ im Verlauf sagt dasselbe)
  for (const n of g.notes) add({ key: `n:${n.id}`, at: n.createdAt, type: "notiz", title: "Notiz", source: n.author, byUser: true, noteRow: n });

  // ---------- Übrige Verlaufszeilen
  let lastEdit: { item: Item; user: string; at: number; fields: Set<string> } | null = null;
  for (const e of events) {
    if (used.has(e.id)) continue;
    used.add(e.id);
    const s = sig(e);
    const who = actor(e);
    const base = { key: `e:${e.id}`, at: e.createdAt, ord: e.id, ...who };
    const move = isMove(e) ? { from: e.kind === "angelegt" ? null : e.fromStage, to: e.toStage!, created: e.kind === "angelegt" } : null;
    switch (e.kind) {
      case "notiz":
      case "coaching_termin":
        break;
      case "angelegt":
      case "verschoben": {
        if (e.actorUser) {
          add({ ...base, type: "person", title: e.kind === "angelegt" ? "Karte von Hand angelegt" : s === "nicht_erschienen" ? "Als nicht erschienen vermerkt" : "Von Hand verschoben", tone: s === "nicht_erschienen" ? "warn" : "neutral", move });
          break;
        }
        const t = signalTitle(s, e);
        add({ ...base, type: t.type, tone: t.tone ?? "neutral", title: t.title, move, dateOnly: s === "zahlung" });
        break;
      }
      case "markiert": {
        // Nur Markierungen mit eigener Aussage; der Rest wiederholt ein Ereignis, das schon dasteht
        if (s === "nicht_erschienen" || s === "einladung") {
          const t = signalTitle(s, e);
          add({ ...base, type: t.type, tone: t.tone ?? "neutral", title: t.title });
        }
        break;
      }
      case "feld_geaendert": {
        const fields = (Array.isArray(e.details?.felder) ? (e.details.felder as unknown[]) : []).map((f) => FIELD[String(f)] ?? String(f));
        const user = e.actorUser ?? "";
        if (lastEdit && lastEdit.user === user && e.createdAt.getTime() - lastEdit.at <= 10 * 60_000) {
          for (const f of fields) lastEdit.fields.add(f);
          lastEdit.at = e.createdAt.getTime();
          lastEdit.item.at = e.createdAt;
          lastEdit.item.title = lastEdit.fields.size ? `Geändert: ${[...lastEdit.fields].join(", ")}` : "Angaben geändert";
          break;
        }
        const set = new Set(fields);
        const item = add({ ...base, type: "person", title: set.size ? `Geändert: ${[...set].join(", ")}` : "Angaben geändert" });
        lastEdit = { item, user, at: e.createdAt.getTime(), fields: set };
        break;
      }
      case "achtung": {
        // Achtung auf der Karte: etwas stimmt nicht und muss kontrolliert werden (der Text steht nur auf der Karte)
        const aktion = (e.details as { aktion?: unknown })?.aktion;
        const title = aktion === "erledigt" ? "Achtung erledigt (kontrolliert)" : aktion === "geaendert" ? "Achtung: Text geändert" : "Achtung gesetzt: muss kontrolliert werden";
        add({ ...base, type: "person", tone: aktion === "erledigt" ? "ok" : "warn", title });
        break;
      }
      case "bearbeitet":
        add({ ...base, type: "anfrage", title: s === "anfrage" ? "Angaben aus dem Formular ergänzt" : "Angaben ergänzt" });
        break;
      case "anfrage_erneut":
        add({ ...base, type: "anfrage", title: "Erneute Anfrage über das Kontaktformular" });
        break;
      case "zoom_beitritt":
        add({ ...base, type: "termin", tone: "ok", title: "Im Zoom-Gespräch erschienen", source: "Zoom" });
        break;
      case "karte_zusammengefuehrt": {
        // Zweite Karte derselben Person übernommen (Mails, Termine, Rechnungen und ihr Verlauf stehen jetzt hier)
        const name = typeof e.details?.name === "string" ? e.details.name : null;
        const grund = typeof e.details?.grund === "string" ? e.details.grund : null;
        const item = add({ ...base, type: "karte", title: `Doppelte Karte derselben Person übernommen${name ? `: ${name}` : ""}` });
        if (grund) item.notes.push(grund);
        break;
      }
      case "erinnerung": {
        const art = (e.details as { art?: unknown })?.art;
        add({ ...base, type: "mail_aus", title: `Automatische Erinnerung verschickt: ${art === "nicht_erschienen" ? "neuen Termin buchen" : "Termin buchen"}`, source: "Erinnerung" });
        break;
      }
      default: {
        if (s === "nicht_erschienen" || e.kind === "nicht_erschienen") {
          add({ ...base, type: e.actorUser ? "person" : "termin", tone: "warn", title: e.actorUser ? "Als nicht erschienen vermerkt" : "Nicht zum Kennenlerngespräch erschienen", move });
          break;
        }
        const text = e.kind.replaceAll("_", " ");
        add({ ...base, type: e.actorUser ? "person" : "karte", title: text.charAt(0).toUpperCase() + text.slice(1), move });
      }
    }
  }
  return items;
}

// ---------------------------------------------------------------- Abfragen und Ausgabe

export async function buildTimeline(
  s: S,
  opts: {
    dealIds: string[];
    /** Kundenkartei: auch Termine ohne Karte, die an eine dieser Adressen gingen. */
    looseBookingEmails?: string[];
    now?: Date;
    limit?: number;
  },
): Promise<Timeline> {
  const { dealIds } = opts;
  const loose = opts.looseBookingEmails ?? [];
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? TIMELINE_LIMIT;
  if (!dealIds.length && !loose.length) return { entries: [], older: 0 };
  const db = s.db;
  const bookingWhere = or(
    dealIds.length ? inArray(schema.bookings.dealId, dealIds) : undefined,
    loose.length ? and(isNull(schema.bookings.dealId), inArray(schema.bookings.inviteeEmailNorm, loose)) : undefined,
  );

  const none = Promise.resolve([] as never[]);
  const [stages, deals, events, mails, bookings, invoices, notes] = await Promise.all([
    db.select({ id: schema.stages.id, name: schema.stages.name }).from(schema.stages),
    dealIds.length ? db.select({ id: schema.deals.id, budgetNorm: schema.deals.budgetNorm, budgetRaw: schema.deals.budgetRaw }).from(schema.deals).where(inArray(schema.deals.id, dealIds)) : none,
    dealIds.length
      ? db
          .select({
            id: schema.events.id,
            dealId: schema.events.dealId,
            kind: schema.events.kind,
            fromStage: schema.events.fromStage,
            toStage: schema.events.toStage,
            actorUser: schema.events.actorUser,
            actorSystem: schema.events.actorSystem,
            details: schema.events.details,
            createdAt: schema.events.createdAt,
            userName: schema.users.name,
          })
          .from(schema.events)
          .leftJoin(schema.users, eq(schema.users.id, schema.events.actorUser))
          .where(inArray(schema.events.dealId, dealIds))
          .orderBy(desc(schema.events.createdAt), desc(schema.events.id))
          .limit(ROW_LIMIT)
      : none,
    dealIds.length
      ? db
          .select({ id: schema.emails.id, receivedAt: schema.emails.receivedAt, direction: schema.emails.direction, kind: schema.emails.kind, status: schema.emails.status, dealId: schema.emails.dealId, dataEnc: schema.emails.dataEnc })
          .from(schema.emails)
          .where(inArray(schema.emails.dealId, dealIds))
          .orderBy(desc(schema.emails.receivedAt))
          .limit(ROW_LIMIT)
      : none,
    bookingWhere ? db.select().from(schema.bookings).where(bookingWhere).orderBy(desc(schema.bookings.startAt)).limit(ROW_LIMIT) : none,
    dealIds.length
      ? db
          .select({
            id: schema.invoices.id,
            documentNr: schema.invoices.documentNr,
            status: schema.invoices.status,
            currency: schema.invoices.currency,
            total: schema.invoices.total,
            paid: schema.invoices.paid,
            issuedAt: schema.invoices.issuedAt,
            createdAt: schema.invoices.createdAt,
            dealId: schema.invoices.dealId,
          })
          .from(schema.invoices)
          .where(inArray(schema.invoices.dealId, dealIds))
          .limit(ROW_LIMIT)
      : none,
    dealIds.length
      ? db
          .select({ id: schema.dealNotes.id, dealId: schema.dealNotes.dealId, bodyEnc: schema.dealNotes.bodyEnc, createdAt: schema.dealNotes.createdAt, author: schema.users.name })
          .from(schema.dealNotes)
          .innerJoin(schema.users, eq(schema.users.id, schema.dealNotes.authorId))
          .where(inArray(schema.dealNotes.dealId, dealIds))
          .orderBy(desc(schema.dealNotes.createdAt))
          .limit(ROW_LIMIT)
      : none,
  ]);

  // Je Karte getrennt zuordnen (eine Bewegung gehört nie zum Ereignis einer anderen Karte)
  const groups = new Map<string | null, Group>();
  const group = (id: string | null) => {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { events: [], mails: [], bookings: [], invoices: [], notes: [] }));
    return g;
  };
  for (const e of events) group(e.dealId).events.push({ ...e, details: (e.details ?? {}) as Record<string, unknown> });
  for (const m of mails) group(m.dealId).mails.push(m);
  for (const b of bookings) group(b.dealId).bookings.push(b);
  for (const i of invoices) group(i.dealId).invoices.push(i);
  for (const n of notes) group(n.dealId).notes.push(n);
  const budgets = new Map(deals.map((d) => [d.id, d.budgetNorm ?? d.budgetRaw]));

  const all: Item[] = [];
  for (const [id, g] of groups) all.push(...buildGroup(id, g, id ? (budgets.get(id) ?? null) : null, now));

  // Doppelte Zeilen (gleicher Zeitpunkt, gleiche Aussage) nur einmal; neueste zuerst
  const seen = new Set<string>();
  const unique = all.filter((it) => {
    const k = `${it.dealId}|${it.at.getTime()}|${it.title}|${it.mail?.id ?? it.noteRow?.id ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  unique.sort((a, b) => b.at.getTime() - a.at.getTime() || b.ord - a.ord);
  const shown = unique.slice(0, limit);
  const truncated = [events, mails, bookings, invoices, notes].some((rows) => rows.length >= ROW_LIMIT);

  const stageName = new Map(stages.map((st) => [st.id, st.name]));
  const entries = await Promise.all(
    shown.map(async (it): Promise<TimelineEntry> => {
      let quote = it.quote;
      // Inhalte nur für angezeigte Zeilen entschlüsseln; nicht lesbare Daten ergeben eine Zeile ohne Betreff
      if (it.mail?.dataEnc) {
        try {
          const data = await decJson<{ subject?: string }>(s, it.mail.dataEnc, `email:${it.mail.id}`);
          if (typeof data?.subject === "string" && data.subject.trim()) quote = oneLine(data.subject, 200);
        } catch {
          quote = null;
        }
      } else if (it.noteRow) {
        try {
          quote = oneLine(await decryptField(s.fieldKey, it.noteRow.bodyEnc, `note:${it.noteRow.id}`), 200);
        } catch {
          quote = null;
        }
      }
      return {
        id: it.key,
        at: it.at.toISOString(),
        dateOnly: it.dateOnly,
        type: it.type,
        tone: it.tone,
        title: it.title,
        quote,
        note: it.notes.length ? it.notes.join(" · ") : null,
        move: it.move
          ? { fromId: it.move.from, fromName: it.move.from === null ? null : (stageName.get(it.move.from) ?? null), toId: it.move.to, toName: stageName.get(it.move.to) ?? "–", created: it.move.created }
          : null,
        source: it.source,
        byUser: it.byUser,
        dealId: it.dealId,
      };
    }),
  );
  return { entries, older: unique.length - shown.length + (truncated ? 1 : 0) };
}
