/**
 * Sicherheitsprotokoll mit Verkettung: Jeder Eintrag enthält die
 * Prüfsumme des vorherigen. Wird ein Eintrag verändert oder gelöscht, bricht die Kette.
 */
import { and, asc, desc, eq, gt, gte, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import { concat, constantTimeEqual, utf8 } from "@crm/crypto";
import type { Db } from "../db.ts";

export type Severity = "info" | "warn" | "high";

export interface SecurityEventInput {
  kind: string;
  severity: Severity;
  userId?: string | null;
  deviceId?: string | null;
  ip?: string | null;
  country?: string | null;
  userAgent?: string | null;
  details?: Record<string, unknown>;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface AlertDef {
  /** Übliche Stufe (gespeichert wird die Stufe des Ereignisses). */
  severity: Severity;
  title: string;
  /**
   * Auch per Mail (mail/alerts.ts)? Nur, was auf einen Angriff hinweisen kann oder eine Handlung braucht. Alle
   * anderen Warnungen stehen nur in der Sicherheitszentrale.
   */
  mail: boolean;
  /**
   * Nur in diesen Fällen eine Warnung; ohne Bedingung bei jedem Ereignis dieser Art. Läuft in derselben Transaktion
   * vor dem Eintrag (sieht ihn also noch nicht) und entscheidet nur über die Warnung, nie über den Eintrag selbst.
   */
  when?: (tx: Tx, input: SecurityEventInput, createdAt: Date) => Promise<boolean>;
}

/** So lange gilt eine Adresse nach einer erfolgreichen Anmeldung am Server als bekannt. */
export const KNOWN_HOST_IP_DAYS = 90;

/**
 * Anmeldung am Server (SSH, Konsole): Warnung nur ohne IP-Adresse (Konsole) oder bei einer erfolgreichen Anmeldung
 * von einer Adresse, von der in den letzten 90 Tagen keine erfolgreiche Anmeldung kam. Anmeldungen von bekannten
 * Adressen und fehlgeschlagene stehen nur im Protokoll. Die Abfrage ist begrenzt (Index auf ip, created_at, eine
 * Zeile). Unbekanntes Ergebnis (success null, kommt vom Weiterleiter nicht vor) zählt wie fehlgeschlagen.
 */
async function hostLoginAlerts(tx: Tx, input: SecurityEventInput, createdAt: Date): Promise<boolean> {
  if (!input.ip) return true;
  if (input.details?.success !== true) return false;
  const e = schema.securityEvents;
  const since = new Date(createdAt.getTime() - KNOWN_HOST_IP_DAYS * 86_400_000);
  const [known] = await tx
    .select({ id: e.id })
    .from(e)
    .where(and(eq(e.ip, input.ip), eq(e.kind, "host.anmeldung"), gte(e.createdAt, since), sql`${e.details}->>'success' = 'true'`))
    .limit(1);
  return !known;
}

/**
 * Geschützte Datei: keine Warnung, wenn ein Programm in einem CRM-Container die Geheimnisse liest, die in diesen
 * Container eingehängt sind (Start der Container, CLI über docker compose exec; Weiterleiter: detail „im
 * Container“). Zugriffe direkt auf dem Server, auch verweigerte im Container, bleiben eine Warnung.
 */
async function hostFileAlerts(_tx: Tx, input: SecurityEventInput): Promise<boolean> {
  return input.details?.detail !== "im Container";
}

/**
 * Ereignisse, die eine Warnung an die Superadmins auslösen. Jede Warnung steht in der
 * Sicherheitszentrale; per Mail nur die mit mail: true.
 */
const ALERTS: Record<string, AlertDef> = {
  "device.pending": { severity: "warn", title: "Neues Gerät wartet auf Freigabe", mail: true }, // braucht eine Freigabe
  "login.new_country": { severity: "warn", title: "Anmeldung aus einem neuen Land", mail: true },
  "account.locked": { severity: "high", title: "Konto nach Fehlversuchen vorübergehend gesperrt", mail: true },
  "recovery.used": { severity: "high", title: "Notfall-Code verwendet", mail: true },
  "access.bulk": { severity: "high", title: "Auffällig viele geöffnete Karten in kurzer Zeit", mail: true },
  "passkey.counter_regression": { severity: "high", title: "Passkey möglicherweise kopiert", mail: true },
  "app.signature_invalid": { severity: "high", title: "App-Version mit ungültiger Signatur gemeldet", mail: true },
  "chain.broken": { severity: "high", title: "Sicherheitsprotokoll wurde verändert", mail: true },
  "user.role_changed": { severity: "warn", title: "Rolle eines Kontos geändert", mail: true },
  "user.deleted": { severity: "warn", title: "Konto gelöscht", mail: true },
  // Kein Angriff, aber ein Zeichen, dass eine Regel fehlt (ops/manualMoves.ts), höchstens einmal in 7 Tagen
  "board.manual_moves": { severity: "warn", title: "Auffällig viele Karten von Hand verschoben", mail: true },
  // Nur in der Sicherheitszentrale: eigene Handlungen der Superadmins bzw. Rauschen aus dem Internet.
  "settings.secret_changed": { severity: "warn", title: "Zugangsdaten in den Einstellungen geändert", mail: false },
  "bexio.connected": { severity: "warn", title: "Bexio-Verbindung hergestellt", mail: false },
  "scan.suspected": { severity: "warn", title: "Auffällig viele abgelehnte Anfragen von einer Adresse", mail: false },
  // Server-Überwachung (security/hostAudit.ts). Alle Ereignisse stehen im Protokoll, Warnungen nur nach den Bedingungen.
  "host.datei": { severity: "high", title: "Zugriff auf eine geschützte Datei auf dem Server", mail: true, when: hostFileAlerts },
  "host.anmeldung": { severity: "warn", title: "Anmeldung am Server", mail: true, when: hostLoginAlerts },
  "host.ueberwachung": { severity: "high", title: "Server-Überwachung geändert oder gestoppt", mail: true },
  "host.stumm": { severity: "high", title: "Server-Überwachung meldet sich nicht", mail: true },
  "host.flut": { severity: "high", title: "Sehr viele Ereignisse auf dem Server", mail: true },
};

/** Arten, die (je nach Bedingung) eine Warnung auslösen. */
export const ALERT_KINDS: readonly string[] = Object.keys(ALERTS);
/** Arten, deren Warnungen auch per Mail gehen. */
export const MAIL_ALERT_KINDS: readonly string[] = ALERT_KINDS.filter((k) => ALERTS[k]!.mail);

/**
 * Bedingung einer Warnung prüfen, in einem eigenen Sicherungspunkt: Schlägt die Prüfung fehl, gilt sie als erfüllt
 * (lieber eine Warnung zu viel), und der Eintrag ins Protokoll geht trotzdem durch.
 */
async function alertWanted(tx: Tx, def: AlertDef, input: SecurityEventInput, createdAt: Date): Promise<boolean> {
  if (!def.when) return true;
  const when = def.when;
  try {
    return await tx.transaction((sp) => when(sp, input, createdAt));
  } catch {
    return true;
  }
}

/** Eine Warnung mit dem auslösenden Ereignis. Die Details stammen vom Ereignis selbst (keine Kundendaten). */
export interface AlertInfo {
  id: number;
  severity: Severity;
  title: string;
  createdAt: Date;
  event: {
    id: number;
    kind: string;
    userId: string | null;
    ip: string | null;
    country: string | null;
    details: Record<string, unknown>;
  };
}

/** Zustand eines Notifiers für die Sicherheitszentrale (nur der Mail-Versand hat einen). */
export interface NotifierStatus {
  enabled: boolean;
  lastSentAt: string | null;
  lastError: string | null;
}

export interface Notifier {
  /**
   * Bekommt nur Warnungen, die per Mail gehen (ALERTS mit mail: true). Darf nicht lange warten und wirft nie in
   * record() hinein (Fehler werden dort ohnehin verschluckt).
   */
  notify(alert: AlertInfo): Promise<void>;
  status?(): NotifierStatus;
}

/** Notifier, der die Mail-Warnungen nur auf die Konsole schreibt, ohne Kundendaten (im Betrieb mail/alerts.ts). */
export const consoleNotifier: Notifier = {
  async notify(alert) {
    console.warn(`[Warnung ${alert.severity}] ${alert.title} (#${alert.id})`);
  },
};

const GENESIS = new Uint8Array(32);

/**
 * JSON mit sortierten Schlüsseln. Die Datenbank (jsonb) speichert Schlüssel in eigener
 * Reihenfolge; ohne Sortierung ergäbe ein gelesener Eintrag eine andere Prüfsumme.
 */
/**
 * Einzelne Ersatzzeichen (lone surrogates) speichert die Datenbank als U+FFFD. Damit ein solcher Eintrag
 * später wieder dieselbe Prüfsumme ergibt, wird schon beim Berechnen gleich ersetzt (wie String.toWellFormed).
 */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(wellFormed(k))}:${stableJson(v)}`).join(",")}}`;
  }
  if (typeof value === "string") return JSON.stringify(wellFormed(value));
  return JSON.stringify(value) ?? "null";
}

