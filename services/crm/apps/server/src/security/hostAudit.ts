/**
 * Server-Überwachung (Sicherheitszentrale, Reiter «Server»): übernimmt die Ereignisse, die der Weiterleiter auf dem
 * Server (auditd, Anmeldungen) als JSON-Zeilen in ${HOST_AUDIT_DIR}/events.log schreibt.
 *
 * - Der Server liest die Datei nur (Ordner nur lesend eingehängt). Alle 3 Sekunden werden die neuen Bytes ab der
 *   gespeicherten Stelle gelesen (source_state 'server-ueberwachung'). Rollen wie beim Verbindungsprotokoll
 *   (security/connections.ts): zuerst den Rest der umbenannten Datei mit derselben Inode, dann die neue von vorne.
 * - Jede Zeile wird streng geprüft (Zod, genau das vereinbarte Format v1); Texte werden gekürzt, Steuerzeichen
 *   entfernt, Geheimnisse in Befehlszeilen geschwärzt (das Sicherheitsprotokoll ist nur ergänzbar: was dort
 *   steht, bleibt). Ungültige Zeilen werden übersprungen und gezählt.
 * - "lebenszeichen" setzt nur die Zeit des letzten Lebenszeichens. Alles andere wird zum Sicherheitsereignis
 *   host.<art>. Warnung mit Mail (Bedingungen in security/securityLog.ts, ALERTS): datei nur direkt auf dem Server
 *   (nicht „im Container“), anmeldung nur ohne IP oder als erste erfolgreiche von einer Adresse seit 90 Tagen,
 *   ueberwachung immer.
 * - Flutschutz: höchstens 60 Ereignisse pro Minute einzeln; darüber nur gezählt und einmal pro Minute als
 *   host.flut gemeldet. Anmeldungen und Änderungen an der Überwachung zählen nie dazu: Sie stehen immer einzeln im
 *   Protokoll (daran erkennt das CRM auch die bekannten Adressen).
 * - Wächter: Kommt 5 Minuten lang weder ein Lebenszeichen noch eine andere Zeile, entsteht einmal host.stumm,
 *   bis wieder Lebenszeichen kommen (dann host.wieder_da, nur zur Information).
 * - Arbeitsspeicher begrenzt (höchstens 16 MiB je Durchgang), der Ablauf wirft nie.
 */
import { open, readdir, type FileHandle } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type { Services } from "../ops/types.ts";
import type { Severity } from "./securityLog.ts";
import { getState, markRun, setState } from "../sync/state.ts";

type S = Pick<Services, "db" | "securityLog">;

/** Name in source_state (Lesestelle, Lebenszeichen, letzter Fehler). */
export const HOST_SOURCE = "server-ueberwachung";
export const HOST_LOG_FILE = "events.log";
/** Ohne Lebenszeichen so lange gilt die Überwachung als stumm. */
export const SILENT_AFTER_MS = 5 * 60_000;
export const FLOOD_LIMIT = 60;
export const FLOOD_WINDOW_MS = 60_000;

