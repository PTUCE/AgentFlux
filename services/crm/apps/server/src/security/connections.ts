/**
 * Verbindungsprotokoll (Sicherheitszentrale): übernimmt das Zugriffsprotokoll von Caddy in die Tabelle
 * connections. Erfasst wird jede Anfrage, die den Server erreicht, auch wer nur die Anmeldeseite oder Dateien
 * lädt: Zeit, Adresse, Land, Methode, Pfad (ohne Abfrageteil), Status, Bytes, Dauer, Browser, Cf-Ray.
 *
 * - Caddy schreibt je Anfrage eine JSON-Zeile in access.log. Der Server liest die Datei nur (Ordner nur lesend
 *   eingehängt) und ändert dort nichts.
 * - Alle 5 Sekunden werden die neuen Bytes ab der gespeicherten Stelle gelesen (source_state 'verbindungen',
 *   cursor {ino, offset}). Rollt Caddy die Datei (umbenennen, neue Datei anlegen), wird zuerst der Rest der
 *   alten Datei fertig gelesen (gleiche Inode, neuer Name), dann die neue Datei von vorne.
 * - Adresse, Land und Cf-Ray stammen aus den Kopfzeilen von Cloudflare. Sie sind vertrauenswürdig, weil nur
 *   Cloudflare Caddy erreicht (Zertifikat pro Hostname).
 * - Aufbewahrung 90 Tage: stündlich wird Älteres gelöscht (eigener, protokollierter Aufbewahrungsvorgang).
 * - Erkennung: ab 40 abgelehnten Antworten (Status ab 400) von einer Adresse innert 10 Minuten entsteht das
 *   Sicherheitsereignis scan.suspected (Warnung), höchstens einmal pro Adresse und Stunde.
 * - Arbeitsspeicher begrenzt: höchstens 32 MiB je Durchgang, Zählfenster für höchstens 10 000 Adressen.
 */
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import type { Services } from "../ops/types.ts";
import { getState, markRun, setState } from "../sync/state.ts";

type S = Pick<Services, "db" | "securityLog">;

/** Name in source_state (Lesestelle, Lebenszeichen, letzter Fehler). */
export const CONNECTION_SOURCE = "verbindungen";
export const RETENTION_DAYS = 90;
export const LOG_FILE = "access.log";
export const SCAN_THRESHOLD = 40;
export const SCAN_WINDOW_MINUTES = 10;
const SCAN_ALERT_EVERY_MS = 3600_000;

const MAX_LINE_BYTES = 64 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS_PER_RUN = 32;
const INSERT_BATCH = 500;
const RETENTION_BATCH = 5000;
const MIN_TIME = Date.UTC(2020, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

export interface ConnectionEntry {
  at: Date;
  ip: string | null;
  country: string | null;
  method: string;
  host: string | null;
  path: string;
  status: number;
  bytes: number;
  durationMs: number;
  userAgent: string | null;
  cfRay: string | null;
}

// ---------------------------------------------------------------- Zeilen lesen

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Text für die Datenbank: ohne Steuerzeichen (PostgreSQL nimmt kein NUL), gekürzt, einzelne Ersatzzeichen
 * (lone surrogates) ersetzt. Leer = null.
 */
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  let s = v.replace(/[\u0000-\u001f\u007f]/g, "");
  if (s.length > max) s = s.slice(0, max);
  s = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�").trim();
  return s || null;
}

/** Pfad ohne Abfrageteil (?…) und ohne Sprungmarke (#…): Dort können Einmal-Tickets und Anmeldecodes stehen. */
export function stripQuery(uri: string): string {
  const cut = uri.search(/[?#]/);
  return cut === -1 ? uri : uri.slice(0, cut);
}

function intIn(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** Caddy schreibt ts als Sekunden seit 1970 (Kommazahl); auch Millisekunden und ISO-Text werden verstanden. */
function parseTime(v: unknown): Date | null {
  let ms: number;
  if (typeof v === "number" && Number.isFinite(v)) ms = v > 1e11 ? v : v * 1000;
  else if (typeof v === "string" && v.length <= 64) ms = Date.parse(v);
  else return null;
  if (!Number.isFinite(ms) || ms < MIN_TIME || ms > MAX_TIME) return null;
  return new Date(Math.round(ms));
}

const GO_UNITS_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ms: 1, s: 1000, m: 60_000, h: 3600_000 };

/** Dauer: Caddy schreibt Sekunden (Kommazahl); falls umgestellt auch Go-Text wie "1.5ms" oder "2m3s". */
function parseDurationMs(v: unknown): number {
  let ms = 0;
  if (typeof v === "number" && Number.isFinite(v)) ms = v * 1000;
  else if (typeof v === "string" && v.length <= 64) {
    for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g)) ms += Number(m[1]) * (GO_UNITS_MS[m[2]!] ?? 0);
  }
  return intIn(ms, 0, 2_147_483_647) ?? 0;
}

