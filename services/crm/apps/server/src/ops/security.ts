/**
 * Sicherheitszentrale: Kennzahlen, Verbindungsprotokoll, Detailansicht einer IP-Adresse und
 * Suche im Sicherheitsprotokoll. Nur Superadmins; Lesen braucht eine Passkey-Bestätigung innert 30 Minuten.
 * Alle Abfragen mit Parametern, alle Eingaben begrenzt, alle Zahlen als gewöhnliche JS-Zahlen.
 */
import { z } from "zod";
import { and, count, desc, eq, gte, inArray, isNull, lt, lte, sql, type SQL } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import { CONNECTION_SOURCE, RETENTION_DAYS } from "../security/connections.ts";
import { HOST_SOURCE } from "../security/hostAudit.ts";
import { alertFacts } from "../security/alertFacts.ts";
import { readValues } from "../settings/store.ts";
import { defineOp, type OpDef } from "./types.ts";

// ---------------------------------------------------------------- Hilfen

type Row = Record<string, unknown>;

/** Rohe Abfrage (mit Parametern); PostgreSQL liefert eine Liste, PGlite ein Objekt mit rows. */
async function rowsOf(db: Db, query: SQL): Promise<Row[]> {
  const res = (await db.execute(query)) as unknown;
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Row[];
}

/** Zahlen kommen je nach Treiber als Zahl oder Text (bigint, count). */
function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function text(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/** Zeitpunkte aus rohen Abfragen kommen als Millisekunden (siehe epochMs), damit beide Treiber gleich liefern. */
function isoFromMs(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}

const epochMs = (expr: SQL) => sql`(extract(epoch from ${expr}) * 1000)::float8`;
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const list = (values: string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/** Zeitpunkt aus source_state.cursor (ISO), sonst null. */
function cursorTime(cursor: Record<string, unknown>, key: string): string | null {
  const v = cursor[key];
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
}

/** Ist der Mailversand eingeschaltet und vollständig eingerichtet? (ohne das Passwort zu entschlüsseln) */
async function smtpReady(db: Db): Promise<boolean> {
  const values = await readValues(db, "smtp");
  if (!values.enabled || !values.host || !values.user) return false;
  const [secret] = await db.select({ name: schema.settingSecrets.name }).from(schema.settingSecrets).where(eq(schema.settingSecrets.name, "smtp.password"));
  return Boolean(secret);
}

function paged<T extends { id: number }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextBefore: rows.length > limit ? items[items.length - 1]!.id : null };
}

type ConnectionRow = typeof schema.connections.$inferSelect;

function connectionItem(r: ConnectionRow) {
  return {
    id: r.id,
    at: r.at.toISOString(),
    ip: r.ip,
    country: r.country,
    method: r.method,
    path: r.path,
    status: r.status,
    bytes: Number(r.bytes),
    durationMs: r.durationMs,
    userAgent: r.userAgent,
    cfRay: r.cfRay,
  };
}

// ---------------------------------------------------------------- Zeitfächer

const RANGES = {
  "24h": { ms: 24 * 3600_000, bucket: "hour" },
  "7d": { ms: 7 * 86_400_000, bucket: "hour" },
  "30d": { ms: 30 * 86_400_000, bucket: "day" },
} as const;

const zurich = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Zurich",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function zurichParts(d: Date) {
  const p: Record<string, number> = {};
  for (const part of zurich.formatToParts(d)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { year: p.year ?? 1970, month: p.month ?? 1, day: p.day ?? 1, hour: p.hour ?? 0, minute: p.minute ?? 0, second: p.second ?? 0 };
}

/** Abstand der Schweizer Ortszeit zu UTC in Millisekunden (Winter 1 h, Sommer 2 h). */
function zurichOffsetMs(d: Date): number {
  const p = zurichParts(d);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(d.getTime() / 1000) * 1000;
}

