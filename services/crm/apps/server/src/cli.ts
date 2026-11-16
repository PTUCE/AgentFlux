/**
 * Werkzeuge für die Einrichtung auf dem Server. Aufruf:
 *   pnpm --filter @crm/server cli keys:generate <datei>
 *   pnpm --filter @crm/server cli fieldkey:generate <datei>
 *   pnpm --filter @crm/server cli invite:bootstrap --name "Name" --email adresse@beispiel.test
 *   pnpm --filter @crm/server cli devices:pending
 *   pnpm --filter @crm/server cli device:approve XXXX-XXXX-XXXX-XXXX
 *   pnpm --filter @crm/server cli settings:test imap|smtp|calendly|bexio   (nur lesend, zeigt nur das Ergebnis)
 *   pnpm --filter @crm/server cli sync:run postfach|calendly|bexio         (ein Abgleich, nur lesend; zeigt nur Zählungen)
 *   pnpm --filter @crm/server cli sync:probe postfach|calendly|bexio|alle [--import]
 *       Probelauf: alles wird am Ende verworfen. „alle“: Postfach, Calendly, Bexio in einer Transaktion;
 *       --import: vorher die Mails aus der Standardeingabe einspielen (wie sync:import)
 *   … | pnpm --filter @crm/server cli sync:import [--probe]
 *       Übernahme aus Thunderbird: JSON Lines über die Standardeingabe; --probe verwirft alles am Ende
 *   pnpm --filter @crm/server cli zoom:scan [--probe]
 *       Zoom: alle vergangenen Kennenlerngespräche seit dem Stichtag prüfen (erschienen oder nicht), nur lesend;
 *       --probe verwirft am Ende alles
 *   … | pnpm --filter @crm/server cli sync:rebuild [--probe]
 *       Neuaufbau des Boards: Thunderbird-Übernahme (Standardeingabe), Calendly und Bexio auf einer Zeitachse mit
 *       den echten Daten; löscht vorher alle aus den Quellen abgeleiteten Daten (bricht ab bei Daten von Hand)
 *   pnpm --filter @crm/server cli pruefung:run [--probe]
 *       Selbstkontrolle sofort (sonst täglich ab 6 Uhr im Server): Widersprüche zwischen Daten und Spalte in den
 *       Eingangskorb; --probe zeigt nur die Funde und schreibt nichts
 *   pnpm --filter @crm/server cli erinnerung:run [--probe]
 *       Automatische Erinnerungen sofort (sonst stündlich im Server, nur wenn eingeschaltet und Mo–Fr 8–18 Uhr);
 *       --probe zeigt nur, wer jetzt eine bekäme (auch bei ausgeschalteten Arten), verschickt nichts
 *   pnpm --filter @crm/server cli sync:verify
 *       Vergleichslauf: alle Mails (Postfach), Termine (Calendly) und Rechnungen (Bexio) seit dem Stichtag noch einmal
 *       durch die heutigen Regeln, dann Vergleich Karte für Karte mit dem Board; alles wird verworfen
 * Die Dateien gehören in den verschlüsselten Container, nie ins Repository.
 */
import { writeFile, access } from "node:fs/promises";
import { parseArgs } from "node:util";
import { generateServerKeyMaterial, randomBytes, toBase64Url } from "@crm/crypto";
import { openDatabase } from "./database.ts";
import { loadConfig } from "./config.ts";
import { approveDeviceOnServer, createInvitation, pendingDevices } from "./ops/auth.ts";
import { SecurityLog } from "./security/securityLog.ts";
import { loadFieldKey } from "./keys.ts";
import { testConnection } from "./settings/connections.ts";
import { SECTION_NAMES, type Section } from "./settings/store.ts";
import { runSource, SOURCES, type SourceName } from "./sync/scheduler.ts";
import { ALL_SOURCES, importMails, probe, type ProbeSource } from "./sync/probe.ts";
import { rebuild } from "./sync/rebuild.ts";
import { scanZoom } from "./sync/zoomScan.ts";
import { runSelfCheck, SELFCHECK } from "./sync/selfcheck.ts";
import { reminderTick, runReminders } from "./sync/reminders.ts";
import { verifyBoard } from "./sync/verify.ts";
import { acquireLease, leaseOwner, markRun } from "./sync/state.ts";