/**
 * Eine Zeile aus dem JSON-Zugriffsprotokoll von Caddy, z. B.
 * {"ts":1764064800.12,"logger":"http.log.access","request":{"method":"GET","host":"crm…","uri":"/","headers":
 * {"Cf-Connecting-Ip":["203.0.113.7"],"Cf-Ipcountry":["CH"],"Cf-Ray":["8f…-ZRH"],"User-Agent":["…"]}},
 * "status":200,"size":1234,"duration":0.0021}
 * Liefert null für ungültige, unvollständige oder zu lange Zeilen.
 */
export function parseCaddyLine(line: string): ConnectionEntry | null {
  if (!line || line.length > MAX_LINE_BYTES) return null;
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(e) || !isRecord(e.request)) return null;
  const req = e.request;
  const at = parseTime(e.ts);
  const method = cleanText(req.method, 16)?.toUpperCase() ?? null;
  const status = intIn(e.status, 0, 999);
  if (!at || !method || status === null || typeof req.uri !== "string") return null;
  // Kopfzeilen schreibt Caddy als Listen mit Go-Schreibweise ("Cf-Connecting-Ip"); gesucht wird ohne Gross/Klein.
  const headers = new Map<string, unknown>();
  if (isRecord(req.headers)) {
    for (const [k, v] of Object.entries(req.headers)) headers.set(k.toLowerCase(), Array.isArray(v) ? v[0] : v);
  }
  return {
    at,
    ip: cleanText(headers.get("cf-connecting-ip"), 64),
    country: cleanText(headers.get("cf-ipcountry"), 8)?.toUpperCase() ?? null,
    method,
    host: cleanText(req.host, 255),
    path: cleanText(stripQuery(req.uri), 500) ?? "",
    status,
    bytes: intIn(e.size, 0, Number.MAX_SAFE_INTEGER) ?? 0,
    durationMs: parseDurationMs(e.duration),
    userAgent: cleanText(headers.get("user-agent"), 300),
    cfRay: cleanText(headers.get("cf-ray"), 64),
  };
}

// ---------------------------------------------------------------- Erkennung

/**
 * Zählt abgelehnte Antworten je Adresse in Minuten-Fächern (Fenster 10 Minuten, auf die Minute genau).
 * Begrenzt: höchstens maxIps Adressen; zuerst fallen veraltete, dann die am längsten nicht gesehenen weg.
 */
export class ScanDetector {
  private readonly windows = new Map<string, { minute: number; counts: number[] }>();
  private readonly alerted = new Map<string, number>();

  constructor(
    readonly threshold = SCAN_THRESHOLD,
    readonly windowMinutes = SCAN_WINDOW_MINUTES,
    private readonly maxIps = 10_000,
  ) {}

  get size() {
    return this.windows.size;
  }

  /** Zählt eine abgelehnte Antwort (Zeit aus dem Protokoll); liefert die Zahl dieser Adresse im Fenster. */
  add(ip: string, at: Date): number {
    const minute = Math.floor(at.getTime() / 60_000);
    let w = this.windows.get(ip);
    if (w) {
      this.windows.delete(ip); // hinten neu einreihen: zuletzt gesehen
    } else {
      if (this.windows.size >= this.maxIps) this.evict(minute);
      w = { minute, counts: new Array<number>(this.windowMinutes).fill(0) };
    }
    this.windows.set(ip, w);
    if (minute > w.minute) {
      const steps = Math.min(minute - w.minute, this.windowMinutes);
      for (let i = 1; i <= steps; i++) w.counts[(w.minute + i) % this.windowMinutes] = 0;
      w.minute = minute;
    }
    // Ältere Zeilen ausserhalb des Fensters zählen nicht.
    if (minute > w.minute - this.windowMinutes) {
      const i = minute % this.windowMinutes;
      w.counts[i] = (w.counts[i] ?? 0) + 1;
    }
    return w.counts.reduce((a, b) => a + b, 0);
  }

