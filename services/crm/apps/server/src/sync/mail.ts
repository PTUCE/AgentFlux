import { isOutgoing } from "@crm/parsers";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { authHeaders, autoReplyHeaders, headerFields, htmlToText, normEmail, sentFolderAuth, verifySender, type MailInput, type SenderAuth } from "@crm/parsers";
import type { Services } from "../ops/types.ts";
import { readSection, readValues } from "../settings/store.ts";
import { resolvePublic } from "../settings/connections.ts";
import { ingestMail } from "./ingest.ts";
import { SYNC_SINCE } from "./rules.ts";
import { getState, setState, type LeaseRenewer } from "./state.ts";

type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { lease?: LeaseRenewer | undefined };

/**
 * Kopfzeilen, die geladen werden (nur diese Felder, ohne den Rest der Mail): Massenmail-Kennzeichen, Kennzeichen
 * automatischer Antworten (Abwesenheit) und die Kopfzeilen der Absenderprüfung.
 */
export const HEADER_FIELDS = ["list-unsubscribe", "auto-submitted", "x-autoreply", "x-autorespond", "precedence", "received", "x-spam-status", "x-ham-report", "x-get-message-sender-via", "x-authenticated-sender"];

interface Node {
  part?: string;
  type?: string;
  parameters?: Record<string, string>;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  childNodes?: Node[];
}

const MAX_PER_RUN = 200;
const MAX_TEXT = 200_000;

export interface FolderCursor {
  uidValidity?: string;
  lastUid?: number;
  account?: string;
}

export function continueFrom(state: FolderCursor, uidValidity: string, account: string): number | null {
  const sameAccount = !state.account || state.account === account;
  return sameAccount && state.uidValidity === uidValidity && state.lastUid ? state.lastUid : null;
}

/** Beginn beim ersten Abruf: „Neue Mails ab“ (Zürcher Mitternacht), nie vor dem Stichtag. */
export function firstRunSince(startDate: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return SYNC_SINCE;
  const d = new Date(`${startDate}T00:00:00+01:00`);
  return Number.isNaN(d.getTime()) || d < SYNC_SINCE ? SYNC_SINCE : d;
}

/** Richtung und Absenderprüfung einer Mail; im Ordner „Gesendet“ sind eigene Absender bestätigt. */
export function mailOrigin(input: { inSent: boolean; froms: string[]; headers: Parameters<typeof verifySender>[0]["headers"] }): { direction: "ein" | "aus"; auth: SenderAuth } {
  const from = input.froms[0] ?? "";
  if (input.inSent) return { direction: "aus", auth: input.froms.length === 1 ? sentFolderAuth(from) : verifySender({ from: input.froms, headers: input.headers }) };
  const direction = isOutgoing(normEmail(from) ?? "") ? "aus" : "ein";
  return { direction, auth: verifySender({ from: input.froms.length ? input.froms : [from], headers: input.headers }) };
}

function walk(node: Node | undefined, out: { text?: string; html?: string; files: string[] }) {
  if (!node) return;
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const isAttachment = node.disposition === "attachment" || Boolean(filename && node.type !== "text/plain" && node.type !== "text/html");
  if (filename && (isAttachment || node.disposition === "inline") && !node.type?.startsWith("multipart/")) out.files.push(filename);
  if (!isAttachment && node.part) {
    if (node.type === "text/plain" && !out.text) out.text = node.part;
    if (node.type === "text/html" && !out.html) out.html = node.part;
  }
  if (!node.part && !node.childNodes && (node.type === "text/plain" || node.type === "text/html")) {
    // Einteilige Mail: der Text ist Teil „1“
    if (node.type === "text/plain") out.text = "1";
    else out.html = "1";
  }
  for (const c of node.childNodes ?? []) walk(c, out);
}

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_TEXT) break;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface Meta {
  uid: number;
  envelope: any;
  bodyStructure: Node;
  internalDate?: Date;
  headers?: Buffer;
}

type Client = InstanceType<(typeof import("imapflow"))["ImapFlow"]>;

/** Message-ID (sonst Ersatz aus Ordner und UID), Datum und ob die Mail vor dem Stichtag einging. */
function metaKey(m: Meta, folder: string, uidValidity: string): { messageId: string; date: Date; beforeCutoff: boolean } {
  const env = m.envelope ?? {};
  const messageId: string = env.messageId || `uid:${folder}:${uidValidity}:${m.uid}`;
  // Datum: Kopfzeile „Date“ (vom Absender), sonst Eingangszeit des Servers. Der Stichtag richtet sich nach der
  // Eingangszeit, die ein Absender nicht fälschen kann.
  const internal = m.internalDate instanceof Date && !Number.isNaN(m.internalDate.getTime()) ? m.internalDate : null;
  const header = env.date ? new Date(env.date) : null;
  const date = header && !Number.isNaN(header.getTime()) ? header : (internal ?? new Date());
  return { messageId, date, beforeCutoff: (internal ?? date) < SYNC_SINCE };
}

