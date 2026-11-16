/**
 * Wache für den Grundsatz „Schnittstellen nur lesend“: durchsucht den gesamten Code von Server
 * und Worker nach schreibenden Aufrufen. Schlägt fehl, sobald jemand einen einbaut.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getJson, ReadOnlyError } from "./readonly.ts";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const roots = ["apps/server/src", "apps/worker/src", "packages/parsers/src"].map((r) => join(repo, r)).filter(existsSync);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    // testing/: Testhilfen, die nur in Tests geladen werden (z. B. Anfragen an die eigene App im Speicher)
    if (statSync(p).isDirectory()) return name === "testing" ? [] : files(p);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [p] : [];
  });
}

const sources = roots.flatMap(files).map((p) => ({ path: relative(repo, p).replace(/\\/g, "/"), code: readFileSync(p, "utf8") }));

/** Dateien, die target einbinden (import, export … from, import()), über den aufgelösten Pfad statt den Text. */
function importersOf(target: string): string[] {
  return sources
    .filter((s) =>
      [...s.code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`]([^"'`]+)["'`]/g)].some((m) => {
        const spec = m[1]!;
        if (!spec.startsWith(".")) return false;
        const resolved = posix.normalize(posix.join(posix.dirname(s.path), spec));
        return resolved === target || `${resolved}.ts` === target;
      }),
    )
    .map((s) => s.path)
    .sort();
}

