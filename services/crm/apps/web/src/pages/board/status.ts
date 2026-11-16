/**
 * Was eine Karte gerade bedeutet: Spalte (Schlüssel), Statuszeile, nächster Schritt und Markierungen.
 * Alles hier ist reine Darstellung; die Regeln selbst laufen auf dem Server.
 */
import type { IconName } from "../../components/Icon";
import type { Card, Stage } from "../Board";

export type StageKey = "anfrage" | "gebucht" | "nicht_erschienen" | "gefuehrt" | "angebot" | "nachfassen" | "nachgefasst" | "gewonnen" | "bezahlt" | "verloren";

export const STAGE_ORDER: StageKey[] = ["anfrage", "gebucht", "nicht_erschienen", "gefuehrt", "angebot", "nachfassen", "nachgefasst", "gewonnen", "bezahlt", "verloren"];

export interface FlowSettings {
  followUpDays: number;
  autoCloseDays: number;
  /** Wie oft nachfassen, bevor die Karte nach «Verloren» geht. */
  maxFollowUps: number;
}

export const DEFAULT_FLOW: FlowSettings = { followUpDays: 14, autoCloseDays: 60, maxFollowUps: 3 };

const NAME_HINTS: [string, StageKey][] = [
  ["nachgefasst", "nachgefasst"],
  ["nicht erschienen", "nicht_erschienen"],
  ["nachfassen", "nachfassen"],
  ["gebucht", "gebucht"],
  ["geführt", "gefuehrt"],
  ["gefuehrt", "gefuehrt"],
  ["angebot", "angebot"],
  ["gewonnen", "gewonnen"],
  ["bezahlt", "bezahlt"],
  ["verloren", "verloren"],
  ["anfrage", "anfrage"],
];

/** Schlüssel der Spalte: vom Server, sonst aus dem Namen, sonst aus der Reihenfolge. */
export function stageKeyOf(stage: Pick<Stage, "key" | "name" | "position" | "kind"> | undefined): StageKey | null {
  if (!stage) return null;
  if (stage.key && (STAGE_ORDER as string[]).includes(stage.key)) return stage.key as StageKey;
  const name = stage.name.toLowerCase();
  for (const [hint, key] of NAME_HINTS) if (name.includes(hint)) return key;
  if (stage.kind === "lost") return "verloren";
  return STAGE_ORDER[stage.position - 1] ?? null;
}

export const isClosedKey = (key: StageKey | null) => key === "bezahlt" || key === "verloren";

/** Farben im Stil der Website: Petrol über Blau, Violett und Bernstein zu Pink und Grün. */
export const STAGE_COLOR: Record<StageKey, string> = {
  anfrage: "#3A7C93",
  gebucht: "#4F6FCB",
  nicht_erschienen: "#B23A48",
  gefuehrt: "#7B5EC6",
  angebot: "#A96C08",
  nachfassen: "#B4532A",
  nachgefasst: "#8A6D3B",
  gewonnen: "#E0145A",
  bezahlt: "#23855A",
  verloren: "#7A716B",
};

export interface StageInfo {
  /** Kurzer Titel, der auch in schmalen Spalten ganz lesbar ist. */
  title: string;
  /** Standardname auf dem Server; nur dann wird der kurze Titel gezeigt. */
  serverName: string;
  /** Ziffer im Ablauf oder Symbol für Nebenspalten. */
  step: string | null;
  icon: IconName | null;
  /** Wer ist dran? */
  turn: string;
  /** Was die Spalte bedeutet, in einem Satz. */
  hint: (s: FlowSettings) => string;
  /** Ausführlicher für die Hilfe. */
  help: (s: FlowSettings) => string;
}

