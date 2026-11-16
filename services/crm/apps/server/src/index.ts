import { serveWeb } from "./web.ts";
import { loadConfig } from "./config.ts";
import { loadDecoyKey, loadFieldKey, loadServerKeys } from "./keys.ts";
import { createPasskeyService } from "./auth/passkeys.ts";
import { buildApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import { startSync } from "./sync/scheduler.ts";
import { startConnectionIngest } from "./security/connections.ts";
import { startHostAudit } from "./security/hostAudit.ts";
import { AlertMailer } from "./mail/alerts.ts";

const config = loadConfig();
const { db, close, migrate } = await openDatabase(config.DATABASE_URL, config.NODE_ENV);
const applied = await migrate();
if (applied.length) console.log(`Migrationen angewendet: ${applied.join(", ")}`);

const keys = await loadServerKeys(config.SERVER_KEYS_FILE);
const fieldKey = await loadFieldKey(config.FIELD_KEY_FILE);
const decoyKey = await loadDecoyKey(config.FIELD_KEY_FILE);

// Warnungen per Mail an die Superadmins (gesammelt, nur wenn der Mailversand eingerichtet ist); nie in Tests.
const mailer = config.NODE_ENV !== "test" ? new AlertMailer({ db, fieldKey, origin: config.ORIGIN }) : undefined;

const { app, services } = buildApp({
  db,
  config,
  serverPrivateKeys: keys.privateKeys,
  fieldKey,
  decoyKey,
  passkeys: createPasskeyService({ rpId: config.RP_ID, rpName: config.RP_NAME, origin: config.ORIGIN }),
  ...(mailer ? { notifier: mailer } : {}),
  logger: config.NODE_ENV !== "test",
});

// Sitzungsschlüssel lagen nur im Arbeitsspeicher; nach einem Neustart sind alte Sitzungen ungültig.
await services.sessions.endOrphans();
await services.securityLog.record({ kind: "server.start", severity: "info" });

// Abgleich mit Postfach, Calendly und Bexio (nur lesend); jede Quelle nur, wenn in den Einstellungen eingeschaltet.
const stopSync = config.NODE_ENV !== "test" && config.SYNC_LIVE ? startSync(services) : () => {};
if (!config.SYNC_LIVE) console.log("Abgleich nicht freigegeben (SYNC_LIVE=0): es werden keine echten Daten übernommen.");

// Verbindungsprotokoll: Zugriffsprotokoll von Caddy übernehmen (nur lesend, unabhängig von SYNC_LIVE).
const stopIngest =
  config.NODE_ENV !== "test" && config.CONNECTION_LOG_DIR ? startConnectionIngest(services, config.CONNECTION_LOG_DIR) : async () => {};

// Server-Überwachung: Ereignisse des Weiterleiters auf dem Server übernehmen (nur lesend), Wächter für Lebenszeichen.
const stopHostAudit = config.NODE_ENV !== "test" && config.HOST_AUDIT_DIR ? startHostAudit(services, config.HOST_AUDIT_DIR) : async () => {};

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopSync();
  await stopIngest();
  await stopHostAudit();
  // Wartende Warnungen noch verschicken (höchstens 8 Sekunden: Docker beendet nach 10 Sekunden hart).
  await mailer?.close(8_000);
  await app.close();
  await close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (process.env.CRM_WEB_DIR) await serveWeb(app, process.env.CRM_WEB_DIR, keys.publicKeys[0]!);
await app.listen({ port: config.PORT, host: config.HOST });
