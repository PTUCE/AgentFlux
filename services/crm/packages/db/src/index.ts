import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema.ts";
import { runMigrations, type MigrationTarget } from "./migrate.ts";

export * as schema from "./schema.ts";
export { runMigrations, MIGRATIONS_DIR, type MigrationTarget } from "./migrate.ts";

export type Schema = typeof schema;

/** Verbindung zu PostgreSQL für Server und Worker. */
export function createDatabase(url: string, options: { max?: number } = {}) {
  const client = postgres(url, {
    max: options.max ?? 5,
    // Keine Werte in Fehlermeldungen protokollieren, sie könnten Kundendaten enthalten.
    debug: false,
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  const migrationTarget: MigrationTarget = {
    exec: (sql) => client.unsafe(sql),
    appliedVersions: async () => (await client`SELECT version FROM schema_migrations`).map((r) => String(r.version)),
  };
  return {
    db,
    close: () => client.end({ timeout: 5 }),
    migrate: () => runMigrations(migrationTarget),
  };
}