export const STAGE_INFO: Record<StageKey, StageInfo> = {
  anfrage: {
    title: "Neue Anfrage",
    serverName: "Neue Anfrage",
    step: "1",
    icon: null,
    turn: "Wir sind dran",
    hint: () => "Noch kein Termin – zum Kennenlerngespräch einladen",
    help: () => "Eine Anfrage ist da (Formular, Mail oder von Hand), aber es gibt noch keinen Termin. Nächster Schritt: zum Kennenlerngespräch einladen.",
  },
  gebucht: {
    title: "Gespräch gebucht",
    serverName: "Kennenlerngespräch gebucht",
    step: "2",
    icon: null,
    turn: "Termin steht",
    hint: () => "Kennenlerngespräch ist gebucht, findet noch statt",
    help: () => "Sie hat ein Kennenlerngespräch gebucht. Auf der Karte steht der Termin. Nach dem Gespräch wandert die Karte von selbst weiter.",
  },
  nicht_erschienen: {
    title: "Nicht erschienen",
    serverName: "Nicht erschienen",
    step: null,
    icon: "alert",
    turn: "Wir sind dran",
    hint: () => "Nicht zum Kennenlerngespräch erschienen – neuen Termin anbieten",
    help: (s) =>
      `Hier landet eine Karte, wenn sie nicht zum Kennenlerngespräch erschienen ist (Zoom, Calendly oder Knopf «Nicht erschienen»). Nächster Schritt: ihr einen neuen Termin anbieten; ist die Erinnerung in den Einstellungen eingeschaltet, bekommt sie automatisch eine Mail mit dem Buchungslink. Bucht sie neu, wandert die Karte von selbst nach «Gespräch gebucht». Ohne jede Aktivität geht sie nach ${s.autoCloseDays} Tagen nach «Verloren».`,
  },
  gefuehrt: {
    title: "Gespräch geführt",
    serverName: "Kennenlerngespräch geführt",
    step: "3",
    icon: null,
    turn: "Wir sind dran",
    hint: () => "Gespräch hat stattgefunden – Angebot schicken",
    help: () => "Das Kennenlerngespräch hat stattgefunden, es ist aber noch kein Angebot verschickt. Nächster Schritt: Angebot schicken.",
  },
  angebot: {
    title: "Angebot verschickt",
    serverName: "Angebot verschickt",
    step: "4",
    icon: null,
    turn: "Antwort offen",
    hint: () => "Angebot ist verschickt – wir warten auf ihre Entscheidung",
    help: (s) => `Das Angebot ist verschickt, sie entscheidet. Kommt ${s.followUpDays} Tage lang nichts, wandert die Karte nach «Nachfassen».`,
  },
  nachfassen: {
    title: "Nachfassen",
    serverName: "Nachfassen",
    step: null,
    icon: "clock",
    turn: "Wir sind dran",
    hint: (s) => `Seit ${s.followUpDays} Tagen keine Reaktion – nachfragen`,
    help: (s) =>
      `Hier landet eine Karte automatisch, wenn ${s.followUpDays} Tage lang nichts passiert ist. Auf der Karte steht, nach welchem Schritt es stockt. Nächster Schritt: nachfragen. Kommt weiterhin nichts, geht sie nach ${s.autoCloseDays} Tagen ohne Aktivität nach «Verloren».`,
  },
  nachgefasst: {
    title: "Nachgefasst",
    serverName: "Nachgefasst",
    step: null,
    icon: "send",
    turn: "Antwort offen",
    hint: () => "Nachgefragt – wir warten auf ihre Antwort",
    help: (s) =>
      `Nach dem Nachfassen: Wir haben ihr geschrieben (Mail von uns oder automatische Erinnerung). Jetzt ist sie dran. Antwortet sie, kommt die Karte von selbst dorthin zurück, wo sie stehen blieb; bucht sie, nach «Gespräch gebucht». Kommt ${s.followUpDays} Tage nichts, wandert sie wieder nach «Nachfassen» für die nächste Runde, bis ${s.maxFollowUps}-mal nachgefasst wurde; danach geht sie nach «Verloren». Die Karte zeigt, die wievielte Runde es ist.`,
  },
  gewonnen: {
    title: "Gewonnen",
    serverName: "Gewonnen / Auftrag bestätigt",
    step: "5",
    icon: null,
    turn: "Läuft",
    hint: () => "Auftrag bestätigt – Zahlung noch nicht erfasst",
    help: () => "Der Auftrag wurde bestätigt. Die Zahlung ist in Bexio noch nicht erfasst.",
  },
  bezahlt: {
    title: "Bezahlt",
    serverName: "Bezahlt",
    step: "6",
    icon: null,
    turn: "Erledigt",
    hint: () => "Zahlung ist in Bexio erfasst",
    help: () => "Die Zahlung ist in Bexio erfasst. Die Karte kommt von selbst hierher.",
  },
  verloren: {
    title: "Verloren",
    serverName: "Verloren",
    step: null,
    icon: "x",
    turn: "Geschlossen",
    hint: (s) => `Selbst abgesagt oder ${s.autoCloseDays} Tage ohne Reaktion`,
    help: (s) => `Sie hat das Kennenlerngespräch selbst abgesagt, oder es kam ${s.autoCloseDays} Tage lang gar keine Reaktion. Meldet sie sich wieder, kommt die Karte von selbst zurück.`,
  },
};