const MAX_LINE_BYTES = 64 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS_PER_RUN = 16;
const MIN_TIME = Date.UTC(2020, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

export const HOST_KINDS = ["datei", "anmeldung", "befehl", "docker", "ueberwachung", "lebenszeichen"] as const;
export type HostKind = (typeof HOST_KINDS)[number];
const HOST_OPS = ["lesen", "schreiben", "attribute", "ausfuehren"] as const;

/** Nie gedrosselt: Anmeldungen am Server und Änderungen an der Überwachung selbst. */
const NEVER_THROTTLED: ReadonlySet<string> = new Set(["anmeldung", "ueberwachung"]);

// ---------------------------------------------------------------- Zeilen prüfen

const rawText = z.string().max(16_384).nullable();
const isoTime = z.iso.datetime({ offset: true });

/** Genau das Format des Weiterleiters (v1). Unbekannte Felder machen die Zeile ungültig. */
const LineSchema = z
  .object({
    v: z.literal(1),
    at: isoTime,
    last: isoTime.nullable(),
    kind: z.enum(HOST_KINDS),
    key: rawText,
    op: z.enum(HOST_OPS).nullable(),
    paths: z.array(z.string().max(16_384)).max(10),
    count: z.number().int().min(0).max(1_000_000_000),
    exe: rawText,
    comm: rawText,
    cmd: rawText,
    user: rawText,
    uid: rawText,
    pid: z.number().int().min(0).max(4_294_967_295).nullable(),
    ip: rawText,
    terminal: rawText,
    success: z.boolean().nullable(),
    detail: rawText,
  })
  .strict();

export interface HostEvent {
  kind: HostKind;
  at: string;
  last: string | null;
  key: string | null;
  op: (typeof HOST_OPS)[number] | null;
  paths: string[];
  count: number;
  exe: string | null;
  comm: string | null;
  cmd: string | null;
  user: string | null;
  uid: string | null;
  pid: number | null;
  ip: string | null;
  terminal: string | null;
  success: boolean | null;
  detail: string | null;
}

/**
 * Text ohne Steuerzeichen (auch keine Richtungszeichen, mit denen sich Text in Mails verdreht anzeigen lässt),
 * einzelne Ersatzzeichen ersetzt, gekürzt. Leer = null.
 */
export function cleanText(v: string | null | undefined, max: number): string | null {
  if (typeof v !== "string") return null;
  let s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/[​-‏‪-\u202e⁦-⁩﻿]/g, "");
  s = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�").trim();
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s || null;
}

