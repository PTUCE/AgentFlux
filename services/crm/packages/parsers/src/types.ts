/** Eine Mail, wie der Abgleich sie an die Parser gibt: nur Kopfangaben, Text und Dateinamen der Anhänge. */
export interface MailInput {
  messageId: string;
  date: Date;
  from: string;
  fromName?: string | undefined;
  to: string[];
  cc: string[];
  subject: string;
  /** Reiner Text; liegt nur HTML vor, wird es vorher umgewandelt (htmlToText). */
  text: string;
  /** Nur die Dateinamen; Inhalte von Anhängen werden nie geöffnet. */
  attachments: string[];
  inReplyTo?: string | undefined;
  /** Kopfzeile List-Unsubscribe vorhanden (Newsletter, Massenmails). */
  bulk?: boolean | undefined;
  /** Kopfzeilen einer automatischen Antwort (Auto-Submitted, X-Autoreply, X-Autorespond, Precedence: auto_reply). */
  autoReply?: boolean | undefined;
  /**
   * Ergebnis der Absenderprüfung (sender.ts). Fehlt es, gilt ein Absender aus einer geschützten Domain
   * (eigene Domains, Calendly, Zoom) als nicht bestätigt: Die Mail bewegt dann keine Karte.
   */
  auth?: SenderAuth | undefined;
  /** Anzeigenamen der Empfänger je Adresse (klein geschrieben), soweit bekannt; nur für Vorschläge im Eingangskorb. */
  recipientNames?: Record<string, string> | undefined;
}

export type SenderGroup = "eigen" | "calendly" | "zoom";

/** Kopfzeilen für die Absenderprüfung, jeweils in der Reihenfolge in der Mail (oberste zuerst). */
export interface AuthHeaders {
  received?: string[] | undefined;
  xSpamStatus?: string[] | undefined;
  xHamReport?: string[] | undefined;
  xGetMessageSenderVia?: string[] | undefined;
  xAuthenticatedSender?: string[] | undefined;
}

export interface SenderAuth {
  /** Geschützte Domain des Absenders; null: gewöhnlicher Absender, keine Prüfung nötig. */
  group: SenderGroup | null;
  /** Absender bestätigt (nur bei group ≠ null von Bedeutung). */
  trusted: boolean;
  /** Woran bestätigt: Spamfilter meldet DMARC bestanden, Versand mit Anmeldung bei cyon, Ordner „Gesendet“ aus Thunderbird. */
  via: "dmarc" | "cyon" | "gesendet" | null;
  /** Kurzer Grund, wenn nicht bestätigt (Kennwort, keine Inhalte). */
  reason?: string | undefined;
}

export interface Origin {
  channel: "google" | "meta" | "organisch" | null;
  utmSource: string | null;
  utmMedium: string | null;
}

export type Parsed =
  | {
      kind: "anfrage";
      format: "beschriftet" | "unbeschriftet" | "kommentare";
      name: string;
      email: string;
      phone: string | null;
      concern: string | null;
      budgetRaw: string | null;
      quiz: Record<string, string>;
      origin: Origin;
      page: string | null;
    }
  | { kind: "anmeldung"; name: string | null; email: string | null }
  | {
      kind: "calendly";
      action: "neu" | "verschoben" | "abgesagt";
      event: "kennenlernen" | "coaching" | "andere";
      name: string | null;
      email: string | null;
      start: Date | null;
      meetingId: string | null;
      cancelledBy: string | null;
    }
  | { kind: "zoom_beitritt"; meetingId: string | null }
  | { kind: "angebot"; to: string[]; via: "anhang" | "betreff" }
  /** installment: Einzahlungsschein für eine weitere Rate (nicht die erste), siehe isInstallment. */
  | { kind: "zusage"; to: string[]; via: "anhang" | "betreff" | "text"; invoiceNumbers: string[]; slipNames: string[]; program: string | null; installment: boolean }
  | { kind: "einladung"; to: string[] }
  | { kind: "gesendet"; to: string[] }
  | { kind: "ignoriert"; reason: string }
  /** signed: Anhang mit unterschriebener Zusage (Vertrag, Anmeldung, Bestätigung), siehe isSignedConfirmation. */
  | { kind: "eingang"; from: string; hasAttachment: boolean; signed: boolean; meeting: MeetingNote };

export type ParsedKind = Parsed["kind"];

/** Was die Mail einer Person über einen Termin sagt: Absage, Wunsch zu verschieben, Problem mit Zoom (siehe meetingNote). */
export type MeetingNote = "absage" | "verschieben" | "technik" | null;