  private evict(minute: number) {
    for (const [ip, w] of this.windows) if (w.minute <= minute - this.windowMinutes) this.windows.delete(ip);
    const target = Math.floor(this.maxIps * 0.9);
    for (const ip of this.windows.keys()) {
      if (this.windows.size <= target) break;
      this.windows.delete(ip);
    }
  }

  /** Wurde diese Adresse in der letzten Stunde schon gemeldet? */
  recentlyAlerted(ip: string, nowMs: number): boolean {
    const last = this.alerted.get(ip);
    return last !== undefined && nowMs - last < SCAN_ALERT_EVERY_MS;
  }

  markAlerted(ip: string, nowMs: number) {
    if (this.alerted.size >= this.maxIps) {
      for (const [k, t] of this.alerted) if (nowMs - t >= SCAN_ALERT_EVERY_MS) this.alerted.delete(k);
      for (const k of this.alerted.keys()) {
        if (this.alerted.size < this.maxIps) break;
        this.alerted.delete(k);
      }
    }
    this.alerted.delete(ip);
    this.alerted.set(ip, nowMs);
  }
}

// ---------------------------------------------------------------- Übernahme

interface Cursor {
  /** Inode der Datei, als Text (unter Windows sind Inodes grösser als 2^53). */
  ino: string | null;
  /** Gelesene Bytes bis zum Ende der letzten vollständigen Zeile. */
  offset: number;
  /** Mitten in einer überlangen Zeile: alles bis zum nächsten Zeilenende verwerfen. */
  skip: boolean;
  /** Zeit der letzten übernommenen Zeile (Lebenszeichen für die Sicherheitszentrale). */
  lastLineAt: string | null;
}

function readCursor(raw: Record<string, unknown>): Cursor {
  return {
    ino: typeof raw.ino === "string" && raw.ino.length <= 40 ? raw.ino : null,
    offset: typeof raw.offset === "number" && Number.isSafeInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0,
    skip: raw.skip === true,
    lastLineAt: typeof raw.lastLineAt === "string" && raw.lastLineAt.length <= 40 ? raw.lastLineAt : null,
  };
}

function cursorJson(c: Cursor): Record<string, unknown> {
  return { ino: c.ino, offset: c.offset, skip: c.skip, lastLineAt: c.lastLineAt };
}

export interface IngestResult {
  inserted: number;
  skipped: number;
  alerts: number;
}