/** Titel der Spalte: der kurze, solange der Name auf dem Server nicht geändert wurde. */
export function stageTitle(stage: Stage, key: StageKey | null): string {
  if (!key) return stage.name;
  const info = STAGE_INFO[key];
  return stage.name === info.serverName || stage.name === info.title ? info.title : stage.name;
}

/* ------------------------------------------------------------------ Datum */

const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const DAY_MS = 86_400_000;

const valid = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** «28.11.» – mit Jahr nur, wenn es nicht das laufende ist. */
export function shortDate(iso: string | null | undefined, now = new Date()): string {
  const d = valid(iso);
  if (!d) return "–";
  const base = `${d.getDate()}.${d.getMonth() + 1}.`;
  return d.getFullYear() === now.getFullYear() ? base : `${base}${d.getFullYear()}`;
}

const time = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** «Heute, 10:00», «Morgen, 10:00», «Do 28.11., 10:00». */
export function appointmentText(iso: string, now = new Date()): string {
  const d = valid(iso);
  if (!d) return "–";
  const diff = Math.round((startOfDay(d) - startOfDay(now)) / DAY_MS);
  if (diff === 0) return `Heute, ${time(d)}`;
  if (diff === 1) return `Morgen, ${time(d)}`;
  return `${WEEKDAYS[d.getDay()]} ${shortDate(iso, now)}, ${time(d)}`;
}

export function daysBetween(iso: string | null | undefined, now = new Date()): number {
  const d = valid(iso);
  return d ? Math.max(0, Math.floor((now.getTime() - d.getTime()) / DAY_MS)) : 0;
}

const sinceText = (days: number) => (days === 0 ? "seit heute" : days === 1 ? "seit 1 Tag" : `seit ${days} Tagen`);
const SinceText = (days: number) => (days === 0 ? "Seit heute" : days === 1 ? "Seit 1 Tag" : `Seit ${days} Tagen`);

/* ------------------------------------------------------------------ Markierungen */

export type FlagTone = "check" | "info" | "note";

export interface FlagInfo {
  /** Kurze Beschriftung auf der Karte. */
  label: string;
  tone: FlagTone;
  /** Erklärung beim Darüberfahren und in der Hilfe. */
  tip: string;
}

/** «Gespräch bestätigt» gibt es nicht mehr; alte Karten zeigen es nicht. */
const HIDDEN_FLAGS = new Set(["Gespräch bestätigt"]);

export const FLAG_INFO: Record<string, FlagInfo> = {
  "Termin neu ansetzen": { label: "Termin neu ansetzen", tone: "check", tip: "Das Kennenlerngespräch findet nicht wie gebucht statt (von uns abgesagt oder sie möchte verschieben). Ihr muss ein neuer Termin angeboten werden." },
  "Termin abgesagt": { label: "Termin abgesagt", tone: "note", tip: "Sie hat das Kennenlerngespräch selbst abgesagt und nicht verschoben. Bucht sie neu, kommt die Karte von selbst zurück." },
  "ohne Rückmeldung": { label: "Ohne Rückmeldung", tone: "note", tip: "Automatisch nach «Verloren» verschoben, weil lange keine Aktivität kam." },
  "Rechnung storniert": { label: "Rechnung storniert", tone: "note", tip: "Die einzige Rechnung wurde in Bexio storniert und es ist kein Coaching-Termin gebucht. Eine neue Rechnung, Buchung oder Zahlung holt die Karte zurück." },
  "nicht erschienen": { label: "Nicht erschienen", tone: "check", tip: "Sie ist nicht zum Termin erschienen." },
  nachgefasst: { label: "Eingeladen", tone: "info", tip: "Die Einladung zum Kennenlerngespräch ist verschickt. Jetzt ist sie dran mit Buchen." },
  "Unterlagen eingegangen": { label: "Unterlagen da", tone: "info", tip: "Sie hat nach dem Angebot Unterlagen (Anhang) geschickt." },
  "aus Mail erkannt": { label: "Aus Mail", tone: "info", tip: "Die Karte entstand aus einer Angebots- oder Zusage-Mail. Es gab keine Anfrage über das Formular." },
  "Absender nicht bestätigt": { label: "Absender prüfen", tone: "check", tip: "Der Absender der Anfrage-Mail liess sich nicht bestätigen. Bitte kurz prüfen, ob die Anfrage echt ist." },
  "Budget prüfen": { label: "Budget prüfen", tone: "check", tip: "Die Budget-Angabe aus dem Formular liess sich nicht eindeutig lesen. Bitte das Budget auf der Karte prüfen." },
};