async function buildMail(client: Client, m: Meta, key: { messageId: string; date: Date }, inSent: boolean): Promise<{ mail: MailInput; failed: Error | null; direction: "ein" | "aus" }> {
  const env = m.envelope ?? {};
  const parts: { text?: string; html?: string; files: string[] } = { files: [] };
  walk(m.bodyStructure, parts);
  let raw = "";
  const part = parts.text ?? parts.html;
  if (part) {
    // Verbindungsfehler hier brechen den Lauf ab; die Mail kommt beim nächsten Lauf wieder.
    const dl = await client.download(String(m.uid), part, { uid: true });
    raw = dl?.content ? await streamToString(dl.content) : "";
  }
  const addr = (list: any[] | undefined) => (list ?? []).map((a) => a?.address).filter(Boolean) as string[];
  const froms = addr(env.from);
  const sender = froms[0] ?? "";
  const subject = String(env.subject ?? "").slice(0, 500);
  const fields = headerFields(m.headers ? m.headers.toString("utf8") : "");
  // Absenderprüfung über die Kopfzeilen, die cyon beim Empfang schreibt (alle Absender der Kopfzeile From);
  // im Ordner „Gesendet“ gelten eigene Absender als bestätigt
  const origin = mailOrigin({ inSent, froms, headers: authHeaders(fields) });
  const recipientNames: Record<string, string> = {};
  for (const a of [...(env.to ?? []), ...(env.cc ?? [])]) {
    const email = normEmail(a?.address);
    if (email && a?.name) recipientNames[email] = String(a.name).slice(0, 200);
  }
  let text = raw.slice(0, 50_000);
  let failed: Error | null = null;
  try {
    // Für die Erkennung reichen die ersten 50 000 Zeichen.
    text = (parts.text ? raw : htmlToText(raw)).slice(0, 50_000);
  } catch (err) {
    // Text nicht lesbar: Die Mail kommt in den Eingangskorb (ingestMail).
    failed = err instanceof Error ? err : new Error("Text nicht lesbar");
  }
  const mail: MailInput = {
    messageId: key.messageId,
    date: key.date,
    from: sender,
    fromName: env.from?.[0]?.name ?? undefined,
    to: addr(env.to),
    cc: addr(env.cc),
    subject,
    text,
    attachments: parts.files,
    inReplyTo: env.inReplyTo ?? undefined,
    bulk: fields.has("list-unsubscribe"),
    autoReply: autoReplyHeaders(fields),
    auth: origin.auth,
    recipientNames,
  };
  return { mail, failed, direction: origin.direction };
}

export function foldersToRead(list: { path: string; specialUse?: string; flags?: Set<string> }[], inbox: string, sent: string): string[] {
  const skip = list.filter((f) => f.specialUse === "\\Drafts" || f.specialUse === "\\Junk" || f.specialUse === "\\Trash").map((f) => f.path);
  const skipped = (path: string) => skip.some((p) => path === p || path.startsWith(`${p}.`) || path.startsWith(`${p}/`));
  const others = list
    .filter((f) => !f.flags?.has("\\Noselect") && !skipped(f.path) && f.path !== inbox && f.path !== sent)
    .map((f) => f.path)
    .sort((a, b) => a.localeCompare(b));
  return [inbox, sent, ...others].filter((f, i, all): f is string => Boolean(f) && all.indexOf(f) === i);
}

async function folderList(client: Client, values: { inboxFolder: string; sentFolder: string }): Promise<string[]> {
  const list = ((await client.list()) as { path: string; specialUse?: string; flags?: Set<string> }[]).filter((f) => typeof f.path === "string");
  return foldersToRead(list, values.inboxFolder, values.sentFolder);
}

async function connect(values: { host: string; port: number; user: string }, password: string): Promise<Client> {
  const address = await resolvePublic(values.host);
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: address,
    servername: values.host,
    port: values.port,
    secure: values.port === 993,
    doSTARTTLS: values.port === 993 ? undefined : true,
    auth: { user: values.user, pass: password },
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  } as ConstructorParameters<typeof ImapFlow>[0]);
  await client.connect();
  return client;
}

/**
 * Alle Mails ab dem Stichtag aus Posteingang und Gesendet lesen, ohne sie zu verarbeiten (Vergleichslauf
 * sync:verify). Nur lesend, wie der Abgleich.
 */