/**
 * Schwärzt, was in einer Befehlszeile nach Zugangsdaten aussieht: Passwörter und Tokens in Optionen und
 * Variablen, Zugangsdaten und Abfrageteil in Adressen, Authorization-Werte, lange Schlüssel. Lieber zu viel als
 * zu wenig: Der Rest bleibt lesbar, für die Untersuchung genügt das.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // Adressen: Zugangsdaten (user:pass@) und Abfrageteil (dort stehen oft Tokens)
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1***@")
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, "$1?***")
      // Authorization: Bearer … / Basic …
      .replace(/\b(bearer|basic|token)(\s+|=|:\s*)[A-Za-z0-9._~+/=-]{6,}/gi, "$1$2***")
      // --password=…, --token …, --key-file …
      .replace(/(--?[A-Za-z0-9_-]*(?:pass|pwd|secret|token|key|auth|cred)[A-Za-z0-9_-]*)(=|\s+)("[^"]*"|'[^']*'|\S+)/gi, "$1$2***")
      // NAME=… (Umgebungsvariablen, Parameter)
      .replace(/\b([A-Za-z0-9_]*(?:pass|pwd|secret|token|key|auth|cred|session|cookie)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, "$1=***")
      // lange undurchsichtige Zeichenfolgen (Schlüssel, Tokens, Prüfsummen)
      .replace(/[A-Za-z0-9_+=-]{32,}/g, "***")
  );
}

function timeOk(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= MIN_TIME && ms <= MAX_TIME ? ms : null;
}

/** Eine Zeile des Weiterleiters; null für ungültige, unvollständige oder zu lange Zeilen. */
export function parseHostLine(line: string): HostEvent | null {
  if (!line || line.length > MAX_LINE_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = LineSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  const at = timeOk(d.at);
  const last = d.last === null ? null : timeOk(d.last);
  if (at === null || (d.last !== null && last === null)) return null;
  const ip = cleanText(d.ip, 64);
  const cmd = cleanText(d.cmd, 2000);
  const detail = cleanText(d.detail, 1000);
  return {
    kind: d.kind,
    at: new Date(at).toISOString(),
    last: last === null ? null : new Date(last).toISOString(),
    key: cleanText(d.key, 64),
    op: d.op,
    paths: d.paths.map((p) => cleanText(p, 500)).filter((p): p is string => p !== null),
    count: d.count,
    exe: cleanText(d.exe, 500),
    comm: cleanText(d.comm, 64),
    cmd: cmd === null ? null : cleanText(redactSecrets(cmd), 1000),
    user: cleanText(d.user, 64),
    uid: cleanText(d.uid, 16),
    pid: d.pid,
    ip: ip && isIP(ip) ? ip : null,
    terminal: cleanText(d.terminal, 64),
    success: d.success,
    detail: detail === null ? null : cleanText(redactSecrets(detail), 500),
  };
}

const CRYPTSETUP_EXE = /^\/(?:usr\/)?s?bin\/cryptsetup$/;

/**
 * Stufe: geschützte Datei hoch (ausser: das System selbst öffnet den CRM-Container mit cryptsetup, z. B. beim
 * Entsperren nach einem Neustart → Warnung), Anmeldung Warnung (fehlgeschlagen hoch), Überwachung geändert hoch.
 */
export function hostSeverity(e: Pick<HostEvent, "kind" | "key" | "user" | "exe" | "comm" | "success">): Severity {
  switch (e.kind) {
    case "datei": {
      const cryptsetup = e.exe !== null ? CRYPTSETUP_EXE.test(e.exe) : e.comm === "cryptsetup";
      return e.key === "crm_container" && e.user === null && cryptsetup ? "warn" : "high";
    }
    case "anmeldung":
      return e.success === false ? "high" : "warn";
    case "ueberwachung":
      return "high";
    default:
      return "warn";
  }
}

// ---------------------------------------------------------------- Flutschutz

export interface FloodSummary {
  count: number;
  kinds: Record<string, number>;
  since: string;
  until: string;
}

/** Höchstens limit Ereignisse je Minute einzeln, der Rest nur gezählt (je Art). */
export class FloodGate {
  private start = 0;
  private recorded = 0;
  private overflow = 0;
  private readonly kinds = new Map<string, number>();

  constructor(
    readonly limit = FLOOD_LIMIT,
    readonly windowMs = FLOOD_WINDOW_MS,
  ) {}

  /** Abgelaufenes Fenster schliessen; liefert dessen Überlauf (einmal) oder null. */
  roll(now: number): FloodSummary | null {
    if (this.start === 0 || now - this.start < this.windowMs) return null;
    const summary = this.overflow > 0 ? { count: this.overflow, kinds: Object.fromEntries(this.kinds), since: new Date(this.start).toISOString(), until: new Date(this.start + this.windowMs).toISOString() } : null;
    this.start = 0;
    this.recorded = 0;
    this.overflow = 0;
    this.kinds.clear();
    return summary;
  }

  /** true = einzeln erfassen, false = nur zählen. */
  take(kind: string, now: number): boolean {
    if (this.start === 0) this.start = now;
    if (this.recorded < this.limit) {
      this.recorded++;
      return true;
    }
    this.overflow++;
    this.kinds.set(kind, (this.kinds.get(kind) ?? 0) + 1);
    return false;
  }
}

// ---------------------------------------------------------------- Übernahme

interface Cursor {
  /** Inode der Datei, als Text (kann grösser als 2^53 sein). */
  ino: string | null;
  /** Gelesene Bytes bis zum Ende der letzten verarbeiteten Zeile. */
  offset: number;
  /** Mitten in einer überlangen Zeile: alles bis zum nächsten Zeilenende verwerfen. */
  skip: boolean;
  lastHeartbeatAt: string | null;
  lastEventAt: string | null;
  /** host.stumm gemeldet; Zeit des letzten Lebenszeichens davor. */
  silentSince: string | null;
  /** Übersprungene (ungültige) Zeilen insgesamt. */
  skipped: number;
}

const isoOrNull = (v: unknown) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);

