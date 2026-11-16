import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Schema } from "@crm/db";

/** Gemeinsamer Typ für PostgreSQL (Betrieb) und PGlite (Tests). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
