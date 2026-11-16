/**
 * Bremsen gegen Durchprobieren. Läuft im Arbeitsspeicher;
 * das Tool hat genau einen Server-Prozess.
 */

interface Entry {
  failures: number[];
  blockedUntil: number;
  strikes: number;
}

/** Obergrenze je Tabelle: schützt den Arbeitsspeicher, wenn viele Adressen gleichzeitig anklopfen. */
const MAX_ENTRIES = 50_000;

/**
 * Schlüssel für die Bremsen: IPv4 einzeln, IPv6 je /64-Netz. Sonst bekäme ein Angreifer mit einem
 * eigenen /64-Netz (Milliarden Adressen) für jede Anfrage einen frischen Zähler.
 */
export function limitKey(ip: string | null | undefined): string {
  if (!ip) return "unbekannt";
  const v4 = ip.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (v4) return v4[1]!;
  if (!ip.includes(":")) return ip;
  const lower = ip.toLowerCase().replace(/%.*$/, "");
  const parts = lower.split("::");
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return `${full
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export class FailureLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly maxFailures: number,
    private readonly windowMs: number,
    private readonly baseBlockMs: number,
    private readonly maxBlockMs: number,
  ) {}

  /** Wie lange der Schlüssel noch gesperrt ist (0 = frei). */
  blockedFor(key: string, now = Date.now()): number {
    const e = this.entries.get(key);
    return e && e.blockedUntil > now ? e.blockedUntil - now : 0;
  }

  /** Meldet einen Fehlschlag. Gibt die Sperrdauer zurück, falls jetzt gesperrt wird. */
  fail(key: string, now = Date.now()): number {
    if (!this.entries.has(key) && this.entries.size >= MAX_ENTRIES) this.sweep(now);
    const e = this.entries.get(key) ?? { failures: [], blockedUntil: 0, strikes: 0 };
    e.failures = e.failures.filter((t) => now - t < this.windowMs);
    e.failures.push(now);
    let blockMs = 0;
    if (e.failures.length >= this.maxFailures) {
      blockMs = Math.min(this.baseBlockMs * 2 ** e.strikes, this.maxBlockMs);
      e.blockedUntil = now + blockMs;
      e.strikes += 1;
      e.failures = [];
    }
    this.entries.set(key, e);
    return blockMs;
  }

  /** Erfolgreiche Anmeldung: Zähler und Verschärfung zurücksetzen. */
  success(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Aufräumen alter Einträge, damit der Speicher nicht wächst. Die Verschärfung (strikes) verfällt,
   * wenn die letzte Sperre länger als die Höchstdauer zurückliegt.
   */
  sweep(now = Date.now()): void {
    for (const [key, e] of this.entries) {
      const quiet = e.blockedUntil < now && e.failures.every((t) => now - t >= this.windowMs);
      if (quiet && (e.strikes === 0 || now - e.blockedUntil > this.maxBlockMs)) this.entries.delete(key);
    }
  }
}

/** Einfache Begrenzung der Anfragen pro Adresse und Minute. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    if (!this.hits.has(key) && this.hits.size >= MAX_ENTRIES) {
      this.sweep(now);
      if (this.hits.size >= MAX_ENTRIES) return false;
    }
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [key, list] of this.hits) if (list.every((t) => now - t >= this.windowMs)) this.hits.delete(key);
  }
}

/** Merkt sich Einmalnummern, damit ein abgefangener Umschlag nicht wiederholt werden kann. */
export class NonceCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs: number) {}

  /** true, wenn die Nummer neu ist (und merkt sie sich), false bei Wiederholung. */
  remember(deviceId: string, nonce: string, now = Date.now()): boolean {
    const key = `${deviceId}:${nonce}`;
    const expires = this.seen.get(key);
    if (expires && expires > now) return false;
    if (this.seen.size >= MAX_ENTRIES * 4) {
      this.sweep(now);
      if (this.seen.size >= MAX_ENTRIES * 4) return false;
    }
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [key, exp] of this.seen) if (exp <= now) this.seen.delete(key);
  }
}