function readCursor(raw: Record<string, unknown>): Cursor {
  return {
    ino: typeof raw.ino === "string" && raw.ino.length <= 40 ? raw.ino : null,
    offset: typeof raw.offset === "number" && Number.isSafeInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0,
    skip: raw.skip === true,
    lastHeartbeatAt: isoOrNull(raw.lastHeartbeatAt),
    lastEventAt: isoOrNull(raw.lastEventAt),
    silentSince: isoOrNull(raw.silentSince),
    skipped: typeof raw.skipped === "number" && Number.isSafeInteger(raw.skipped) && raw.skipped >= 0 ? raw.skipped : 0,
  };
}

function cursorJson(c: Cursor): Record<string, unknown> {
  return { ino: c.ino, offset: c.offset, skip: c.skip, lastHeartbeatAt: c.lastHeartbeatAt, lastEventAt: c.lastEventAt, silentSince: c.silentSince, skipped: c.skipped };
}

/** Zustand im Arbeitsspeicher zwischen den Durchgängen. */
export interface HostAuditRuntime {
  gate: FloodGate;
  /** Beginn der Überwachung (Bezug für den Wächter, solange noch nie ein Lebenszeichen kam). */
  startedAt: number;
  now: () => number;
}

export function createHostAuditRuntime(now: () => number = Date.now): HostAuditRuntime {
  return { gate: new FloodGate(), startedAt: now(), now };
}

export interface HostIngestResult {
  recorded: number;
  heartbeats: number;
  skipped: number;
  flooded: number;
}

/** Späteres von zwei Zeitpunkten (ISO), nie später als jetzt (falsch gehende Uhr, Zeilen „aus der Zukunft“). */
function later(current: string | null, candidate: string, now: number): string {
  const ms = Math.min(Date.parse(candidate), now);
  return current && Date.parse(current) >= ms ? current : new Date(ms).toISOString();
}

async function recordFlood(s: S, f: FloodSummary) {
  await s.securityLog.record({ kind: "host.flut", severity: "high", details: { count: f.count, kinds: f.kinds, since: f.since, until: f.until } });
}

async function handleEvent(s: S, rt: HostAuditRuntime, cursor: Cursor, e: HostEvent, result: HostIngestResult) {
  const now = rt.now();
  if (e.kind === "lebenszeichen") {
    cursor.lastHeartbeatAt = later(cursor.lastHeartbeatAt, e.at, now);
    result.heartbeats++;
    return;
  }
  cursor.lastEventAt = later(cursor.lastEventAt, e.last ?? e.at, now);
  if (!NEVER_THROTTLED.has(e.kind)) {
    const flood = rt.gate.roll(now);
    if (flood) await recordFlood(s, flood);
    if (!rt.gate.take(e.kind, now)) {
      result.flooded++;
      return;
    }
  }
  await s.securityLog.record({
    kind: `host.${e.kind}`,
    severity: hostSeverity(e),
    ip: e.ip,
    details: {
      key: e.key,
      op: e.op,
      paths: e.paths,
      count: e.count,
      exe: e.exe,
      comm: e.comm,
      cmd: e.cmd,
      user: e.user,
      uid: e.uid,
      pid: e.pid,
      terminal: e.terminal,
      success: e.success,
      detail: e.detail,
      at: e.at,
      last: e.last,
    },
  });
  result.recorded++;
}

