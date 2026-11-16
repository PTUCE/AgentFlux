/**
 * Einstellungen der Superadmins.
 * - Normale Werte je Abschnitt als JSON in "settings".
 * - Zugangsdaten nur verschlüsselt in "setting_secrets" (Feldschlüssel, Kontext "setting:<name>").
 *   Sie verlassen den Server nie wieder Richtung Browser; dort steht nur "gesetzt am … von …".
 */
import { z } from "zod";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import type { Db } from "../db.ts";
import { decryptField, encryptField } from "../fieldCrypto.ts";

const host = z
  .string()
  .trim()
  .max(253)
  .refine((v) => v === "" || /^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(v), "Rechnername ungültig, z. B. imap.beispiel.test");
const port = z.coerce.number().int().min(1).max(65535);
const text = (max: number) => z.string().trim().max(max).refine((v) => !/[\r\n\0]/.test(v), "Zeilenumbrüche sind nicht erlaubt");
const emailOrEmpty = z.string().trim().max(200).refine((v) => v === "" || z.string().email().safeParse(v).success, "E-Mail-Adresse ungültig");
/** Mehrzeiliger Text (z. B. Text einer Erinnerung): Zeilenumbrüche erlaubt, keine Steuerzeichen. */
const longText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.replace(/\r\n?/g, "\n").trim())
    .refine((v) => !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v), "Steuerzeichen sind nicht erlaubt");
/** Tage als Liste, z. B. „3, 10“: höchstens 5 Zahlen von 1 bis 120. */
const dayList = z
  .string()
  .trim()
  .max(60)
  .refine((v) => {
    const parts = v.split(/[,;\s]+/).filter(Boolean);
    return parts.length >= 1 && parts.length <= 5 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 1 && Number(p) <= 120);
  }, "Bitte 1 bis 5 Zahlen von 1 bis 120, durch Komma getrennt, z. B. 3, 10");
/** Link für die Buchung (nur https). */
const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => {
    if (v === "") return true;
    if (/\s/.test(v)) return false;
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "Bitte einen Link mit https://");

/** Platzhalter in den Texten der Erinnerungen. */
export const REMINDER_PLACEHOLDERS = ["vorname", "name", "link", "termin"] as const;
const placeholdersOk = (v: string) => [...v.matchAll(/\{([^{}]*)\}/g)].every((m) => (REMINDER_PLACEHOLDERS as readonly string[]).includes(m[1]!));
const PLACEHOLDER_HINT = `Unbekannter Platzhalter. Erlaubt: ${REMINDER_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`;

export const DEFAULT_NOSHOW_TEXT = [
  "Guten Tag {vorname}",
  "",
  "Schade, dass es mit unserem Kennenlerngespräch am {termin} nicht geklappt hat. Gerne finden wir einen neuen Termin. Hier können Sie ihn direkt buchen:",
  "{link}",
  "",
  "Herzliche Grüsse",
  "AgentFlux",
].join("\n");

export const DEFAULT_NOBOOKING_TEXT = [
  "Guten Tag {vorname}",
  "",
  "Vielen Dank für Ihre Anfrage. Gerne lernen wir Sie in einem Kennenlerngespräch kennen. Hier können Sie Ihren Termin direkt buchen:",
  "{link}",
  "",
  "Herzliche Grüsse",
  "AgentFlux",
].join("\n");

const emailList = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => v === "" || v.split(/[,;\s]+/).filter(Boolean).every((e) => z.string().email().safeParse(e).success), "Eine der E-Mail-Adressen ist ungültig");