/** Reihenfolge der Markierungen in der Hilfe. */
export const FLAG_ORDER = ["nachgefasst", "Termin neu ansetzen", "Termin abgesagt", "nicht erschienen", "ohne Rückmeldung", "Rechnung storniert", "Unterlagen eingegangen", "aus Mail erkannt", "Absender nicht bestätigt", "Budget prüfen"];

export const flagInfo = (flag: string): FlagInfo => FLAG_INFO[flag] ?? { label: flag, tone: "note", tip: flag };

/* ------------------------------------------------------------------ Statuszeile */

/** todo = wir sind dran · date = Termin steht · wait = sie ist dran · late = stockt · ok = erledigt · closed = geschlossen */
export type StatusTone = "todo" | "date" | "wait" | "late" | "ok" | "closed";

export interface CardStatus {
  /** Die eine Zeile auf der Karte. */
  text: string;
  tone: StatusTone;
  icon: IconName;
  /** Wer ist dran, in Worten. */
  turn: string;
  /** Was als Nächstes passiert oder zu tun ist. */
  next: string;
  /** Markierungen, die die Statuszeile schon ausdrückt (kein eigenes Schild nötig). */
  covered: string[];
}

export type StatusCard = Pick<Card, "flags" | "stageSince" | "lastActivityAt" | "closedAt" | "nextBookingAt" | "nextBookingKind" | "lastBookingAt" | "lastBookingKind" | "cameFromStageId" | "paymentState" | "lastReminderAt" | "followUps">;

const AFTER: Partial<Record<StageKey, string>> = {
  anfrage: "nach Anfrage",
  gebucht: "nach Buchung",
  gefuehrt: "nach Gespräch",
  angebot: "nach Angebot",
  nachfassen: "nach Nachfassen",
  nachgefasst: "nach Nachfassen",
  gewonnen: "nach Zusage",
};

const TONE_ICON: Record<StatusTone, IconName> = { todo: "chevron", date: "calendar", wait: "clock", late: "alert", ok: "check", closed: "x" };