async function openOrNull(path: string): Promise<FileHandle | null> {
  try {
    return await open(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Gerollte Datei mit derselben Inode (Caddy benennt um, z. B. access-2026-11-25T10-00-00.000.log). */
async function openRotated(dir: string, ino: string): Promise<FileHandle | null> {
  const names = (await readdir(dir)).filter((n) => n !== LOG_FILE && n.startsWith("access") && n.endsWith(".log")).slice(0, 200);
  for (const name of names) {
    const fh = await openOrNull(join(dir, name));
    if (!fh) continue;
    try {
      const st = await fh.stat({ bigint: true });
      if (st.isFile() && st.ino.toString() === ino) return fh;
    } catch {
      // weiter mit der nächsten Datei
    }
    await fh.close();
  }
  return null;
}

/** Speichert neue Einträge und die Lesestelle gemeinsam: entweder beides oder nichts (keine doppelten Zeilen). */
async function store(s: S, entries: ConnectionEntry[], cursor: Cursor) {
  await s.db.transaction(async (tx) => {
    for (let i = 0; i < entries.length; i += INSERT_BATCH) {
      await tx.insert(schema.connections).values(entries.slice(i, i + INSERT_BATCH));
    }
    await setState({ db: tx as unknown as Db }, CONNECTION_SOURCE, cursorJson(cursor));
  });
}

/** Meldet eine Adresse mit auffällig vielen abgelehnten Anfragen; höchstens einmal pro Stunde (auch nach Neustart). */
async function reportScan(s: S, detector: ScanDetector, ip: string, count: number, entry: ConnectionEntry): Promise<boolean> {
  const now = Date.now();
  if (detector.recentlyAlerted(ip, now)) return false;
  try {
    const e = schema.securityEvents;
    const [recent] = await s.db
      .select({ id: e.id })
      .from(e)
      .where(and(eq(e.kind, "scan.suspected"), eq(e.ip, ip), gte(e.createdAt, new Date(now - SCAN_ALERT_EVERY_MS))))
      .limit(1);
    detector.markAlerted(ip, now);
    if (recent) return false;
    await s.securityLog.record({
      kind: "scan.suspected",
      severity: "warn",
      ip,
      country: entry.country,
      userAgent: entry.userAgent,
      details: { count, minutes: SCAN_WINDOW_MINUTES },
    });
    return true;
  } catch (err) {
    console.error(`Verbindungsprotokoll: Meldung fehlgeschlagen (${err instanceof Error ? err.name : "Fehler"})`);
    return false;
  }
}

/**
 * Liest ab cursor.offset in Portionen von 1 MiB, höchstens MAX_CHUNKS_PER_RUN Portionen. Unvollständige letzte
 * Zeilen bleiben für den nächsten Durchgang liegen, ausser bei einer gerollten Datei (final): Dort kommt nichts
 * mehr dazu. Liefert true, wenn das Dateiende erreicht ist.
 */
async function readChunks(s: S, fh: FileHandle, cursor: Cursor, detector: ScanDetector, result: IngestResult, final: boolean): Promise<boolean> {
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let round = 0; round < MAX_CHUNKS_PER_RUN; round++) {
    const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, cursor.offset);
    if (bytesRead === 0) return true;
    const eof = bytesRead < CHUNK_BYTES;
    const data = buf.subarray(0, bytesRead);
    const entries: ConnectionEntry[] = [];
    const take = (start: number, end: number) => {
      if (end > start && data[end - 1] === 0x0d) end--; // \r\n
      const len = end - start;
      if (len === 0) return;
      const entry = len <= MAX_LINE_BYTES ? parseCaddyLine(data.toString("utf8", start, end)) : null;
      if (entry) entries.push(entry);
      else result.skipped++;
    };

    let pos = 0;
    let skipping = cursor.skip;
    if (skipping) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) pos = bytesRead;
      else {
        pos = nl + 1;
        skipping = false;
      }
    }
    if (!skipping) {
      for (let nl = data.indexOf(0x0a, pos); nl !== -1; nl = data.indexOf(0x0a, pos)) {
        take(pos, nl);
        pos = nl + 1;
      }
      const rest = bytesRead - pos;
      if (rest > MAX_LINE_BYTES) {
        // Überlange Zeile ohne Ende in dieser Portion: verwerfen bis zum nächsten Zeilenende.
        result.skipped++;
        skipping = true;
        pos = bytesRead;
      } else if (rest > 0 && final && eof) {
        take(pos, bytesRead);
        pos = bytesRead;
      }
    }

    const next: Cursor = { ...cursor, offset: cursor.offset + pos, skip: skipping };
    if (entries.length) {
      let last = entries[0]!.at;
      for (const e of entries) if (e.at > last) last = e.at;
      if (!cursor.lastLineAt || last.toISOString() > cursor.lastLineAt) next.lastLineAt = last.toISOString();
    }
    if (pos > 0 || entries.length) await store(s, entries, next);
    Object.assign(cursor, next);
    result.inserted += entries.length;

    // Erkennung erst nach dem Speichern, damit ein wiederholter Durchgang nicht doppelt zählt.
    const candidates = new Map<string, { count: number; entry: ConnectionEntry }>();
    for (const e of entries) {
      if (e.status < 400 || !e.ip) continue;
      const count = detector.add(e.ip, e.at);
      if (count >= detector.threshold) candidates.set(e.ip, { count, entry: e });
    }
    for (const [ip, c] of candidates) if (await reportScan(s, detector, ip, c.count, c.entry)) result.alerts++;

    if (eof) return true;
  }
  return false;
}