/** Mails für die Übernahme kommen nur über die Standardeingabe (keine Datei auf dem Server). */
function importInput(): NodeJS.ReadStream {
  if (process.stdin.isTTY) throw new Error("Mails bitte über die Standardeingabe übergeben, z. B.: cat export.jsonl | … sync:import --probe");
  return process.stdin;
}

async function writeNew(path: string, content: string) {
  try {
    await access(path);
    throw new Error(`${path} existiert schon; nichts überschrieben`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await writeFile(path, content, { mode: 0o600, flag: "wx" });
}

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "keys:generate": {
    const path = rest[0];
    if (!path) throw new Error("Pfad fehlt");
    const material = await generateServerKeyMaterial();
    await writeNew(path, JSON.stringify({ keys: [material] }, null, 2));
    console.log("Serverschlüssel erzeugt.");
    console.log(`Für den Bau der App (öffentlich, kein Geheimnis):`);
    console.log(`  VITE_SERVER_KID=${material.kid}`);
    console.log(`  VITE_SERVER_PUBLIC_KEY=${material.publicKey}`);
    break;
  }
  case "fieldkey:generate": {
    const path = rest[0];
    if (!path) throw new Error("Pfad fehlt");
    await writeNew(path, toBase64Url(randomBytes(32)) + "\n");
    console.log("Feldschlüssel erzeugt.");
    break;
  }
  case "invite:bootstrap": {
    const { values } = parseArgs({ args: rest, options: { name: { type: "string" }, email: { type: "string" } } });
    if (!values.name || !values.email) throw new Error("--name und --email nötig");
    const config = loadConfig();
    const { db, close, migrate } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    await migrate();
    const token = await createInvitation(db, {
      name: values.name,
      email: values.email,
      role: "superadmin",
      createdBy: null,
      bootstrap: true,
    });
    console.log("Einladung für den ersten Superadmin (24 Stunden gültig, nur einmal verwendbar):");
    console.log(`  ${config.ORIGIN}/crm/#/einladung/${token}`);
    console.log("Das Gerät wartet danach auf Freigabe: device:approve <Gerätecode vom Bildschirm>");
    await close();
    break;
  }
  case "devices:pending": {
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const rows = await pendingDevices(db);
    if (rows.length === 0) console.log("Kein Gerät wartet auf Freigabe.");
    for (const r of rows) {
      console.log(`${r.fingerprint}  ${r.userName} <${r.email}> (${r.role}), Gerät „${r.deviceName}“, seit ${r.createdAt.toISOString()}, Land ${r.lastCountry ?? "?"}`);
    }
    await close();
    break;
  }
  case "device:approve": {
    const code = rest[0];
    if (!code) throw new Error("Gerätecode fehlt: device:approve XXXX-XXXX-XXXX-XXXX");
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    try {
      const d = await approveDeviceOnServer(db, new SecurityLog(db), code);
      console.log(`Freigegeben: Gerät „${d.deviceName}“ von ${d.userName} <${d.email}>. Jetzt im Browser anmelden.`);
    } finally {
      await close();
    }
    break;
  }
  case "settings:test": {
    const section = rest[0] as Section;
    if (!SECTION_NAMES.includes(section) || section === "general") throw new Error("Abschnitt: imap, smtp, calendly oder bexio");
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    try {
      const r = await testConnection(db, await loadFieldKey(config.FIELD_KEY_FILE), section);
      console.log(`${section}: ${r.ok ? "ok" : "fehlgeschlagen"} – ${r.message}`);
    } finally {
      await close();
    }
    break;
  }
  case "sync:run": {
    const source = rest[0] as SourceName;
    if (!(source in SOURCES)) throw new Error("Quelle: postfach, calendly oder bexio");
    const config = loadConfig();
    if (!config.SYNC_LIVE) throw new Error("Abgleich mit echten Daten nicht freigegeben (SYNC_LIVE=0). Für einen Probelauf: sync:probe");
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    try {
      const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
      const r = await runSource({ db, fieldKey: await loadFieldKey(config.FIELD_KEY_FILE), broadcaster }, source, { kind: "cli" });
      console.log(`${source}: ${r.ok ? "ok" : "fehlgeschlagen"}${r.processed !== undefined ? ` – ${r.processed} verarbeitet` : ""}${r.skipped ? ` – übersprungen (${r.skipped})` : ""}${r.error ? ` – ${r.error}` : ""}`);
    } finally {
      await close();
    }
    break;
  }
  case "sync:probe": {
    // Probelauf mit echten Zugängen, nur lesend: läuft in einer Transaktion, die am Ende immer
    // zurückgerollt wird. Es bleiben keine Daten in der Datenbank; ausgegeben werden nur Zählungen.
    const arg = rest[0];
    const sources: ProbeSource[] = arg === "alle" ? ALL_SOURCES : arg && arg in SOURCES ? [arg as ProbeSource] : [];
    if (!sources.length) throw new Error("Quelle: postfach, calendly, bexio oder alle (dazu optional --import)");
    const unknown = rest.slice(1).filter((a) => a !== "--import");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const withImport = rest.includes("--import");
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      // Erneuerte Bexio-Tokens ausserhalb der Transaktion speichern (tokenDb), sonst ginge die Verbindung verloren.
      await probe({ db, fieldKey, broadcaster }, { sources, importInput: withImport ? importInput() : undefined, tokenDb: db, owner: leaseOwner("cli"), log: (l) => console.log(l) });
    } finally {
      await close();
    }
    break;
  }
  case "sync:import": {
    // Übernahme aus Thunderbird: JSON Lines über die Standardeingabe. Mit --probe wird alles
    // am Ende verworfen; ohne nur, wenn der Abgleich mit echten Daten freigegeben ist.
    const unknown = rest.filter((a) => a !== "--probe");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const probeOnly = rest.includes("--probe");
    const config = loadConfig();
    if (!probeOnly && !config.SYNC_LIVE) throw new Error("Abgleich mit echten Daten nicht freigegeben (SYNC_LIVE=0). Für einen Probelauf: sync:import --probe");
    const input = importInput();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      if (probeOnly) await probe({ db, fieldKey, broadcaster }, { sources: [], importInput: input, tokenDb: db, owner: leaseOwner("cli"), log: (l) => console.log(l) });
      else await importMails({ db, fieldKey, broadcaster }, { input, owner: leaseOwner("cli"), log: (l) => console.log(l) });
    } finally {
      await close();
    }
    break;
  }
  case "zoom:scan": {
    const unknown = rest.filter((a) => a !== "--probe");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const probeOnly = rest.includes("--probe");
    const config = loadConfig();
    if (!probeOnly && !config.SYNC_LIVE) throw new Error("Abgleich mit echten Daten nicht freigegeben (SYNC_LIVE=0). Für einen Probelauf: zoom:scan --probe");
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      await scanZoom({ db, fieldKey, broadcaster }, { probe: probeOnly, owner: leaseOwner("cli"), log: (l) => console.log(l) });
    } finally {
      await close();
    }
    break;
  }
  case "sync:rebuild": {
    const unknown = rest.filter((a) => a !== "--probe");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const probeOnly = rest.includes("--probe");
    const config = loadConfig();
    if (!probeOnly && !config.SYNC_LIVE) throw new Error("Abgleich mit echten Daten nicht freigegeben (SYNC_LIVE=0). Für einen Probelauf: sync:rebuild --probe");
    const input = importInput();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      await rebuild({ db, fieldKey, broadcaster }, { input, owner: leaseOwner("cli"), log: (l) => console.log(l), probe: probeOnly, tokenDb: db });
    } finally {
      await close();
    }
    break;
  }
  case "pruefung:run": {
    const unknown = rest.filter((a) => a !== "--probe");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const probeOnly = rest.includes("--probe");
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      const s = { db, fieldKey, broadcaster };
      const lease = probeOnly ? null : await acquireLease(db, SELFCHECK, leaseOwner("cli"));
      if (!probeOnly && !lease) throw new Error("Selbstkontrolle läuft gerade (Sperre belegt), bitte später erneut");
      try {
        const r = await runSelfCheck(s, { probe: probeOnly });
        if (!probeOnly) await markRun(s, SELFCHECK, { ok: true });
        for (const f of r.findings) {
          console.log(`
${f.name} [${f.stage}]${f.wonElsewhere.length ? ` (weitere Karte: ${f.wonElsewhere.join(", ")})` : ""}`);
          for (const line of f.facts) console.log(`    ${line}`);
        }
        console.log(`
Funde: ${r.found}${probeOnly ? " (Probelauf, nichts geschrieben)" : `, neu im Eingangskorb: ${r.added}, nachgeführt: ${r.updated}, von selbst erledigt: ${r.closed}`}`);
      } finally {
        await lease?.release().catch(() => {});
      }
    } finally {
      await close();
    }
    break;
  }
  case "sync:verify": {
    if (rest.length) throw new Error(`Unbekannte Angabe: ${rest.join(" ")}`);
    const config = loadConfig();
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      const r = await verifyBoard({ db, fieldKey, broadcaster }, { owner: leaseOwner("cli"), log: (l) => console.log(l), tokenDb: db });
      const titles = { spalte: "Andere Spalte", markierungen: "Gleiche Spalte, andere Markierungen", nachfassen: "Gleiche Spalte, andere Zahl an Nachfass-Runden" } as const;
      for (const what of ["spalte", "markierungen", "nachfassen"] as const) {
        const list = r.differences.filter((d) => d.what === what);
        if (!list.length) continue;
        console.log(`${titles[what]} (${list.length}):`);
        for (const d of list) console.log(`  ${d.name}: Board «${d.board ?? "keine Karte"}», nach Regeln «${d.rules ?? "keine Karte"}»${d.lastMove ? ` (zuletzt: ${d.lastMove})` : ""}`);
      }
    } finally {
      await close();
    }
    break;
  }
  case "erinnerung:run": {
    const unknown = rest.filter((a) => a !== "--probe");
    if (unknown.length) throw new Error(`Unbekannte Angabe: ${unknown.join(" ")}`);
    const probeOnly = rest.includes("--probe");
    const config = loadConfig();
    if (!probeOnly && !config.SYNC_LIVE) throw new Error("Abgleich mit echten Daten nicht freigegeben (SYNC_LIVE=0). Für einen Probelauf: erinnerung:run --probe");
    const { db, close } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
    const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
    const broadcaster = { publish: async () => {} } as unknown as Parameters<typeof runSource>[0]["broadcaster"];
    try {
      const s = { db, fieldKey, broadcaster };
      const r = probeOnly ? await runReminders(s, { probe: true }) : await reminderTick(s, leaseOwner("cli"));
      if (!r) throw new Error("Erinnerungen laufen gerade (Sperre belegt), bitte später erneut");
      for (const p of r.planned) console.log(`  ${p.dueAt.toISOString().slice(0, 16)} · ${p.kind === "nicht_erschienen" ? "Nicht erschienen" : "Kein Termin"} · Schritt ${p.step} (${p.days} Tage) · ${p.name}`);
      if (r.skipped) console.log(r.skipped === "aus" ? "Erinnerungen sind ausgeschaltet (Einstellungen → Erinnerungen)." : "Ausserhalb der Versandzeit (Mo–Fr 8–18 Uhr).");
      console.log(`Fällig: ${r.due}${probeOnly ? " (Probelauf, nichts verschickt)" : `, verschickt: ${r.sent}, fehlgeschlagen: ${r.failed}${r.errors.length ? ` (${r.errors.join(" ")})` : ""}`}`);
    } finally {
      await close();
    }
    break;
  }
  default:
    console.log(
      "Befehle: keys:generate <datei> | fieldkey:generate <datei> | invite:bootstrap --name … --email … | devices:pending | device:approve <Gerätecode> | settings:test <abschnitt> | sync:run <quelle> | sync:probe <quelle|alle> [--import] | sync:import [--probe] | sync:rebuild [--probe] | zoom:scan [--probe] | pruefung:run [--probe] | erinnerung:run [--probe] | sync:verify",
    );
}
