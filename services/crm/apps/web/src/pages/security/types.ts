/** Antworten der Admin-Operationen der Sicherheitszentrale. Alle Texte darin stammen von aussen: nur als Text anzeigen. */

export type StatsRange = "24h" | "7d" | "30d";
export type SeverityLevel = "info" | "warn" | "high";
export type StatusClass = "2xx" | "3xx" | "4xx" | "5xx";

/** admin.overview (Zähler für die Reiter). */
export type Overview = Record<string, number>;

/** admin.security.stats */
export interface SecurityStats {
  range: StatsRange;
  from: string;
  to: string;
  bucket: "hour" | "day";
  totals: {
    requests: number;
    uniqueIps: number;
    countries: number;
    rejected: number;
    rateLimited: number;
    serverErrors: number;
    loginsOk: number;
    loginsFailed: number;
    openAlerts: number;
    activeSessions: number;
    pendingDevices: number;
  };
  /** Lückenlos, älteste zuerst. */
  series: { at: string; requests: number; rejected: number; uniqueIps: number }[];
  topIps: { ip: string; country: string | null; requests: number; rejected: number; loginsFailed: number; lastSeen: string; users: string[] }[];
  topCountries: { country: string | null; requests: number; uniqueIps: number }[];
  topPaths: { path: string; requests: number; rejected: number }[];
  /** Letzte Warnungen (Tabelle alerts) mit Grund und Einzelheiten. */
  recent: {
    id: number;
    kind: string;
    title?: string;
    status?: string;
    severity: SeverityLevel;
    ip: string | null;
    country: string | null;
    user: string | null;
    why?: string;
    facts?: { label: string; value: string; ip?: boolean }[];
    createdAt: string;
  }[];
  ingest: { enabled: boolean; lastLineAt: string | null; lastRunAt: string | null; lastError: string | null; retentionDays: number };
  /** Server-Überwachung (Ereignisse des Weiterleiters auf dem Server). */
  host: { enabled: boolean; lastHeartbeatAt: string | null; lastEventAt: string | null; lastError: string | null };
  /** Mail-Warnungen an die Superadmins. */
  mail: { enabled: boolean; lastSentAt: string | null; lastError: string | null };
}

/** Eine Zeile aus admin.connections.list (auch in admin.ip.detail → recent). */
export interface Connection {
  id: number;
  at: string;
  ip: string;
  country: string | null;
  method: string;
  path: string;
  status: number;
  bytes: number | null;
  durationMs: number | null;
  userAgent: string | null;
  cfRay: string | null;
}

export interface ConnectionsFilter {
  ip?: string;
  country?: string;
  status?: StatusClass;
  method?: string;
  path?: string;
  from?: string;
  to?: string;
}

export interface ConnectionsPage {
  items: Connection[];
  nextBefore: number | null;
}

/** admin.ip.detail */
export interface IpDetail {
  ip: string;
  firstSeen: string | null;
  lastSeen: string | null;
  requests: number;
  rejected: number;
  countries: { country: string | null; requests: number }[];
  userAgents: { userAgent: string | null; requests: number }[];
  statuses: { status: number; requests: number }[];
  paths: { path: string; requests: number }[];
  events: { id: number; kind: string; severity: SeverityLevel; user: string | null; createdAt: string; details: unknown }[];
  users: { id: string; name: string; lastSeen: string | null }[];
  devices: { id: string; name: string; user: string | null; status: string; lastSeenAt: string | null }[];
  recent: Connection[];
}

/** Eine Zeile aus admin.security.search */
export interface SecurityEvent {
  id: number;
  kind: string;
  severity: SeverityLevel;
  userId: string | null;
  user: string | null;
  deviceId: string | null;
  ip: string | null;
  country: string | null;
  userAgent: string | null;
  createdAt: string;
  details: unknown;
}

export interface EventSearch {
  kind?: string;
  kindPrefix?: string;
  severity?: SeverityLevel;
  ip?: string;
  userId?: string;
  from?: string;
  to?: string;
}

export interface EventsPage {
  items: SecurityEvent[];
  nextBefore: number | null;
  /** Alle vorkommenden Arten (für die Auswahl). */
  kinds: string[];
}

/* ---------- Filterzustand der Reiter (nur Oberfläche) ---------- */

export type Period = "1h" | "24h" | "7d" | "30d" | "all" | "custom";

export interface ConnectionsDraft {
  period: Period;
  /** datetime-local, nur bei period = "custom" */
  from: string;
  to: string;
  ip: string;
  country: string;
  status: "" | StatusClass;
  method: string;
  path: string;
}

export interface LoginsDraft {
  result: "" | "ok" | "failed";
  ip: string;
}

export interface LogDraft {
  kind: string;
  severity: "" | SeverityLevel;
  ip: string;
  period: Period;
  from: string;
  to: string;
}

/** admin.devices.list */
export interface DeviceRow {
  id: string;
  user: string | null;
  role: string | null;
  name: string;
  userAgent: string;
  fingerprint: string;
  status: string;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  lastCountry: string | null;
}

/** admin.sessions.list */
export interface SessionRow {
  ref: string;
  user: string;
  device: string;
  deviceId?: string;
  createdAt: string;
  lastActiveAt: string;
  ip: string | null;
  current: boolean;
}

/** admin.alerts.list */
export interface AlertRow {
  id: number;
  severity: string;
  title: string;
  status: string;
  /** Art des auslösenden Ereignisses, z. B. host.anmeldung. */
  kind?: string | null;
  /** Warum gemeldet, in einem Satz. */
  why?: string;
  /** Wer, wann, von wo, was. */
  facts?: { label: string; value: string; ip?: boolean }[];
  note?: string | null;
  createdAt: string;
}

/** admin.access.list */
export interface AccessRow {
  id: number;
  user: string;
  kind: string;
  deal: string | null;
  createdAt: string;
}