export const SECTIONS = {
  imap: {
    values: z.object({
      enabled: z.boolean().default(false),
      host: host.default(""),
      port: port.default(993),
      user: text(200).default(""),
      inboxFolder: text(200).default("INBOX"),
      sentFolder: text(200).default(""),
      startDate: z
        .string()
        .trim()
        .default("")
        .refine((v) => v === "" || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && v >= "2026-01-01"), "Datum ungültig (frühestens 2026-01-01)"),
    }),
    secrets: ["password"],
  },
  smtp: {
    values: z.object({
      enabled: z.boolean().default(false),
      host: host.default(""),
      port: port.default(465),
      user: text(200).default(""),
      fromName: text(100)
        .default("")
        .refine((v) => !/[<>"@]/.test(v), "Bitte nur den Namen, ohne Adresse und ohne < > \" @"),
      from: emailOrEmpty.default(""),
      recipients: emailList.default(""),
    }),
    secrets: ["password"],
  },
  erinnerung: {
    values: z
      .object({
        enabled: z.boolean().default(false),
        bookingLink: httpsUrl.default(""),
        /** Adresse für Testmails („So sieht die Erinnerung aus“), z. B. die eigene. */
        testAddress: emailOrEmpty.default(""),
        noShowEnabled: z.boolean().default(false),
        noShowDays: dayList.default("1, 7"),
        noShowSubject: text(200).default("Neuer Termin für unser Kennenlerngespräch").refine(placeholdersOk, PLACEHOLDER_HINT),
        noShowText: longText(5000).default(DEFAULT_NOSHOW_TEXT).refine(placeholdersOk, PLACEHOLDER_HINT),
        noBookingEnabled: z.boolean().default(false),
        noBookingDays: dayList.default("3, 10"),
        noBookingSubject: text(200).default("Ihr Kennenlerngespräch").refine(placeholdersOk, PLACEHOLDER_HINT),
        noBookingText: longText(5000).default(DEFAULT_NOBOOKING_TEXT).refine(placeholdersOk, PLACEHOLDER_HINT),
      })
      .superRefine((v, ctx) => {
        for (const [on, subject, body, label] of [
          [v.noShowEnabled, v.noShowSubject, v.noShowText, "noShow"],
          [v.noBookingEnabled, v.noBookingSubject, v.noBookingText, "noBooking"],
        ] as const) {
          if (!on) continue;
          if (!subject) ctx.addIssue({ code: "custom", path: [`${label}Subject`], message: "Betreff fehlt" });
          if (!body) ctx.addIssue({ code: "custom", path: [`${label}Text`], message: "Text fehlt" });
          if (`${subject} ${body}`.includes("{link}") && !v.bookingLink) ctx.addIssue({ code: "custom", path: ["bookingLink"], message: "Der Text enthält {link}, aber der Buchungslink fehlt" });
        }
      }),
    secrets: [],
  },
  calendly: {
    values: z.object({ enabled: z.boolean().default(false) }),
    secrets: ["token"],
  },
  bexio: {
    values: z.object({ enabled: z.boolean().default(false), clientId: text(200).default("") }),
    secrets: ["clientSecret"],
  },
  zoom: {
    // Nur lesend: ob jemand zum Kennenlerngespräch erschienen ist (Teilnehmende vergangener Meetings).
    values: z.object({ enabled: z.boolean().default(false), accountId: text(100).default(""), clientId: text(200).default("") }),
    secrets: ["clientSecret"],
  },
  general: {
    values: z.object({
      staleDays: z.coerce.number().int().min(7).max(365).default(30),
      /** Offene Karten ohne jede Aktivität so viele Tage: automatisch nach „Nachfassen“ (0 = aus). */
      followUpDays: z.coerce
        .number()
        .int()
        .min(0)
        .max(365)
        .refine((v) => v === 0 || v >= 3)
        .default(14),
      /** Offene Karten und „Nachfassen“ ohne jede Aktivität so viele Tage: automatisch nach „Verloren“ (0 = aus). */
      autoCloseDays: z.coerce
        .number()
        .int()
        .min(0)
        .max(365)
        .refine((v) => v === 0 || v >= 14)
        .default(60),
      /** Wie oft nachfassen: so viele Runden „Nachgefasst“ → „Nachfassen“, danach „Verloren“ (1 bis 10). */
      maxFollowUps: z.coerce.number().int().min(1).max(10).default(3),
    }),
    secrets: [],
  },
} as const;

export type Section = keyof typeof SECTIONS;
export const SECTION_NAMES = Object.keys(SECTIONS) as Section[];
export type SectionValues<S extends Section> = z.infer<(typeof SECTIONS)[S]["values"]>;

const secretContext = (name: string) => `setting:${name}`;

