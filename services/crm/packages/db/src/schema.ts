/**
 * Drizzle-Schema, deckungsgleich mit den Migrationen in migrations/.
 * Die SQL-Dateien sind massgeblich; ein Test prüft, dass beide zusammenpassen.
 */
import {
  bigserial,
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  numeric,
  date,
  pgTable,
  serial,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  role: text("role", { enum: ["superadmin", "admin", "mitarbeit"] }).notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: ts("created_at").notNull().defaultNow(),
  /** Gelöschtes Konto (0015_user_deleted.sql): inaktiv, ohne Passkeys, Geräte gesperrt, E-Mail-Adresse frei. */
  deletedAt: ts("deleted_at"),
});

export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: bytea("token_hash").notNull().unique(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  role: text("role", { enum: ["superadmin", "admin", "mitarbeit"] }).notNull(),
  bootstrap: boolean("bootstrap").notNull().default(false),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  usedBy: uuid("used_by").references(() => users.id),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const passkeys = pgTable("passkeys", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: bytea("public_key").notNull(),
  counter: bigint("counter", { mode: "number" }).notNull().default(0),
  transports: text("transports").array().notNull().default([]),
  deviceType: text("device_type", { enum: ["singleDevice", "multiDevice"] }).notNull(),
  backedUp: boolean("backed_up").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastUsedAt: ts("last_used_at"),
  blockedAt: ts("blocked_at"),
});

export const devices = pgTable("devices", {
  id: text("id").primaryKey(),
  userId: uuid("user_id").references(() => users.id),
  name: text("name").notNull().default(""),
  userAgent: text("user_agent").notNull().default(""),
  publicKey: jsonb("public_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  status: text("status", { enum: ["pending", "approved", "rejected", "blocked"] }).notNull(),
  approvedBy: uuid("approved_by").references(() => users.id),
  approvedAt: ts("approved_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at"),
  lastIp: text("last_ip"),
  lastCountry: text("last_country"),
});

export const sessions = pgTable("sessions", {
  idHash: bytea("id_hash").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  deviceId: text("device_id").notNull().references(() => devices.id),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastActiveAt: ts("last_active_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  reauthAt: ts("reauth_at"),
  ip: text("ip"),
  endedAt: ts("ended_at"),
  endReason: text("end_reason"),
});

export const serverKeys = pgTable("server_keys", {
  kid: text("kid").primaryKey(),
  publicKey: text("public_key").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  retiredAt: ts("retired_at"),
});

export const appReleases = pgTable("app_releases", {
  version: text("version").primaryKey(),
  sha256: text("sha256").notNull(),
  signature: text("signature").notNull(),
  releasedAt: ts("released_at").notNull().defaultNow(),
});

export const stages = pgTable("stages", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  position: integer("position").notNull(),
  kind: text("kind", { enum: ["open", "won", "lost"] }).notNull(),
  color: text("color").notNull().default("#64748b"),
});

export const contacts = pgTable("contacts", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email"),
  emailNorm: text("email_norm"),
  phoneEnc: bytea("phone_enc"),
  firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
  /** Voller Name als Schlüssel (0008_timeline.sql), siehe nameKeyOf in sync/names.ts. */
  nameKey: text("name_key"),
  /** Name stammt aus einer Quelle und darf durch einen vollständigeren ersetzt werden; false nach Änderung von Hand. */
  nameAuto: boolean("name_auto").notNull().default(true),
});