function canonical(e: SecurityEventInput, createdAt: Date): Uint8Array {
  return utf8(
    stableJson([
      e.kind,
      e.severity,
      e.userId ?? null,
      e.deviceId ?? null,
      e.ip ?? null,
      e.country ?? null,
      e.userAgent ?? null,
      e.details ?? {},
      createdAt.toISOString(),
    ]),
  );
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(data)));
}

export class SecurityLog {
  constructor(
    private readonly db: Db,
    private readonly notifier: Notifier = consoleNotifier,
  ) {}

  async record(input: SecurityEventInput): Promise<number> {
    const createdAt = new Date(Math.floor(Date.now() / 1000) * 1000); // auf Sekunden, damit die Prüfsumme stabil bleibt
    const { id, alertRow, mail } = await this.db.transaction(async (tx) => {
      // Einträge strikt nacheinander, damit die Kette eindeutig bleibt.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(424242)`);
      // Warnung ja oder nein: vor dem Eintrag, damit eine Bedingung wie „erste Anmeldung von dieser Adresse“ den
      // neuen Eintrag nicht mitzählt. Ändert nichts an dem, was ins Protokoll kommt.
      const alertDef = Object.hasOwn(ALERTS, input.kind) ? ALERTS[input.kind] : undefined;
      const raise = alertDef ? await alertWanted(tx, alertDef, input, createdAt) : false;
      const [last] = await tx
        .select({ hash: schema.securityEvents.hash })
        .from(schema.securityEvents)
        .orderBy(desc(schema.securityEvents.id))
        .limit(1);
      const prevHash = last?.hash ?? GENESIS;
      const hash = await sha256(concat(prevHash, canonical(input, createdAt)));
      const [row] = await tx
        .insert(schema.securityEvents)
        .values({
          kind: input.kind,
          severity: input.severity,
          userId: input.userId ?? null,
          deviceId: input.deviceId ?? null,
          ip: input.ip ?? null,
          country: input.country ?? null,
          userAgent: input.userAgent ?? null,
          details: input.details ?? {},
          createdAt,
          prevHash,
          hash,
        })
        .returning({ id: schema.securityEvents.id });
      let alertRow: AlertInfo | undefined;
      if (alertDef && raise) {
        // Stufe des Ereignisses (bei den Server-Ereignissen je nach Fall verschieden, z. B. fehlgeschlagene
        // Anmeldung = hoch); ALERTS nennt die übliche Stufe.
        const [a] = await tx
          .insert(schema.alerts)
          .values({ securityEventId: row!.id, severity: input.severity, title: alertDef.title })
          .returning();
        alertRow = {
          id: a!.id,
          severity: a!.severity,
          title: a!.title,
          createdAt: a!.createdAt,
          event: {
            id: row!.id,
            kind: input.kind,
            userId: input.userId ?? null,
            ip: input.ip ?? null,
            country: input.country ?? null,
            details: input.details ?? {},
          },
        };
      }
      return { id: row!.id, alertRow, mail: Boolean(alertDef?.mail) };
    });
    // Weitergegeben (Mail) werden nur Warnungen mit mail: true; die anderen stehen nur in der Sicherheitszentrale.
    if (alertRow && mail) {
      try {
        await this.notifier.notify(alertRow);
      } catch {
        // Eine Warnung, die nicht weitergegeben werden kann, darf das Protokoll nie aufhalten.
      }
    }
    return id;
  }

