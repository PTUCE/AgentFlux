import { createDatabase, runMigrations, schema } from "@crm/db";
import type { Db } from "./db.ts";

/**
 * Öffnet die Datenbank. Im Betrieb immer PostgreSQL. Für die lokale Entwicklung ohne
 * Docker gibt es "pglite:<ordner>": ein eingebettetes PostgreSQL im selben Prozess.
 */
export async function openDatabase(url: string, nodeEnv: string): Promise<{ db: Db; close: () => Promise<void>; migrate: () => Promise<string[]> }> {
  if (url.startsWith("pglite:")) {
    if (nodeEnv === "production") throw new Error("PGlite ist nur für die lokale Entwicklung erlaubt");
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const dir = url.slice("pglite:".length);
    const pg = new PGlite(dir || undefined);
    return {
      db: drizzle(pg, { schema }) as unknown as Db,
      close: () => pg.close(),
      migrate: () =>
        runMigrations({
          exec: (sql) => pg.exec(sql),
          appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
        }),
    };
  }
  const { db, close, migrate } = createDatabase(url);
  return { db: db as unknown as Db, close, migrate };
}