export const deals = pgTable("deals", {
  id: uuid("id").primaryKey().defaultRandom(),
  contactId: uuid("contact_id").notNull().references(() => contacts.id),
  stageId: integer("stage_id").notNull().references(() => stages.id),
  position: text("position").notNull(),
  ownerId: uuid("owner_id").references(() => users.id),
  package: text("package", { enum: ["klein", "mittel", "gross"] }),
  program: text("program"),
  paymentState: text("payment_state"),
  budgetRaw: text("budget_raw"),
  budgetNorm: text("budget_norm"),
  concernEnc: bytea("concern_enc"),
  source: text("source", { enum: ["formular", "email", "hand", "calendly", "bexio"] }).notNull(),
  flags: text("flags").array().notNull().default([]),
  version: integer("version").notNull().default(1),
  stageSince: ts("stage_since").notNull().defaultNow(),
  closedAt: ts("closed_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  /** Letzte Mail, letzter Termin, letzte Rechnung oder Bewegung (0008_timeline.sql). */
  lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
  /** Kurznotiz auf der Karte, verschlüsselt (0014_card_note.sql); wer sie zuletzt geändert hat und wann. */
  cardNoteEnc: bytea("card_note_enc"),
  cardNoteBy: uuid("card_note_by").references(() => users.id),
  cardNoteAt: ts("card_note_at"),
  /** Achtung: etwas stimmt nicht und muss kontrolliert werden (0019_achtung.sql). Aktiv, solange attentionAt gesetzt ist; Text verschlüsselt. */
  attentionEnc: bytea("attention_enc"),
  attentionBy: uuid("attention_by").references(() => users.id),
  attentionAt: ts("attention_at"),
});

export const dealNotes = pgTable("deal_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  dealId: uuid("deal_id").notNull().references(() => deals.id),
  authorId: uuid("author_id").notNull().references(() => users.id),
  bodyEnc: bytea("body_enc").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const events = pgTable("events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  dealId: uuid("deal_id").references(() => deals.id),
  kind: text("kind").notNull(),
  fromStage: integer("from_stage"),
  toStage: integer("to_stage"),
  actorUser: uuid("actor_user").references(() => users.id),
  actorSystem: text("actor_system"),
  details: jsonb("details").notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const accessLog = pgTable("access_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  deviceId: text("device_id").references(() => devices.id),
  /** Kennung der geöffneten Karte; ohne Fremdschlüssel (0008_timeline.sql), das Protokoll ist nur ergänzbar. */
  dealId: uuid("deal_id"),
  kind: text("kind", { enum: ["geoeffnet", "exportiert", "suche"] }).notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const securityEvents = pgTable("security_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  kind: text("kind").notNull(),
  severity: text("severity", { enum: ["info", "warn", "high"] }).notNull(),
  userId: uuid("user_id").references(() => users.id),
  deviceId: text("device_id"),
  ip: text("ip"),
  country: text("country"),
  userAgent: text("user_agent"),
  details: jsonb("details").notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
  prevHash: bytea("prev_hash").notNull(),
  hash: bytea("hash").notNull().unique(),
});

export const settings = pgTable("settings", {
  section: text("section", { enum: ["imap", "smtp", "calendly", "bexio", "zoom", "general", "erinnerung"] }).primaryKey(),
  value: jsonb("value").notNull().default({}),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id),
  lastTestOk: boolean("last_test_ok"),
  lastTestMessage: text("last_test_message"),
  lastTestAt: ts("last_test_at"),
});

/** Automatische Erinnerungen (0017_erinnerungen.sql): je Karte, Art, Auslöser und Schritt höchstens eine Zeile. */
export const reminders = pgTable("reminders", {
  id: uuid("id").primaryKey().defaultRandom(),
  dealId: uuid("deal_id").notNull().references(() => deals.id),
  kind: text("kind", { enum: ["nicht_erschienen", "kein_termin"] }).notNull(),
  triggerAt: ts("trigger_at").notNull(),
  /** Tage nach dem Auslöser (0018_erinnerungen_tage.sql). */
  step: integer("step").notNull(),
  dueAt: ts("due_at").notNull(),
  status: text("status", { enum: ["sendet", "gesendet", "fehler"] }).notNull(),
  attempts: integer("attempts").notNull().default(1),
  error: text("error"),
  createdAt: ts("created_at").notNull().defaultNow(),
  sentAt: ts("sent_at"),
});

export const settingSecrets = pgTable("setting_secrets", {
  name: text("name").primaryKey(),
  valueEnc: bytea("value_enc").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id),
});

export const alerts = pgTable("alerts", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  securityEventId: bigint("security_event_id", { mode: "number" }).references(() => securityEvents.id),
  severity: text("severity", { enum: ["info", "warn", "high"] }).notNull(),
  title: text("title").notNull(),
  status: text("status", { enum: ["offen", "gesehen", "erledigt"] }).notNull().default("offen"),
  handledBy: uuid("handled_by").references(() => users.id),
  handledAt: ts("handled_at"),
  note: text("note"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- Phase 2: Abgleich (0003_sync.sql)

export const sourceState = pgTable("source_state", {
  source: text("source").primaryKey(),
  cursor: jsonb("cursor").notNull().default({}),
  lastOkAt: ts("last_ok_at"),
  lastRunAt: ts("last_run_at"),
  lastError: text("last_error"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  // Sperre je Quelle (0006_sync_lease.sql)
  leaseUntil: ts("lease_until"),
  leaseOwner: text("lease_owner"),
});

export const emails = pgTable("emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  messageId: text("message_id").notNull().unique(),
  folder: text("folder").notNull(),
  uid: bigint("uid", { mode: "number" }),
  direction: text("direction", { enum: ["ein", "aus"] }).notNull(),
  receivedAt: ts("received_at").notNull(),
  kind: text("kind").notNull(),
  status: text("status", { enum: ["verarbeitet", "eingangskorb", "ignoriert"] }).notNull(),
  dealId: uuid("deal_id").references(() => deals.id),
  dataEnc: bytea("data_enc"),
  createdAt: ts("created_at").notNull().defaultNow(),
  /** Absenderprüfung (0006_sync_lease.sql), z. B. "eigen:cyon", "calendly:ungeprueft"; null ohne Prüfung. */
  senderCheck: text("sender_check"),
});

export const bookings = pgTable("bookings", {
  id: uuid("id").primaryKey().defaultRandom(),
  calendlyUri: text("calendly_uri").notNull().unique(),
  kind: text("kind", { enum: ["kennenlernen", "coaching", "andere"] }).notNull(),
  startAt: ts("start_at").notNull(),
  endAt: ts("end_at"),
  status: text("status", { enum: ["gebucht", "abgesagt", "nicht_erschienen"] }).notNull(),
  inviteeEmailNorm: text("invitee_email_norm"),
  meetingId: text("meeting_id"),
  dealId: uuid("deal_id").references(() => deals.id),
  dataEnc: bytea("data_enc"),
  seenPast: boolean("seen_past").notNull().default(false),
  /** Zoom (0010_zoom_attendance.sql): erschienen | nicht_erschienen | unbekannt; null = noch nicht geprüft. */
  attendance: text("attendance", { enum: ["erschienen", "nicht_erschienen", "unbekannt", "abgesagt"] }),
  attendanceCheckedAt: ts("attendance_checked_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const invoices = pgTable("invoices", {
  id: uuid("id").primaryKey().defaultRandom(),
  bexioId: bigint("bexio_id", { mode: "number" }).notNull().unique(),
  documentNr: text("document_nr").notNull(),
  numberKey: text("number_key").notNull(),
  contactEmailNorm: text("contact_email_norm"),
  nameKey: text("name_key"),
  status: text("status").notNull(),
  currency: text("currency"),
  total: numeric("total", { precision: 12, scale: 2 }),
  paid: numeric("paid", { precision: 12, scale: 2 }).notNull().default("0"),
  program: text("program"),
  issuedAt: date("issued_at"),
  dealId: uuid("deal_id").references(() => deals.id),
  matchVia: text("match_via", { enum: ["rechnungsnummer", "email", "name_datum", "name_eindeutig", "bexio_kontakt", "hand"] }),
  /** Bexio-Kontakt (0012_invoice_contact.sql): weitere Rechnungen desselben Kontakts gehen an dieselbe Person. */
  bexioContactId: bigint("bexio_contact_id", { mode: "number" }),
  dataEnc: bytea("data_enc"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const dealInvoiceRefs = pgTable("deal_invoice_refs", {
  dealId: uuid("deal_id").notNull().references(() => deals.id),
  refKey: text("ref_key").notNull(),
  mailDate: date("mail_date").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const inboxItems = pgTable("inbox_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  source: text("source", { enum: ["email", "calendly", "bexio", "pruefung"] }).notNull(),
  ref: text("ref").notNull(),
  reason: text("reason").notNull(),
  status: text("status", { enum: ["offen", "erledigt", "ignoriert"] }).notNull().default("offen"),
  dataEnc: bytea("data_enc"),
  dealId: uuid("deal_id").references(() => deals.id),
  resolvedBy: uuid("resolved_by").references(() => users.id),
  resolvedAt: ts("resolved_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const contactEmails = pgTable("contact_emails", {
  contactId: uuid("contact_id").notNull().references(() => contacts.id),
  emailNorm: text("email_norm").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- Verbindungsprotokoll (0004_connections.sql)

export const connections = pgTable("connections", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: ts("at").notNull(),
  ip: text("ip"),
  country: text("country"),
  method: text("method").notNull(),
  host: text("host"),
  path: text("path").notNull(),
  status: integer("status").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  durationMs: integer("duration_ms").notNull().default(0),
  userAgent: text("user_agent"),
  cfRay: text("cf_ray"),
});
