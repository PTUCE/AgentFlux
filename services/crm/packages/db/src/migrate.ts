import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** Minimale Schnittstelle, damit dieselben Migrationen mit PostgreSQL und PGlite (Tests) laufen. */
export interface MigrationTarget {
  /** Führt ein SQL-Skript mit mehreren Anweisungen aus. */
  exec(sql: string): Promise<unknown>;
  /** Liefert die bereits angewendeten Versionen. */
  appliedVersions(): Promise<string[]>;
}

export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Wendet alle noch fehlenden Migrationen in Reihenfolge an, jede in einer eigenen Transaktion. */
export async function runMigrations(target: MigrationTarget, dir = MIGRATIONS_DIR): Promise<string[]> {
  await target.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set(await target.appliedVersions());
  const files = (await readdir(dir)).filter((f) => FILE_PATTERN.test(f)).sort();
  const newlyApplied: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    if (applied.has(version)) continue;
    const body = await readFile(join(dir, file), "utf8");
    await target.exec(`BEGIN;\n${body}\nINSERT INTO schema_migrations (version) VALUES ('${version}');\nCOMMIT;`);
    newlyApplied.push(version);
  }
  return newlyApplied;
}