/** Ein Durchgang: neue Zeilen seit der gespeicherten Stelle übernehmen, gerollte Dateien fertig lesen. */
export async function ingestConnections(s: S, dir: string, detector: ScanDetector): Promise<IngestResult> {
  const result: IngestResult = { inserted: 0, skipped: 0, alerts: 0 };
  const cursor = readCursor(await getState(s, CONNECTION_SOURCE));
  const fh = await openOrNull(join(dir, LOG_FILE));
  try {
    // Inode über die geöffnete Datei: bleibt gültig, auch wenn Caddy gleichzeitig rollt.
    const st = fh ? await fh.stat({ bigint: true }) : null;
    const ino = st ? st.ino.toString() : null;

    if (cursor.ino && cursor.ino !== ino) {
      // Gerollt: zuerst den Rest der alten Datei fertig lesen, dann die neue Datei von vorne.
      const rotated = await openRotated(dir, cursor.ino);
      if (rotated) {
        try {
          if (!(await readChunks(s, rotated, cursor, detector, result, true))) return result; // nächster Durchgang liest weiter
        } finally {
          await rotated.close();
        }
      }
      Object.assign(cursor, { ino, offset: 0, skip: false });
      await setState(s, CONNECTION_SOURCE, cursorJson(cursor));
    }
    if (!fh || !st) throw new Error("Zugriffsprotokoll nicht gefunden (access.log)");
    if (!cursor.ino) {
      Object.assign(cursor, { ino, offset: 0, skip: false });
    } else if (st.size < BigInt(cursor.offset)) {
      // Gekürzt statt gerollt: von vorne.
      Object.assign(cursor, { offset: 0, skip: false });
    }
    await readChunks(s, fh, cursor, detector, result, false);
    return result;
  } finally {
    await fh?.close();
  }
}

/** Fehlermeldung ohne Inhalte, verständlich für die Sicherheitszentrale. */
function describeError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "Keine Leseberechtigung für das Zugriffsprotokoll (Besitzer und Rechte des Ordners prüfen)";
  if (code === "ENOENT") return "Ordner des Zugriffsprotokolls nicht gefunden";
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** Durchgang mit Lebenszeichen und Fehler in source_state. Wirft nie. */
export async function runConnectionIngest(s: S, dir: string, detector: ScanDetector): Promise<IngestResult & { error?: string }> {
  try {
    const r = await ingestConnections(s, dir, detector);
    await markRun(s, CONNECTION_SOURCE, { ok: true });
    return r;
  } catch (err) {
    const error = describeError(err);
    await markRun(s, CONNECTION_SOURCE, { ok: false, error }).catch(() => {});
    return { inserted: 0, skipped: 0, alerts: 0, error };
  }
}

// ---------------------------------------------------------------- Aufbewahrung

/**
 * Löscht Einträge, die älter als 90 Tage sind, in Portionen. Das Protokoll ist nur ergänzbar; gelöscht werden
 * darf nur in diesem Vorgang (SET LOCAL crm.retention). Jede Löschung wird im Sicherheitsprotokoll vermerkt.
 */
export async function deleteOldConnections(s: S, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000);
  const c = schema.connections;
  let deleted = 0;
  for (let round = 0; round < 1000; round++) {
    const n = await s.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL crm.retention = 'on'`);
      const old = tx.select({ id: c.id }).from(c).where(lt(c.at, cutoff)).limit(RETENTION_BATCH);
      return (await tx.delete(c).where(inArray(c.id, old)).returning({ id: c.id })).length;
    });
    deleted += n;
    if (n < RETENTION_BATCH) break;
  }
  if (deleted > 0) {
    await s.securityLog.record({ kind: "connections.retention", severity: "info", details: { deleted, olderThan: cutoff.toISOString() } });
  }
  return deleted;
}

// ---------------------------------------------------------------- Ablauf

/**
 * Startet die Übernahme: alle intervalMs ein Durchgang (nie zwei gleichzeitig), stündlich die Aufbewahrung.
 * stop() wartet auf einen laufenden Durchgang.
 */
export function startConnectionIngest(
  s: S,
  dir: string,
  options: { intervalMs?: number; retentionEveryMs?: number } = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? 5_000;
  const retentionEveryMs = options.retentionEveryMs ?? 3600_000;
  const detector = new ScanDetector();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let lastRetention = 0;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(tick, intervalMs);
    timer.unref();
  };
  const tick = () => {
    running = (async () => {
      await runConnectionIngest(s, dir, detector);
      if (Date.now() - lastRetention >= retentionEveryMs) {
        lastRetention = Date.now();
        await deleteOldConnections(s).catch((err) => {
          console.error(`Verbindungsprotokoll: Aufbewahrung fehlgeschlagen (${err instanceof Error ? err.name : "Fehler"})`);
        });
      }
    })()
      .catch(() => {})
      .finally(() => {
        running = null;
        schedule();
      });
  };
  schedule();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}