/** Mitternacht (Schweizer Zeit) des Tages, in den d fällt. Die Zeitumstellung liegt nie um Mitternacht. */
export function startOfZurichDay(d: Date): Date {
  const p = zurichParts(d);
  const midnightAsUtc = Date.UTC(p.year, p.month - 1, p.day);
  let t = midnightAsUtc - zurichOffsetMs(new Date(midnightAsUtc));
  t = midnightAsUtc - zurichOffsetMs(new Date(t));
  return new Date(t);
}

/**
 * Anfänge aller Fächer von dem, in das from fällt, bis zu dem, in das to fällt (erstes und letztes nur teilweise).
 * Stunden: volle Stunden (die Schweizer Zeit weicht um ganze Stunden von UTC ab). Tage: Mitternacht Schweizer Zeit.
 */
export function bucketStarts(from: Date, to: Date, bucket: "hour" | "day"): Date[] {
  const starts: Date[] = [];
  let t = bucket === "hour" ? new Date(Math.floor(from.getTime() / 3600_000) * 3600_000) : startOfZurichDay(from);
  while (t.getTime() <= to.getTime() && starts.length < 1000) {
    starts.push(t);
    t = bucket === "hour" ? new Date(t.getTime() + 3600_000) : startOfZurichDay(new Date(t.getTime() + 26 * 3600_000));
  }
  return starts;
}

// ---------------------------------------------------------------- Eingaben

const isoDate = z.iso.datetime({ offset: true });
const ipSchema = z.string().trim().min(1).max(64);
const beforeSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const limitSchema = z.number().int().min(1).max(500).default(100);

// ---------------------------------------------------------------- Aktionen

