import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Einstellungen kommen aus Umgebungsvariablen. Geheimnisse (Schlüssel) stehen
 * nie direkt darin, sondern nur Pfade zu Dateien im verschlüsselten Container.
 */
const ConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().min(1),
  /** JSON-Datei mit den Schlüsselpaaren des Servers für die Zusatzverschlüsselung. */
  SERVER_KEYS_FILE: z.string().min(1),
  /** Datei mit dem Schlüssel für die Feldverschlüsselung (Stufe 2), base64url, 32 Bytes. */
  FIELD_KEY_FILE: z.string().min(1),
  ORIGIN: z.string().url(),
  RP_ID: z.string().min(1),
  RP_NAME: z.string().default("AgentFlux CRM"),
  /**
   * Kopfzeile mit der echten Adresse der Besucherin. Wird nur ausgewertet, wenn die
   * Verbindung von einer vertrauenswürdigen Adresse kommt (Caddy, das Cloudflares
   * Zertifikat geprüft hat).
   */
  CLIENT_IP_HEADER: z.string().default("cf-connecting-ip"),
  COUNTRY_HEADER: z.string().default("cf-ipcountry"),
  TRUSTED_PROXY_IPS: z
    .string()
    .default("127.0.0.1,::1")
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)),
  /** Länge einer Sitzung ohne Aktivität und insgesamt. */
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(60),
  SESSION_MAX_HOURS: z.coerce.number().int().positive().default(12),
  /** Zeitfenster, in dem eine erneute Bestätigung mit Passkey gilt. */
  REAUTH_MINUTES: z.coerce.number().int().positive().default(5),
  MAX_DEVICES_PER_USER: z.coerce.number().int().positive().default(3),
  /**
   * Freigabe des ersten Geräts aus der Einrichtungs-Einladung: "ssh" = auf dem Server mit
   * device:approve (Betrieb), "auto" = sofort (nur lokale Tests, im Betrieb abgelehnt).
   */
  BOOTSTRAP_APPROVAL: z.enum(["ssh", "auto"]).default("ssh"),
  /**
   * Automatischer Abgleich mit echten Daten (Postfach, Calendly, Bexio): erst nach ausdrücklicher Freigabe
   * „1“. Bis dahin nur Probeläufe, die nichts speichern (CLI sync:probe).
   */
  SYNC_LIVE: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
  /**
   * Ordner mit dem Zugriffsprotokoll von Caddy (access.log, nur lesend eingehängt). Gesetzt: Der Server übernimmt
   * jede Anfrage ins Verbindungsprotokoll (Sicherheitszentrale, 90 Tage). Leer oder fehlend: aus.
   */
  CONNECTION_LOG_DIR: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  /**
   * Ordner mit der Ereignisdatei der Server-Überwachung (events.log, vom Weiterleiter auf dem Server geschrieben,
   * nur lesend eingehängt). Gesetzt: Der Server übernimmt die Ereignisse alle 3 Sekunden ins Sicherheitsprotokoll
   * und meldet, wenn 5 Minuten lang kein Lebenszeichen kommt. Leer oder fehlend: aus.
   */
  HOST_AUDIT_DIR: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Das Datenbankpasswort steht in einer Datei im verschlüsselten Container, nicht in einer
  // Umgebungsvariable: Docker speichert Umgebungsvariablen unverschlüsselt auf der Systemfestplatte.
  const resolved = { ...env };
  if (!resolved.RP_ID && resolved.ORIGIN) resolved.RP_ID = new URL(resolved.ORIGIN).hostname;
  if (!resolved.DATABASE_URL && resolved.DATABASE_URL_FILE) {
    resolved.DATABASE_URL = readFileSync(resolved.DATABASE_URL_FILE, "utf8").trim();
  }
  const parsed = ConfigSchema.safeParse(resolved);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Einstellungen unvollständig oder ungültig: ${fields}`);
  }
  if (parsed.data.NODE_ENV === "production" && parsed.data.BOOTSTRAP_APPROVAL !== "ssh") {
    throw new Error("BOOTSTRAP_APPROVAL=auto ist im Betrieb nicht erlaubt");
  }
  return parsed.data;
}