export async function readMailboxAll(s: Pick<S, "db" | "fieldKey" | "lease">, opts: { log?: (line: string) => void } = {}): Promise<{ mail: MailInput; failed: Error | null; folder: string; direction: "ein" | "aus" }[]> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "imap");
  if (!values.host || !values.user || !secrets.password) throw new Error("Postfach nicht eingerichtet");
  const client = await connect(values, secrets.password);
  const out: { mail: MailInput; failed: Error | null; folder: string; direction: "ein" | "aus" }[] = [];
  try {
    for (const folder of await folderList(client, values)) {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        const box = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
        const uidValidity = String(box?.uidValidity ?? "");
        const since = box?.exists ? await client.search({ since: SYNC_SINCE }, { uid: true }) : [];
        if (!since || !since.length) continue;
        const metas: Meta[] = [];
        for await (const m of client.fetch(`${Math.min(...since)}:*`, { uid: true, envelope: true, bodyStructure: true, internalDate: true, headers: HEADER_FIELDS }, { uid: true })) {
          metas.push({ uid: m.uid, envelope: m.envelope, bodyStructure: m.bodyStructure as Node, internalDate: m.internalDate as Date | undefined, headers: m.headers as Buffer | undefined });
        }
        const inSent = Boolean(values.sentFolder) && folder === values.sentFolder;
        let n = 0;
        for (const m of metas.sort((a, b) => a.uid - b.uid)) {
          const key = metaKey(m, folder, uidValidity);
          if (key.beforeCutoff) continue;
          await s.lease?.renew();
          const built = await buildMail(client, m, key, inSent);
          out.push({ ...built, folder });
          if (++n % 500 === 0) opts.log?.(`  ${folder}: ${n} Mails gelesen`);
        }
        opts.log?.(`${folder}: ${n} Mails seit dem Stichtag`);
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
  return out;
}

/**
 * opts.calendlyApiActive: Calendly-Mails übergehen, weil die Schnittstelle massgeblich ist (Vorgabe: Schalter in den
 * Einstellungen; der Probelauf über alle Quellen setzt ihn, wenn er Calendly mitliest).
 * Ergebnis more: In einem Ordner liegen noch weitere Mails (höchstens 200 je Ordner und Lauf).
 */
export async function syncMailbox(s: S, opts: { force?: boolean; calendlyApiActive?: boolean } = {}): Promise<{ processed: number; skipped?: string; more?: boolean }> {
  const { values, secrets } = await readSection(s.db, s.fieldKey, "imap");
  if (!values.enabled && !opts.force) return { processed: 0, skipped: "ausgeschaltet" };
  if (!values.host || !values.user || !secrets.password) return { processed: 0, skipped: "unvollständig" };
  const calendly = await readValues(s.db, "calendly");

  const calendlyApiActive = opts.calendlyApiActive ?? calendly.enabled;
  const account = `${values.user.toLowerCase()}@${values.host.toLowerCase()}`;
  let processed = 0;
  let more = false;
  const client = await connect(values, secrets.password);
  try {
    for (const folder of await folderList(client, values)) {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        const box = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
        const uidValidity = String(box?.uidValidity ?? "");
        const key = `imap:${folder}`;
        const state = (await getState(s, key)) as FolderCursor;
        const from = continueFrom(state, uidValidity, account);
        let range: string;
        if (from === null) {
          // Erster Lauf, Ordner neu angelegt oder anderes Konto: alle Mails ab „Neue Mails ab“ bzw. dem Stichtag, in
          // Portionen (SEARCH liest nur). Schon bekannte Mails (Message-ID) werden unten übersprungen.
          const since = box?.exists ? await client.search({ since: firstRunSince(values.startDate) }, { uid: true }) : [];
          if (!since || !since.length) {
            await setState(s, key, { uidValidity, lastUid: 0, account });
            continue;
          }
          range = `${Math.min(...since)}:*`;
        } else {
          range = `${from + 1}:*`;
          if (!state.account) await setState(s, key, { uidValidity, lastUid: from, account });
        }

        const metas: Meta[] = [];
        for await (const m of client.fetch(range, { uid: true, envelope: true, bodyStructure: true, internalDate: true, headers: HEADER_FIELDS }, { uid: true })) {
          if (from !== null && m.uid <= from) continue;
          metas.push({ uid: m.uid, envelope: m.envelope, bodyStructure: m.bodyStructure as Node, internalDate: m.internalDate as Date | undefined, headers: m.headers as Buffer | undefined });
          if (metas.length >= MAX_PER_RUN) {
            more = true;
            break;
          }
        }

        let lastUid = from ?? 0;
        const inSent = Boolean(values.sentFolder) && folder === values.sentFolder;
        for (const m of metas.sort((a, b) => a.uid - b.uid)) {
          const mk = metaKey(m, folder, uidValidity);
          const [known] = await s.db.select({ id: schema.emails.id }).from(schema.emails).where(eq(schema.emails.messageId, mk.messageId));
          if (!known && !mk.beforeCutoff) {
            await s.lease?.renew();
            const built = await buildMail(client, m, mk, inSent);
            await ingestMail(s, built.mail, built.failed, { folder, uid: m.uid, direction: built.direction, calendlyApiActive });
            processed++;
          }
          lastUid = Math.max(lastUid, m.uid);
          await setState(s, key, { uidValidity, lastUid, account });
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
  return { processed, more };
}