export const securityOps: Record<string, OpDef<any>> = {
  /** Kennzahlen für die Übersicht der Sicherheitszentrale. */
  "admin.security.stats": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({ range: z.enum(["24h", "7d", "30d"]) }).strict(),
    async run(ctx, { range }) {
      const db = ctx.s.db;
      const to = new Date();
      const from = new Date(to.getTime() - RANGES[range].ms);
      const bucket = RANGES[range].bucket;
      const inRange = sql`at >= ${ts(from)} AND at <= ${ts(to)}`;
      const eventsInRange = sql`created_at >= ${ts(from)} AND created_at <= ${ts(to)}`;
      const starts = bucketStarts(from, to, bucket);
      const one = async (q: Promise<{ value: number }[]>) => num((await q)[0]?.value);

      const [totalsRows, loginRows, seriesRows, ipRows, countryRows, pathRows, openAlerts, activeSessions, pendingDevices, recentRows, stateRows, hostRows, mailReady] =
        await Promise.all([
          rowsOf(
            db,
            sql`SELECT count(*)::int AS requests, count(DISTINCT ip)::int AS unique_ips, count(DISTINCT country)::int AS countries,
                       count(*) FILTER (WHERE status >= 400)::int AS rejected, count(*) FILTER (WHERE status = 429)::int AS rate_limited,
                       count(*) FILTER (WHERE status >= 500)::int AS server_errors
                FROM connections WHERE ${inRange}`,
          ),
          rowsOf(
            db,
            sql`SELECT count(*) FILTER (WHERE kind = 'login.ok')::int AS ok, count(*) FILTER (WHERE kind = 'login.failed')::int AS failed
                FROM security_events WHERE kind IN ('login.ok', 'login.failed') AND ${eventsInRange}`,
          ),
          rowsOf(
            db,
            sql`SELECT width_bucket(at, ARRAY[${sql.join(starts.map(ts), sql`, `)}]) AS b, count(*)::int AS requests,
                       count(*) FILTER (WHERE status >= 400)::int AS rejected, count(DISTINCT ip)::int AS unique_ips
                FROM connections WHERE ${inRange} GROUP BY 1`,
          ),
          rowsOf(
            db,
            sql`SELECT ip, count(*)::int AS requests, count(*) FILTER (WHERE status >= 400)::int AS rejected, ${epochMs(sql`max(at)`)} AS last_seen
                FROM connections WHERE ${inRange} AND ip IS NOT NULL GROUP BY ip ORDER BY requests DESC, ip LIMIT 10`,
          ),
          rowsOf(
            db,
            sql`SELECT country, count(*)::int AS requests, count(DISTINCT ip)::int AS unique_ips
                FROM connections WHERE ${inRange} GROUP BY country ORDER BY requests DESC, country NULLS LAST LIMIT 10`,
          ),
          rowsOf(
            db,
            sql`SELECT path, count(*)::int AS requests, count(*) FILTER (WHERE status >= 400)::int AS rejected
                FROM connections WHERE ${inRange} GROUP BY path ORDER BY requests DESC, path LIMIT 10`,
          ),
          one(db.select({ value: count() }).from(schema.alerts).where(eq(schema.alerts.status, "offen"))),
          one(db.select({ value: count() }).from(schema.sessions).where(and(isNull(schema.sessions.endedAt), gte(schema.sessions.expiresAt, new Date())))),
          one(db.select({ value: count() }).from(schema.devices).where(eq(schema.devices.status, "pending"))),
          // Letzte Warnungen: echte Warnungen (Tabelle alerts) mit ihrem Ereignis, nicht jede Zeile der Stufe „Warnung“
          db
            .select({
              id: schema.alerts.id,
              title: schema.alerts.title,
              status: schema.alerts.status,
              severity: schema.alerts.severity,
              kind: schema.securityEvents.kind,
              ip: schema.securityEvents.ip,
              country: schema.securityEvents.country,
              userId: schema.securityEvents.userId,
              details: schema.securityEvents.details,
              eventAt: schema.securityEvents.createdAt,
              user: schema.users.name,
              createdAt: schema.alerts.createdAt,
            })
            .from(schema.alerts)
            .leftJoin(schema.securityEvents, eq(schema.securityEvents.id, schema.alerts.securityEventId))
            .leftJoin(schema.users, eq(schema.users.id, schema.securityEvents.userId))
            .orderBy(desc(schema.alerts.id))
            .limit(15),
          db.select().from(schema.sourceState).where(eq(schema.sourceState.source, CONNECTION_SOURCE)),
          db.select().from(schema.sourceState).where(eq(schema.sourceState.source, HOST_SOURCE)),
          smtpReady(db),
        ]);

      // Zusatzangaben zu den häufigsten Adressen: Land der letzten Anfrage, fehlgeschlagene Anmeldungen, Personen.
      const ips = ipRows.map((r) => String(r.ip));
      const countryOf = new Map<string, string | null>();
      const failedOf = new Map<string, number>();
      const usersOf = new Map<string, string[]>();
      if (ips.length) {
        const [lastCountry, failed, users] = await Promise.all([
          rowsOf(db, sql`SELECT DISTINCT ON (ip) ip, country FROM connections WHERE ${inRange} AND ip IN (${list(ips)}) ORDER BY ip, at DESC`),
          rowsOf(
            db,
            sql`SELECT ip, count(*)::int AS n FROM security_events WHERE kind = 'login.failed' AND ip IN (${list(ips)}) AND ${eventsInRange} GROUP BY ip`,
          ),
          rowsOf(
            db,
            sql`SELECT DISTINCT se.ip, u.name FROM security_events se JOIN users u ON u.id = se.user_id
                WHERE se.ip IN (${list(ips)}) AND se.created_at >= ${ts(from)} AND se.created_at <= ${ts(to)}
                ORDER BY se.ip, u.name LIMIT 200`,
          ),
        ]);
        for (const r of lastCountry) countryOf.set(String(r.ip), text(r.country));
        for (const r of failed) failedOf.set(String(r.ip), num(r.n));
        for (const r of users) usersOf.set(String(r.ip), [...(usersOf.get(String(r.ip)) ?? []), String(r.name)]);
      }

      const t = totalsRows[0] ?? {};
      const logins = loginRows[0] ?? {};
      const byBucket = new Map(seriesRows.map((r) => [num(r.b), r]));
      const state = stateRows[0];
      const cursor = (state?.cursor ?? {}) as Record<string, unknown>;
      const lastLineAt =
        typeof cursor.lastLineAt === "string" && !Number.isNaN(Date.parse(cursor.lastLineAt)) ? new Date(cursor.lastLineAt).toISOString() : null;
      const host = hostRows[0];
      const hostCursor = (host?.cursor ?? {}) as Record<string, unknown>;
      const notifier = ctx.s.securityLog.notifierStatus();

      return {
        range,
        from: from.toISOString(),
        to: to.toISOString(),
        bucket,
        totals: {
          requests: num(t.requests),
          uniqueIps: num(t.unique_ips),
          countries: num(t.countries),
          rejected: num(t.rejected),
          rateLimited: num(t.rate_limited),
          serverErrors: num(t.server_errors),
          loginsOk: num(logins.ok),
          loginsFailed: num(logins.failed),
          openAlerts,
          activeSessions,
          pendingDevices,
        },
        series: starts.map((start, i) => {
          const r = byBucket.get(i + 1);
          return { at: start.toISOString(), requests: num(r?.requests), rejected: num(r?.rejected), uniqueIps: num(r?.unique_ips) };
        }),
        topIps: ipRows.map((r) => {
          const ip = String(r.ip);
          return {
            ip,
            country: countryOf.get(ip) ?? null,
            requests: num(r.requests),
            rejected: num(r.rejected),
            loginsFailed: failedOf.get(ip) ?? 0,
            lastSeen: isoFromMs(r.last_seen) ?? to.toISOString(),
            users: usersOf.get(ip) ?? [],
          };
        }),
        topCountries: countryRows.map((r) => ({ country: text(r.country), requests: num(r.requests), uniqueIps: num(r.unique_ips) })),
        topPaths: pathRows.map((r) => ({ path: String(r.path), requests: num(r.requests), rejected: num(r.rejected) })),
        recent: recentRows.map((r) => {
          const info = r.kind
            ? alertFacts({ kind: r.kind, ip: r.ip, country: r.country, userId: r.userId, details: (r.details as Record<string, unknown>) ?? {}, createdAt: r.eventAt ?? r.createdAt }, new Map(r.userId && r.user ? [[r.userId, r.user]] : []))
            : { why: "", facts: [] };
          return {
            id: r.id,
            kind: r.kind ?? "",
            title: r.title,
            status: r.status,
            severity: r.severity,
            ip: r.ip,
            country: r.country,
            user: r.user,
            why: info.why,
            facts: info.facts,
            createdAt: r.createdAt.toISOString(),
          };
        }),
        ingest: {
          enabled: Boolean(ctx.s.config.CONNECTION_LOG_DIR),
          lastLineAt,
          lastRunAt: state?.lastRunAt?.toISOString() ?? null,
          lastError: state?.lastError ?? null,
          retentionDays: RETENTION_DAYS,
        },
        host: {
          enabled: Boolean(ctx.s.config.HOST_AUDIT_DIR),
          lastHeartbeatAt: cursorTime(hostCursor, "lastHeartbeatAt"),
          lastEventAt: cursorTime(hostCursor, "lastEventAt"),
          lastError: host?.lastError ?? null,
        },
        mail: {
          // an = Mail-Warnungen laufen (Betrieb) und der Mailversand ist eingerichtet
          enabled: Boolean(notifier?.enabled) && mailReady,
          lastSentAt: notifier?.lastSentAt ?? null,
          lastError: notifier?.lastError ?? null,
        },
      };
    },
  }),

  /** Verbindungsprotokoll mit Filtern, neueste zuerst, seitenweise über die Kennung (before). */
  "admin.connections.list": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z
      .object({
        ip: ipSchema.optional(),
        country: z.string().regex(/^[A-Za-z]{2}$/).optional(),
        status: z.enum(["2xx", "3xx", "4xx", "5xx"]).optional(),
        method: z.string().trim().min(1).max(10).optional(),
        path: z.string().min(1).max(200).optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        before: beforeSchema.optional(),
        limit: limitSchema,
      })
      .strict(),
    async run(ctx, b) {
      const c = schema.connections;
      const statusBase = b.status ? Number(b.status[0]) * 100 : null;
      const rows = await ctx.s.db
        .select()
        .from(c)
        .where(
          and(
            b.ip ? eq(c.ip, b.ip) : undefined,
            b.country ? eq(c.country, b.country.toUpperCase()) : undefined,
            statusBase !== null ? gte(c.status, statusBase) : undefined,
            statusBase !== null ? lt(c.status, statusBase + 100) : undefined,
            b.method ? eq(c.method, b.method.toUpperCase()) : undefined,
            b.path ? sql`strpos(lower(${c.path}), lower(${b.path})) > 0` : undefined,
            b.from ? gte(c.at, new Date(b.from)) : undefined,
            b.to ? lte(c.at, new Date(b.to)) : undefined,
            b.before ? lt(c.id, b.before) : undefined,
          ),
        )
        .orderBy(desc(c.id))
        .limit(b.limit + 1);
      return paged(rows.map(connectionItem), b.limit);
    },
  }),

  /** Alles zu einer Adresse: Anfragen, Länder, Browser, Status, Pfade, Ereignisse, Personen, Geräte. */
  "admin.ip.detail": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z.object({ ip: ipSchema }).strict(),
    async run(ctx, { ip }) {
      const db = ctx.s.db;
      const c = schema.connections;
      const e = schema.securityEvents;
      const [summaryRows, countryRows, agentRows, statusRows, pathRows, eventRows, userRows, deviceRows, recentRows] = await Promise.all([
        rowsOf(
          db,
          sql`SELECT count(*)::int AS requests, count(*) FILTER (WHERE status >= 400)::int AS rejected,
                     ${epochMs(sql`min(at)`)} AS first_seen, ${epochMs(sql`max(at)`)} AS last_seen
              FROM connections WHERE ip = ${ip}`,
        ),
        rowsOf(
          db,
          sql`SELECT country, count(*)::int AS requests FROM connections WHERE ip = ${ip}
              GROUP BY country ORDER BY requests DESC, country NULLS LAST LIMIT 50`,
        ),
        rowsOf(
          db,
          sql`SELECT user_agent, count(*)::int AS requests FROM connections WHERE ip = ${ip}
              GROUP BY user_agent ORDER BY requests DESC, user_agent NULLS LAST LIMIT 10`,
        ),
        rowsOf(db, sql`SELECT status, count(*)::int AS requests FROM connections WHERE ip = ${ip} GROUP BY status ORDER BY status LIMIT 200`),
        rowsOf(db, sql`SELECT path, count(*)::int AS requests FROM connections WHERE ip = ${ip} GROUP BY path ORDER BY requests DESC, path LIMIT 10`),
        db
          .select({ id: e.id, kind: e.kind, severity: e.severity, user: schema.users.name, createdAt: e.createdAt, details: e.details })
          .from(e)
          .leftJoin(schema.users, eq(schema.users.id, e.userId))
          .where(eq(e.ip, ip))
          .orderBy(desc(e.id))
          .limit(100),
        rowsOf(
          db,
          sql`SELECT u.id, u.name, ${epochMs(sql`max(se.created_at)`)} AS last_seen
              FROM security_events se JOIN users u ON u.id = se.user_id
              WHERE se.ip = ${ip} GROUP BY u.id, u.name ORDER BY last_seen DESC LIMIT 50`,
        ),
        db
          .select({
            id: schema.devices.id,
            name: schema.devices.name,
            user: schema.users.name,
            status: schema.devices.status,
            lastSeenAt: schema.devices.lastSeenAt,
          })
          .from(schema.devices)
          .leftJoin(schema.users, eq(schema.users.id, schema.devices.userId))
          .where(eq(schema.devices.lastIp, ip))
          .orderBy(desc(schema.devices.lastSeenAt))
          .limit(50),
        db.select().from(c).where(eq(c.ip, ip)).orderBy(desc(c.id)).limit(50),
      ]);
      const sum = summaryRows[0] ?? {};
      return {
        ip,
        firstSeen: isoFromMs(sum.first_seen),
        lastSeen: isoFromMs(sum.last_seen),
        requests: num(sum.requests),
        rejected: num(sum.rejected),
        countries: countryRows.map((r) => ({ country: text(r.country), requests: num(r.requests) })),
        userAgents: agentRows.map((r) => ({ userAgent: text(r.user_agent), requests: num(r.requests) })),
        statuses: statusRows.map((r) => ({ status: num(r.status), requests: num(r.requests) })),
        paths: pathRows.map((r) => ({ path: String(r.path), requests: num(r.requests) })),
        events: eventRows.map((r) => ({
          id: r.id,
          kind: r.kind,
          severity: r.severity,
          user: r.user,
          createdAt: r.createdAt.toISOString(),
          details: (r.details ?? {}) as Record<string, unknown>,
        })),
        users: userRows.map((r) => ({ id: String(r.id), name: String(r.name), lastSeen: isoFromMs(r.last_seen) ?? new Date(0).toISOString() })),
        devices: deviceRows.map((r) => ({ id: r.id, name: r.name, user: r.user ?? "", status: r.status, lastSeenAt: r.lastSeenAt?.toISOString() ?? null })),
        recent: recentRows.map(connectionItem),
      };
    },
  }),

  /** Suche im Sicherheitsprotokoll, neueste zuerst, seitenweise über die Kennung (before). */
  "admin.security.search": defineOp({
    access: "superadmin",
    reauth: "read",
    body: z
      .object({
        kind: z.string().min(1).max(64).optional(),
        kindPrefix: z.string().min(1).max(32).optional(),
        severity: z.enum(["info", "warn", "high"]).optional(),
        ip: ipSchema.optional(),
        userId: z.string().uuid().optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        before: beforeSchema.optional(),
        limit: limitSchema,
      })
      .strict(),
    async run(ctx, b) {
      const db = ctx.s.db;
      const e = schema.securityEvents;
      const [rows, kindRows] = await Promise.all([
        db
          .select({ e, user: schema.users.name })
          .from(e)
          .leftJoin(schema.users, eq(schema.users.id, e.userId))
          .where(
            and(
              b.kind ? eq(e.kind, b.kind) : undefined,
              b.kindPrefix ? sql`starts_with(${e.kind}, ${b.kindPrefix})` : undefined,
              b.severity ? eq(e.severity, b.severity) : undefined,
              b.ip ? eq(e.ip, b.ip) : undefined,
              b.userId ? eq(e.userId, b.userId) : undefined,
              b.from ? gte(e.createdAt, new Date(b.from)) : undefined,
              b.to ? lte(e.createdAt, new Date(b.to)) : undefined,
              b.before ? lt(e.id, b.before) : undefined,
            ),
          )
          .orderBy(desc(e.id))
          .limit(b.limit + 1),
        // Alle vorkommenden Arten, über den Index: von Art zu Art springen statt alle Zeilen lesen.
        rowsOf(
          db,
          sql`WITH RECURSIVE k(kind) AS (
                (SELECT kind FROM security_events ORDER BY kind LIMIT 1)
                UNION ALL
                SELECT (SELECT s.kind FROM security_events s WHERE s.kind > k.kind ORDER BY s.kind LIMIT 1) FROM k WHERE k.kind IS NOT NULL
              )
              SELECT kind FROM k WHERE kind IS NOT NULL LIMIT 500`,
        ),
      ]);
      const items = rows.map(({ e: r, user }) => ({
        id: r.id,
        kind: r.kind,
        severity: r.severity,
        userId: r.userId,
        user,
        deviceId: r.deviceId,
        ip: r.ip,
        country: r.country,
        userAgent: r.userAgent,
        createdAt: r.createdAt.toISOString(),
        details: (r.details ?? {}) as Record<string, unknown>,
      }));
      return { ...paged(items, b.limit), kinds: kindRows.map((r) => String(r.kind)).sort() };
    },
  }),
};