/** Gespeicherte Werte eines Abschnitts, mit Vorgaben ergänzt. */
export async function readValues<S extends Section>(db: Db, section: S): Promise<SectionValues<S>> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.section, section));
  const parsed = SECTIONS[section].values.safeParse(row?.value ?? {});
  return (parsed.success ? parsed.data : SECTIONS[section].values.parse({})) as SectionValues<S>;
}

/** Werte und entschlüsselte Zugangsdaten, nur für den Server selbst (Abgleich, Verbindungstest). */
export async function readSection<S extends Section>(db: Db, fieldKey: CryptoKey, section: S) {
  const values = await readValues(db, section);
  const secrets: Record<string, string | undefined> = {};
  for (const name of SECTIONS[section].secrets) {
    const full = `${section}.${name}`;
    const [row] = await db.select().from(schema.settingSecrets).where(eq(schema.settingSecrets.name, full));
    const value = row ? await decryptField(fieldKey, row.valueEnc, secretContext(full)) : undefined;
    // Schlüssel und Tokens ohne Leerzeichen am Rand (beim Einfügen oft mitkopiert); Passwörter unverändert.
    secrets[name] = value !== undefined && name !== "password" ? value.trim() : value;
  }
  return { values, secrets };
}

/** Ansicht für die Sicherheitszentrale: Werte, aber von Zugangsdaten nur, ob und wann sie gesetzt wurden. */
export async function publicSettings(db: Db) {
  const users = new Map((await db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users)).map((u) => [u.id, u.name]));
  const rows = new Map((await db.select().from(schema.settings)).map((r) => [r.section, r]));
  const secrets = new Map((await db.select({ name: schema.settingSecrets.name, updatedAt: schema.settingSecrets.updatedAt, updatedBy: schema.settingSecrets.updatedBy }).from(schema.settingSecrets)).map((r) => [r.name, r]));
  const out: Record<string, unknown> = {};
  for (const section of SECTION_NAMES) {
    const row = rows.get(section);
    out[section] = {
      values: await readValues(db, section),
      secrets: Object.fromEntries(
        SECTIONS[section].secrets.map((name) => {
          const s = secrets.get(`${section}.${name}`);
          return [name, s ? { set: true, updatedAt: s.updatedAt.toISOString(), updatedBy: s.updatedBy ? users.get(s.updatedBy) ?? null : null } : { set: false }];
        }),
      ),
      updatedAt: row ? row.updatedAt.toISOString() : null,
      updatedBy: row?.updatedBy ? users.get(row.updatedBy) ?? null : null,
      lastTest: row?.lastTestAt ? { ok: row.lastTestOk, message: row.lastTestMessage, at: row.lastTestAt.toISOString() } : null,
    };
  }
  // Bexio: nur ob verbunden, nie die Tokens selbst
  const refresh = secrets.get("bexio.refreshToken");
  (out.bexio as Record<string, unknown>).connection = refresh
    ? { connected: true, since: refresh.updatedAt.toISOString(), by: refresh.updatedBy ? users.get(refresh.updatedBy) ?? null : null }
    : { connected: false };
  return out;
}

/** Tokens, die der Server selbst verwaltet (z. B. Bexio). Nie in der Ansicht, nie Richtung Browser. */
export const INTERNAL_SECRETS = ["bexio.accessToken", "bexio.refreshToken"] as const;
export type InternalSecret = (typeof INTERNAL_SECRETS)[number];

export async function readInternalSecret(db: Db, fieldKey: CryptoKey, name: InternalSecret): Promise<string | undefined> {
  const [row] = await db.select().from(schema.settingSecrets).where(eq(schema.settingSecrets.name, name));
  return row ? decryptField(fieldKey, row.valueEnc, secretContext(name)) : undefined;
}

export async function writeInternalSecret(db: Db, fieldKey: CryptoKey, name: InternalSecret, value: string, userId: string | null) {
  const valueEnc = await encryptField(fieldKey, value, secretContext(name));
  const now = new Date();
  const set: { valueEnc: Uint8Array; updatedAt: Date; updatedBy?: string | null } = { valueEnc, updatedAt: now };
  if (userId) set.updatedBy = userId;
  await db
    .insert(schema.settingSecrets)
    .values({ name, valueEnc, updatedAt: now, updatedBy: userId })
    .onConflictDoUpdate({ target: schema.settingSecrets.name, set });
}