  /** Zustand des Notifiers (Mail-Warnungen) für die Sicherheitszentrale; null, wenn er keinen kennt. */
  notifierStatus(): NotifierStatus | null {
    return this.notifier.status?.() ?? null;
  }

  /**
   * Prüft die gesamte Kette, in Portionen (wenig Arbeitsspeicher). Nach einer Löschung wegen Aufbewahrungsfrist
   * gilt der erste verbleibende Eintrag als Anker. Eine Bruchstelle beendet die Prüfung nicht: auch spätere
   * Veränderungen werden gefunden und gezählt.
   */
  async verifyChain(): Promise<{ ok: boolean; checked: number; brokenAtId?: number; breaks?: number }> {
    let prev: Uint8Array | null = null;
    let lastId = 0;
    let checked = 0;
    let firstBreak: number | undefined;
    let breaks = 0;
    for (;;) {
      const rows = await this.db.select().from(schema.securityEvents).where(gt(schema.securityEvents.id, lastId)).orderBy(asc(schema.securityEvents.id)).limit(1000);
      if (!rows.length) break;
      for (const row of rows) {
        let broken = Boolean(prev && !constantTimeEqual(prev, row.prevHash));
        if (!constantTimeEqual(await this.rowHash(row), row.hash)) broken = true;
        if (broken) {
          breaks++;
          firstBreak ??= row.id;
        }
        prev = row.hash;
        lastId = row.id;
        checked++;
      }
    }
    return breaks ? { ok: false, checked, brokenAtId: firstBreak, breaks } : { ok: true, checked };
  }

  private async rowHash(row: typeof schema.securityEvents.$inferSelect): Promise<Uint8Array> {
    {
      const expected = await sha256(
        concat(
          row.prevHash,
          canonical(
            {
              kind: row.kind,
              severity: row.severity,
              userId: row.userId,
              deviceId: row.deviceId,
              ip: row.ip,
              country: row.country,
              userAgent: row.userAgent,
              details: row.details as Record<string, unknown>,
            },
            row.createdAt,
          ),
        ),
      );
      return expected;
    }
  }
}