async function openOrNull(path: string): Promise<FileHandle | null> {
  try {
    return await open(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Gerollte Datei mit derselben Inode (umbenannt, z. B. events.log.1 oder events-2026-11-25.log; nicht gepackt). */
async function openRotated(dir: string, ino: string): Promise<FileHandle | null> {
  const names = (await readdir(dir)).filter((n) => n !== HOST_LOG_FILE && n.startsWith("events") && !/\.(gz|xz|zst|bz2|zip)$/i.test(n)).slice(0, 200);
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

async function saveCursor(s: S, cursor: Cursor) {
  await setState(s, HOST_SOURCE, cursorJson(cursor));
}

/**
 * Liest ab cursor.offset in Portionen von 1 MiB und verarbeitet die Zeilen der Reihe nach. Die Lesestelle wird
 * je Portion gespeichert; schlägt eine Zeile fehl (z. B. Datenbank), bleibt sie vor dieser Zeile stehen. Eine
 * unvollständige letzte Zeile bleibt liegen, ausser bei einer gerollten Datei (final). true = Dateiende erreicht.
 */
async function readChunks(s: S, rt: HostAuditRuntime, fh: FileHandle, cursor: Cursor, result: HostIngestResult, final: boolean, buf: Buffer): Promise<boolean> {
  for (let round = 0; round < MAX_CHUNKS_PER_RUN; round++) {
    const base = cursor.offset;
    const { bytesRead } = await fh.read(buf, 0, buf.length, base);
    if (bytesRead === 0) return true;
    const eof = bytesRead < buf.length;
    const data = buf.subarray(0, bytesRead);

    let pos = 0;
    if (cursor.skip) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) {
        cursor.offset = base + bytesRead;
        await saveCursor(s, cursor);
        if (eof) return true;
        continue;
      }
      pos = nl + 1;
      cursor.offset = base + pos;
      cursor.skip = false;
    }

    const take = async (start: number, end: number, next: number) => {
      let stop = end;
      if (stop > start && data[stop - 1] === 0x0d) stop--; // \r\n
      if (stop > start) {
        const e = stop - start <= MAX_LINE_BYTES ? parseHostLine(data.toString("utf8", start, stop)) : null;
        if (e) await handleEvent(s, rt, cursor, e, result);
        else {
          result.skipped++;
          cursor.skipped++;
        }
      }
      cursor.offset = base + next;
    };

    try {
      for (let nl = data.indexOf(0x0a, pos); nl !== -1; nl = data.indexOf(0x0a, pos)) {
        await take(pos, nl, nl + 1);
        pos = nl + 1;
      }
      const rest = bytesRead - pos;
      if (rest > MAX_LINE_BYTES) {
        // Überlange Zeile ohne Ende in dieser Portion: verwerfen bis zum nächsten Zeilenende.
        result.skipped++;
        cursor.skipped++;
        cursor.offset = base + bytesRead;
        cursor.skip = true;
      } else if (rest > 0 && final && eof) {
        await take(pos, bytesRead, bytesRead);
      }
    } finally {
      // Auch nach einem Fehler: Lesestelle hinter der letzten verarbeiteten Zeile sichern (nichts doppelt).
      await saveCursor(s, cursor);
    }
    if (eof) return true;
  }
  return false;
}

/** Ein Durchgang: neue Zeilen seit der gespeicherten Stelle übernehmen, gerollte Dateien fertig lesen. */
export async function ingestHostAudit(s: S, dir: string, rt: HostAuditRuntime): Promise<HostIngestResult> {
  const result: HostIngestResult = { recorded: 0, heartbeats: 0, skipped: 0, flooded: 0 };
  const cursor = readCursor(await getState(s, HOST_SOURCE));
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const fh = await openOrNull(join(dir, HOST_LOG_FILE));
  try {
    const st = fh ? await fh.stat({ bigint: true }) : null;
    const ino = st ? st.ino.toString() : null;

    if (cursor.ino && cursor.ino !== ino) {
      // Gerollt: zuerst den Rest der alten Datei fertig lesen, dann die neue Datei von vorne.
      const rotated = await openRotated(dir, cursor.ino);
      if (rotated) {
        try {
          if (!(await readChunks(s, rt, rotated, cursor, result, true, buf))) return result;
        } finally {
          await rotated.close();
        }
      }
      Object.assign(cursor, { ino, offset: 0, skip: false });
      await saveCursor(s, cursor);
    }
    if (!fh || !st) throw new Error("Ereignisdatei der Server-Überwachung nicht gefunden (events.log)");
    if (!cursor.ino) Object.assign(cursor, { ino, offset: 0, skip: false });
    else if (st.size < BigInt(cursor.offset)) Object.assign(cursor, { offset: 0, skip: false }); // gekürzt statt gerollt
    await readChunks(s, rt, fh, cursor, result, false, buf);
    return result;
  } finally {
    await fh?.close();
  }
}

/**
 * Wächter: meldet host.stumm einmal, wenn 5 Minuten lang nichts kam (Bezug: letztes Lebenszeichen oder letzte
 * Zeile, sonst Beginn der Überwachung), und host.wieder_da, sobald wieder etwas Aktuelles kommt.
 */
export async function checkHostWatchdog(s: S, rt: HostAuditRuntime): Promise<"stumm" | "wieder_da" | null> {
  const now = rt.now();
  const cursor = readCursor(await getState(s, HOST_SOURCE));
  const times = [cursor.lastHeartbeatAt, cursor.lastEventAt].filter((t): t is string => t !== null).map((t) => Date.parse(t));
  const alive = times.length ? Math.max(...times) : null;
  if (cursor.silentSince) {
    if (alive !== null && alive > Date.parse(cursor.silentSince) && now - alive < SILENT_AFTER_MS) {
      await s.securityLog.record({ kind: "host.wieder_da", severity: "info", details: { silentSince: cursor.silentSince, at: new Date(alive).toISOString() } });
      cursor.silentSince = null;
      await saveCursor(s, cursor);
      return "wieder_da";
    }
    return null;
  }
  const ref = Math.max(alive ?? 0, rt.startedAt);
  if (now - ref < SILENT_AFTER_MS) return null;
  await s.securityLog.record({
    kind: "host.stumm",
    severity: "high",
    details: { lastSeenAt: alive === null ? null : new Date(alive).toISOString(), minutes: Math.floor((now - ref) / 60_000) },
  });
  cursor.silentSince = new Date(alive ?? rt.startedAt).toISOString();
  await saveCursor(s, cursor);
  return "stumm";
}

/** Fehlermeldung ohne Inhalte, verständlich für die Sicherheitszentrale. */
function describeError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "Keine Leseberechtigung für die Ereignisdatei der Server-Überwachung";
  if (code === "ENOENT") return "Ordner der Server-Überwachung nicht gefunden";
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** Durchgang mit Wächter, Flutmeldung, Lebenszeichen und Fehler in source_state. Wirft nie. */
export async function runHostAudit(s: S, dir: string, rt: HostAuditRuntime): Promise<HostIngestResult & { error?: string }> {
  let result: HostIngestResult = { recorded: 0, heartbeats: 0, skipped: 0, flooded: 0 };
  let error: string | undefined;
  try {
    result = await ingestHostAudit(s, dir, rt);
    if (result.skipped > 0) console.warn(`Server-Überwachung: ${result.skipped} ungültige Zeilen übersprungen`);
  } catch (err) {
    error = describeError(err);
  }
  try {
    const flood = rt.gate.roll(rt.now());
    if (flood) await recordFlood(s, flood);
  } catch (err) {
    error ??= describeError(err);
  }
  try {
    await checkHostWatchdog(s, rt);
  } catch (err) {
    error ??= describeError(err);
  }
  try {
    await markRun(s, HOST_SOURCE, error ? { ok: false, error } : { ok: true });
  } catch {
    // Datenbank nicht erreichbar: nächster Durchgang versucht es wieder.
  }
  return error ? { ...result, error } : result;
}

// ---------------------------------------------------------------- Ablauf

/** Startet die Übernahme: alle intervalMs ein Durchgang (nie zwei gleichzeitig). stop() wartet auf einen laufenden. */
export function startHostAudit(s: S, dir: string, options: { intervalMs?: number; runtime?: HostAuditRuntime } = {}): () => Promise<void> {
  const intervalMs = options.intervalMs ?? 3_000;
  const rt = options.runtime ?? createHostAuditRuntime();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(tick, intervalMs);
    timer.unref();
  };
  const tick = () => {
    running = runHostAudit(s, dir, rt)
      .then(() => {})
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