export function cardStatus(card: StatusCard, key: StageKey | null, stages: Stage[], settings: FlowSettings, now = new Date()): CardStatus {
  const has = (f: string) => card.flags.includes(f);
  const inStage = daysBetween(card.stageSince, now);
  const quiet = daysBetween(card.lastActivityAt ?? card.stageSince, now);
  const next = valid(card.nextBookingAt);
  const upcoming = next && next.getTime() >= now.getTime() - 2 * 3_600_000 ? card.nextBookingAt! : null;
  const cameFrom = card.cameFromStageId != null ? stageKeyOf(stages.find((s) => s.id === card.cameFromStageId)) : null;
  const after = cameFrom && cameFrom !== key ? AFTER[cameFrom] : undefined;
  const make = (tone: StatusTone, text: string, turn: string, nextStep: string, covered: string[] = []): CardStatus => ({ tone, text, icon: TONE_ICON[tone], turn, next: nextStep, covered });
  const reminded = card.lastReminderAt && valid(card.lastReminderAt) ? card.lastReminderAt : null;
  const closeAt = new Date((valid(card.lastActivityAt ?? card.stageSince) ?? now).getTime() + settings.autoCloseDays * DAY_MS).toISOString();

  switch (key) {
    case "anfrage":
      if (reminded) return make("wait", `Erinnerung am ${shortDate(reminded, now)} verschickt – wartet auf ihre Buchung`, "Antwort offen", `Sie bucht ein Kennenlerngespräch. Kommt ${settings.followUpDays} Tage nichts, wandert die Karte nach «Nachfassen».`, ["nachgefasst"]);
      if (has("nachgefasst")) return make("wait", `Eingeladen – wartet auf ihre Buchung`, "Antwort offen", `Sie bucht ein Kennenlerngespräch. Kommt ${settings.followUpDays} Tage nichts, wandert die Karte nach «Nachfassen».`, ["nachgefasst"]);
      return make("todo", inStage === 0 ? "Neu heute – noch kein Termin" : `Noch kein Termin · ${sinceText(inStage)}`, "Wir sind dran", "Zum Kennenlerngespräch einladen.");

    case "gebucht": {
      if (upcoming) return make("date", `Termin ${appointmentText(upcoming, now)}`, "Termin steht", "Das Kennenlerngespräch findet statt. Danach wandert die Karte von selbst nach «Gespräch geführt».");
      if (has("nicht erschienen")) return make("late", card.lastBookingAt ? `Nicht erschienen am ${shortDate(card.lastBookingAt, now)}` : "Nicht erschienen", "Wir sind dran", "Nachfragen und einen neuen Termin anbieten.", ["nicht erschienen"]);
      if (card.lastBookingAt) return make("todo", `Termin war am ${shortDate(card.lastBookingAt, now)} – Gespräch geführt?`, "Wir sind dran", "Hat das Gespräch stattgefunden? Dann die Karte nach «Gespräch geführt» ziehen.");
      return make("date", `Termin gebucht · ${sinceText(inStage)}`, "Termin steht", "Das Kennenlerngespräch findet statt. Danach wandert die Karte von selbst weiter.");
    }

    case "nicht_erschienen": {
      const missed = card.lastBookingAt && card.lastBookingKind !== "coaching" ? `Nicht erschienen am ${shortDate(card.lastBookingAt, now)}` : "Nicht erschienen";
      if (reminded)
        return make("wait", `${missed} · Erinnerung am ${shortDate(reminded, now)} verschickt`, "Antwort offen", `Sie bucht einen neuen Termin; dann wandert die Karte von selbst nach «Gespräch gebucht». Ohne neue Aktivität geht sie um den ${shortDate(closeAt, now)} nach «Verloren».`, ["nicht erschienen"]);
      return make("late", `${missed} – neuen Termin anbieten`, "Wir sind dran", "Ihr einen neuen Termin für das Kennenlerngespräch anbieten. Bucht sie neu, wandert die Karte von selbst nach «Gespräch gebucht».", ["nicht erschienen"]);
    }

    case "gefuehrt": {
      const talk = card.lastBookingAt && card.lastBookingKind !== "coaching" ? card.lastBookingAt : card.stageSince;
      return make("todo", `Gespräch am ${shortDate(talk, now)} – Angebot fehlt`, "Wir sind dran", "Angebot schicken. Sobald es verschickt ist, wandert die Karte von selbst weiter.");
    }

    case "angebot":
      return make(
        "wait",
        inStage === 0 ? "Angebot heute verschickt" : `Angebot ${sinceText(inStage)} offen`,
        "Antwort offen",
        `Sie entscheidet. Kommt ${settings.followUpDays} Tage keine Reaktion, wandert die Karte nach «Nachfassen».`,
      );

    case "nachfassen": {
      if (has("Termin neu ansetzen")) return make("todo", "Neuer Termin nötig – anbieten", "Wir sind dran", "Ihr einen neuen Termin für das Kennenlerngespräch anbieten (von uns abgesagt oder sie möchte verschieben).", ["Termin neu ansetzen"]);
      if (has("nicht erschienen"))
        return make(
          "late",
          card.lastBookingAt && card.lastBookingKind !== "coaching" ? `Nicht erschienen am ${shortDate(card.lastBookingAt, now)} – neuen Termin anbieten` : "Nicht erschienen – neuen Termin anbieten",
          "Wir sind dran",
          "Nachfragen und ihr einen neuen Termin für das Kennenlerngespräch anbieten. Bucht sie neu, kommt die Karte von selbst zurück in den Ablauf.",
          ["nicht erschienen"],
        );
      const rounds = card.followUps ?? 0;
      return make(
        "late",
        `${SinceText(quiet)} keine Antwort${rounds > 0 ? ` · ${rounds} von ${settings.maxFollowUps}× nachgefasst` : after ? ` · ${after}` : ""}`,
        "Wir sind dran",
        rounds > 0
          ? `Noch einmal nachfragen (Runde ${rounds + 1} von ${settings.maxFollowUps}). Meldet sie sich, kommt die Karte von selbst zurück in den Ablauf.`
          : `Nachfragen. Meldet sie sich, kommt die Karte von selbst zurück in den Ablauf. Ohne neue Aktivität geht sie um den ${shortDate(closeAt, now)} nach «Verloren».`,
      );
    }

    case "nachgefasst": {
      const rounds = Math.max(1, card.followUps ?? 0);
      const last = valid(card.lastActivityAt ?? card.stageSince) ?? now;
      const asked = reminded && valid(reminded)!.getTime() >= last.getTime() - 60_000 ? `Erinnerung am ${shortDate(reminded, now)}` : `am ${shortDate(last.toISOString(), now)}`;
      const nextAt = shortDate(new Date(last.getTime() + settings.followUpDays * DAY_MS).toISOString(), now);
      return make(
        "wait",
        `${rounds} von ${settings.maxFollowUps}× nachgefasst · ${asked} – wartet auf Antwort`,
        "Antwort offen",
        rounds < settings.maxFollowUps
          ? `Antwortet sie, kommt die Karte von selbst zurück in den Ablauf. Sonst wandert sie um den ${nextAt} wieder nach «Nachfassen» für Runde ${rounds + 1}.`
          : `Das war die letzte Runde. Antwortet sie nicht, geht die Karte um den ${nextAt} nach «Verloren».`,
        ["nachgefasst"],
      );
    }

    case "gewonnen": {
      if (upcoming) return make("ok", `${card.nextBookingKind === "kennenlernen" ? "Zugesagt" : "Coaching läuft"} · nächster Termin ${shortDate(upcoming, now)}`, "Läuft", "Die Karte wandert nach «Bezahlt», sobald die Zahlung in Bexio erfasst ist.");
      if (card.lastBookingAt && card.lastBookingKind === "coaching") return make("ok", `Coaching läuft · letzter Termin ${shortDate(card.lastBookingAt, now)}`, "Läuft", "Die Karte wandert nach «Bezahlt», sobald die Zahlung in Bexio erfasst ist.");
      return make("ok", `Zugesagt am ${shortDate(card.stageSince, now)} – Zahlung offen`, "Läuft", "Die Karte wandert nach «Bezahlt», sobald die Zahlung in Bexio erfasst ist.");
    }

    case "bezahlt":
      return make("ok", `Bezahlt am ${shortDate(card.closedAt ?? card.stageSince, now)}`, "Erledigt", "Nichts mehr zu tun.");

    case "verloren": {
      const when = shortDate(card.closedAt ?? card.stageSince, now);
      const back = "Meldet sie sich oder bucht sie neu, kommt die Karte von selbst zurück.";
      const backStrict = "Schickt sie eine neue Anfrage, bucht sie neu oder kommt ein Angebot oder eine Zahlung, kommt die Karte von selbst zurück. Eine blosse Antwort reicht nicht.";
      if (has("Rechnung storniert")) return make("closed", `Rechnung storniert am ${when}`, "Geschlossen", backStrict, ["Rechnung storniert"]);
      if (has("Termin abgesagt")) return make("closed", `Abgesagt am ${when}`, "Geschlossen", back, ["Termin abgesagt"]);
      if (has("ohne Rückmeldung")) return make("closed", `Keine Rückmeldung · geschlossen am ${when}`, "Geschlossen", `${after ? `Keine Reaktion mehr ${after}. ` : ""}${back}`, ["ohne Rückmeldung"]);
      if (has("nicht erschienen")) return make("closed", `Nicht erschienen · geschlossen am ${when}`, "Geschlossen", back, ["nicht erschienen"]);
      return make("closed", `Verloren am ${when}${after ? ` · ${after}` : ""}`, "Geschlossen", back);
    }

    default:
      return make("wait", `In dieser Spalte ${sinceText(inStage)}`, "", "");
  }
}

/** Markierungen, die als Schild erscheinen: ohne veraltete und ohne die, die schon in der Statuszeile stehen. */
export function visibleFlags(flags: string[], status: CardStatus): string[] {
  return flags.filter((f) => !HIDDEN_FLAGS.has(f) && !status.covered.includes(f));
}

/** Alle Markierungen der Karte, die erklärt werden sollen (ohne veraltete). */
export const knownFlags = (flags: string[]) => flags.filter((f) => !HIDDEN_FLAGS.has(f));
