/** Typen, Texte und Formate der Kundenkartei. */
import { ApiError, errorText } from "../../lib/api";
import type { Stage } from "../Board";

export type Filter = "alle" | "offen" | "gewonnen" | "ohne_karte";

export interface Money {
  currency: string | null;
  amount: number;
}

export interface DealRef {
  id: string;
  stage: Stage;
}

export interface CustomerRow {
  id: string;
  name: string;
  email: string | null;
  extraEmails: number;
  phone: string | null;
  deals: number;
  openDeal: DealRef | null;
  latestDeal: DealRef | null;
  lastActivity: string | null;
  paid: Money[];
}

export interface CustomerPage {
  items: CustomerRow[];
  next: string | null;
  letters: Record<string, number>;
  total: number;
  phoneLimited: boolean;
}

export interface CustomerDetail {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  emails: { email: string; main: boolean }[];
  firstSeenAt: string;
  lastActivity: string | null;
  paid: Money[];
  deals: {
    id: string;
    stage: Stage;
    createdAt: string;
    closedAt: string | null;
    stageSince: string;
    budget: string | null;
    program: string | null;
    paymentState: string | null;
    package: "klein" | "mittel" | "gross" | null;
    flags: string[];
    source: string;
    ownerId: string | null;
  }[];
  bookings: { id: string; kind: string; startAt: string; endAt: string | null; status: string; dealId: string | null }[];
  invoices: { id: string; number: string; issuedAt: string | null; total: number | null; paid: number; status: string; currency: string | null; program: string | null; dealId: string | null }[];
  mails: { id: string; at: string; direction: "ein" | "aus"; kind: string; dealId: string | null }[];
  notes: { id: string; dealId: string; author: string; createdAt: string; body: string }[];
  /** Lesbarer Verlauf über alle Karten, neueste zuerst (Mails mit Betreff, Termine, Rechnungen, Bewegungen). */
  timeline: import("../board/History").HistoryEntry[];
  timelineOlder: number;
}

export const customersKey = ["customers"] as const;
export const customerListKey = [...customersKey, "list"] as const;
export const customerKey = (id: string) => [...customersKey, "get", id] as const;

export const FILTERS: { id: Filter; label: string }[] = [
  { id: "alle", label: "Alle" },
  { id: "offen", label: "Offen" },
  { id: "gewonnen", label: "Gewonnen" },
  { id: "ohne_karte", label: "Ohne Karte" },
];

export const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"];

const ERRORS: Record<string, string> = {
  email_taken: "Diese E-Mail-Adresse gehört schon zu einer anderen Person.",
  note_needs_deal: "Eine Notiz wird auf der Karte gespeichert. Bitte «Gleich eine Karte anlegen» wählen.",
  not_found: "Diese Person gibt es nicht mehr.",
};

export function customerError(err: unknown) {
  if (err instanceof ApiError && ERRORS[err.code]) return ERRORS[err.code]!;
  return errorText(err);
}

export const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("de-CH", { dateStyle: "medium" }) : "–");
export const fmtDateTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short" }) : "–");
/** Rechnungsdatum ohne Uhrzeit (JJJJ-MM-TT), ohne Verschiebung durch die Zeitzone. */
export const fmtDay = (day: string | null | undefined) => {
  const m = day?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : "–";
};

export function fmtMoney(amount: number | null | undefined, currency: string | null | undefined) {
  if (amount === null || amount === undefined) return "–";
  const n = amount.toLocaleString("de-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${n}` : n;
}

export const fmtPaid = (paid: Money[]) => (paid.length ? paid.map((p) => fmtMoney(p.amount, p.currency)).join(" · ") : "–");

/** „heute“, „gestern“, „vor 5 Tagen“, sonst das Datum. */
export function fmtAgo(iso: string | null | undefined) {
  if (!iso) return "–";
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(new Date(iso))) / 86_400_000);
  if (days <= 0) return "heute";
  if (days === 1) return "gestern";
  if (days < 30) return `vor ${days} Tagen`;
  return fmtDate(iso);
}

export const BOOKING_KIND: Record<string, string> = { kennenlernen: "Kennenlerngespräch", coaching: "Coaching", andere: "Termin" };
export const BOOKING_STATUS: Record<string, { label: string; chip: string }> = {
  gebucht: { label: "gebucht", chip: "petrol" },
  abgesagt: { label: "abgesagt", chip: "outline" },
  nicht_erschienen: { label: "nicht erschienen", chip: "warn" },
};
export const INVOICE_STATUS: Record<string, { label: string; chip: string }> = {
  offen: { label: "offen", chip: "warn" },
  bezahlt: { label: "bezahlt", chip: "ok" },
  teilweise_bezahlt: { label: "teilweise bezahlt", chip: "petrol" },
  storniert: { label: "storniert", chip: "outline" },
  abgeschrieben: { label: "abgeschrieben", chip: "outline" },
};
export const MAIL_KIND: Record<string, string> = {
  anfrage: "Anfrage (Kontaktformular)",
  anmeldung: "Anmeldung",
  calendly: "Calendly",
  zoom_beitritt: "Zoom-Beitritt",
  angebot: "Angebot",
  zusage: "Zusage",
  einladung: "Nachgefasst",
  gesendet: "Mail verschickt",
  eingang: "Mail erhalten",
  ignoriert: "Ignoriert",
  fehler: "Nicht lesbar",
};

export const label = (map: Record<string, string>, key: string) => map[key] ?? key.replaceAll("_", " ");