describe("Schnittstellen nur lesend", () => {
  it("findet Quellcode zum Prüfen", () => {
    expect(sources.length).toBeGreaterThan(10);
  });

  it("ruft fetch nur über die Lese-Funktion auf", () => {
    const allowed = ["integrations/readonly.ts", "integrations/oauth.ts"];
    // nur das globale fetch (HTTP); client.fetch(…) ist der lesende IMAP-Befehl FETCH
    const globalFetch = /(^|[^.\w])fetch\s*\(/m;
    const offenders = sources.filter((s) => globalFetch.test(s.code) && !allowed.some((a) => s.path.endsWith(a))).map((s) => s.path);
    expect(offenders).toEqual([]);
  });

  it("enthält keine schreibenden HTTP-Methoden", () => {
    // Einzige Ausnahme: der Token-Tausch bei der Bexio-Anmeldung (oauth.ts), nur an den Token-Endpunkt.
    const offenders = sources
      .filter((s) => /method\s*:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/i.test(s.code) && !s.path.endsWith("integrations/oauth.ts"))
      .map((s) => s.path);
    expect(offenders).toEqual([]);
    const oauth = sources.find((s) => s.path.endsWith("integrations/oauth.ts"))!;
    expect([...oauth.code.matchAll(/\bfetch\s*\(([^,]+),/g)].map((m) => m[1]!.trim())).toEqual(["ZOOM_TOKEN_URL", "BEXIO_TOKEN_URL"]);
    expect(oauth.code).toMatch(/ZOOM_TOKEN_URL = "https:\/\/zoom\.us\/oauth\/token"/);
    expect(oauth.code).toMatch(/BEXIO_TOKEN_URL = `\$\{BEXIO_ISSUER\}\/protocol\/openid-connect\/token`/);
    expect(oauth.code).toMatch(/BEXIO_ISSUER = "https:\/\/auth\.bexio\.com\/realms\/bexio"/);
  });

  it("verlangt bei Bexio nur lesende Berechtigungen", async () => {
    const { BEXIO_SCOPES } = await import("./oauth.ts");
    expect(BEXIO_SCOPES.filter((s) => /edit|write|create|delete/i.test(s))).toEqual([]);
  });

  it("enthält keine schreibenden IMAP-Befehle", () => {
    const write = /\.(messageDelete|messageMove|messageCopy|messageFlagsAdd|messageFlagsSet|messageFlagsRemove|setFlagColor|append|mailboxCreate|mailboxDelete|mailboxRename|mailboxSubscribe|mailboxUnsubscribe|expunge)\s*\(/;
    const offenders = sources.filter((s) => /imapflow/i.test(s.code) && write.test(s.code)).map((s) => s.path);
    expect(offenders).toEqual([]);
  });

  it("öffnet Postfach-Ordner nur schreibgeschützt", () => {
    const offenders: string[] = [];
    for (const s of sources) {
      for (const m of s.code.matchAll(/\.(mailboxOpen|getMailboxLock)\s*\(([^)]*)\)/g)) {
        if (!/readOnly\s*:\s*true/.test(m[2] ?? "")) offenders.push(`${s.path}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("verschickt Mails nur für Einladungen, Sicherheitswarnungen und Erinnerungen", () => {
    const senders = sources.filter((s) => /\.sendMail\s*\(/.test(s.code)).map((s) => s.path);
    expect(senders).toEqual(["apps/server/src/mail/smtp.ts"]);
    expect(importersOf("apps/server/src/mail/smtp.ts")).toEqual(["apps/server/src/mail/alerts.ts", "apps/server/src/mail/invitation.ts", "apps/server/src/mail/reminders.ts"]);
    // Erinnerungen nur aus dem Versand der Erinnerungen; genau ein Versand, über den Mailversand, an die Adresse der Karte.
    expect(importersOf("apps/server/src/mail/reminders.ts")).toEqual(["apps/server/src/sync/reminders.ts"]);
    const reminders = sources.find((s) => s.path === "apps/server/src/mail/reminders.ts")!;
    expect([...reminders.code.matchAll(/sendTextMail\(/g)]).toHaveLength(1);
    expect(reminders.code).toMatch(/const account = await readReminderAccount\(db, fieldKey, \{ test: input\.test === true \}\);/);
    // Testmails nur an die Testadresse aus den Einstellungen
    const engine = sources.find((s) => s.path === "apps/server/src/sync/reminders.ts")!;
    expect([...engine.code.matchAll(/sendReminderMail\(/g)]).toHaveLength(2);
    expect(engine.code).toMatch(/to: cfg\.testAddress,[\s\S]{0,400}test: true,/);
    expect(reminders.code).toMatch(/sendTextMail\(account, \{ to: input\.to, subject, text: fillTemplate\(input\.text, values\) \}\)/);
    const smtp = sources.find((s) => s.path === "apps/server/src/mail/smtp.ts")!;
    expect(smtp.code).not.toMatch(/["']Auto-Submitted["']|["']X-Auto-Response-Suppress["']|["']Precedence["']/);
    // Einladungen nur aus der Konten-Verwaltung, nie aus dem Abgleich.
    expect(importersOf("apps/server/src/mail/invitation.ts")).toEqual(["apps/server/src/ops/admin.ts"]);
    // Warnungen nur beim Start des Servers eingehängt (als Notifier des Sicherheitsprotokolls).
    const alertUsers = importersOf("apps/server/src/mail/alerts.ts");
    expect(alertUsers).toContain("apps/server/src/index.ts");
    expect(alertUsers.filter((p) => !["apps/server/src/index.ts", "apps/server/src/app.ts"].includes(p))).toEqual([]);
    const nodemailer = sources.filter((s) => /["']nodemailer["']/.test(s.code)).map((s) => s.path).sort();
    expect(nodemailer).toEqual(["apps/server/src/mail/smtp.ts", "apps/server/src/settings/connections.ts"]);
    // Die Warnungen haben genau einen Versand, an die selbst ermittelten Empfänger.
    const alerts = sources.find((s) => s.path === "apps/server/src/mail/alerts.ts")!;
    expect([...alerts.code.matchAll(/sendTextMail\(/g)]).toHaveLength(1);
    expect(alerts.code).toMatch(/sendTextMail\(account, \{ to, subject: alertMailSubject\(batch, overflow\), text,/);
  });

  it("lehnt fremde Rechner und unverschlüsselte Adressen ab", async () => {
    await expect(getJson("https://example.org/x", "t")).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(getJson("http://api.bexio.com/2.0/kb_invoice", "t")).rejects.toBeInstanceOf(ReadOnlyError);
  });
});