export async function deleteInternalSecrets(db: Pick<Db, "delete">, names: readonly InternalSecret[]) {
  for (const name of names) await db.delete(schema.settingSecrets).where(eq(schema.settingSecrets.name, name));
}

export class SettingsError extends Error {}

/**
 * Speichert einen Abschnitt. Zugangsdaten: Text = neu setzen, null = löschen, fehlend = unverändert.
 * Gibt zurück, was sich geändert hat (ohne Werte), für das Sicherheitsprotokoll.
 */
export async function updateSection(
  db: Db,
  fieldKey: CryptoKey,
  userId: string,
  section: Section,
  rawValues: unknown,
  secrets: Record<string, string | null> = {},
) {
  const parsed = SECTIONS[section].values.safeParse(rawValues ?? {});
  if (!parsed.success) throw new SettingsError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const allowed = new Set<string>(SECTIONS[section].secrets);
  for (const name of Object.keys(secrets)) if (!allowed.has(name)) throw new SettingsError(`Unbekannte Zugangsangabe: ${name}`);

  const before = (await readValues(db, section)) as Record<string, unknown>;
  const after = parsed.data as Record<string, unknown>;
  const changedFields = Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  // Neue App-Zugangsdaten machen eine bestehende Bexio-Verbindung ungültig.
  const disconnect = section === "bexio" && (changedFields.includes("clientId") || "clientSecret" in secrets);
  // Neuer Server, Port oder Benutzer beim Postfach/Mailversand: das gespeicherte Passwort gilt nicht mehr.
  // Sonst könnte jemand den Server auf einen eigenen umstellen und sich das Passwort dort zuschicken lassen.
  const dropPassword = (section === "imap" || section === "smtp") && changedFields.some((f) => f === "host" || f === "port" || f === "user") && !("password" in secrets);
  const now = new Date();
  const secretsSet: string[] = [];
  const secretsCleared: string[] = [];

  await db.transaction(async (tx) => {
    await tx
      .insert(schema.settings)
      .values({ section, value: after, updatedAt: now, updatedBy: userId })
      .onConflictDoUpdate({ target: schema.settings.section, set: { value: after, updatedAt: now, updatedBy: userId } });
    for (const [name, value] of Object.entries(secrets)) {
      const full = `${section}.${name}`;
      if (value === null) {
        const deleted = await tx.delete(schema.settingSecrets).where(eq(schema.settingSecrets.name, full)).returning({ name: schema.settingSecrets.name });
        if (deleted.length) secretsCleared.push(name);
      } else {
        if (value.length === 0 || value.length > 4096) throw new SettingsError(`${name}: leer oder zu lang`);
        const valueEnc = await encryptField(fieldKey, value, secretContext(full));
        await tx
          .insert(schema.settingSecrets)
          .values({ name: full, valueEnc, updatedAt: now, updatedBy: userId })
          .onConflictDoUpdate({ target: schema.settingSecrets.name, set: { valueEnc, updatedAt: now, updatedBy: userId } });
        secretsSet.push(name);
      }
    }
    if (dropPassword) {
      const deleted = await tx.delete(schema.settingSecrets).where(eq(schema.settingSecrets.name, `${section}.password`)).returning({ name: schema.settingSecrets.name });
      if (deleted.length) secretsCleared.push("password");
    }
    if (disconnect) await deleteInternalSecrets(tx, INTERNAL_SECRETS);
  });
  return { changedFields, secretsSet, secretsCleared };
}

export async function saveTestResult(db: Db, section: Section, ok: boolean, message: string) {
  const now = new Date();
  await db
    .insert(schema.settings)
    .values({ section, value: SECTIONS[section].values.parse({}), lastTestOk: ok, lastTestMessage: message, lastTestAt: now })
    .onConflictDoUpdate({ target: schema.settings.section, set: { lastTestOk: ok, lastTestMessage: message, lastTestAt: now } });
}
