import { EMAIL_RE_G } from "./text.ts";
import type { AuthHeaders, SenderAuth, SenderGroup } from "./types.ts";

import { OWN_AUTH_DOMAINS } from "./domains.ts";
export { OWN_AUTH_DOMAINS };

const DMARC_PASS = "DMARC_POLICY_ALLOW";
const DMARC_FAIL = ["DMARC_POLICY_REJECT", "DMARC_POLICY_QUARANTINE", "DMARC_POLICY_SOFTFAIL"];
const AUTH_PROTOCOLS = new Set(["esmtpa", "esmtpsa"]);
const SMTP_PROTOCOL = /^(?:utf8)?e?smtps?a?$/;
const DELIVERY_PROTOCOL = /^lmtps?a?$/;
const MAX_HOPS = 50;

const domainOf = (addr: string) => addr.slice(addr.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "");
const under = (domain: string, base: string) => domain === base || domain.endsWith(`.${base}`);

/**
 * Geschützte Domain des Absenders. Geprüft wird jede adressähnliche Stelle im Feld, damit ein ungewöhnlich
 * geschriebener Absender („x@y.ch info@calendly.com“) nicht an der Prüfung vorbeikommt.
 */
export function senderGroup(from: string | null | undefined): SenderGroup | null {
  let group: SenderGroup | null = null;
  for (const m of (from ?? "").matchAll(EMAIL_RE_G)) {
    const d = domainOf(m[0]);
    if (OWN_AUTH_DOMAINS.some((b) => under(d, b))) return "eigen";
    if (under(d, "calendly.com")) group = "calendly";
    else if (under(d, "zoom.us") && !group) group = "zoom";
  }
  return group;
}

/** Kopfzeilen aus einem rohen Kopfbereich (z. B. Antwort auf BODY.PEEK[HEADER.FIELDS (…)]), Namen klein geschrieben. */
export function headerFields(raw: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let name: string | null = null;
  let value = "";
  const flush = () => {
    if (name !== null) out.set(name, [...(out.get(name) ?? []), value.replace(/\s+/g, " ").trim()]);
    name = null;
    value = "";
  };
  for (const line of raw.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      // Fortsetzungszeile
      if (name !== null) value += ` ${line.trim()}`;
      continue;
    }
    flush();
    if (line === "") break; // Ende des Kopfbereichs
    const i = line.indexOf(":");
    const n = i > 0 ? line.slice(0, i).trim() : "";
    if (!/^[!-9;-~]+$/.test(n)) continue;
    name = n.toLowerCase();
    value = line.slice(i + 1);
  }
  flush();
  return out;
}

/** Die Kopfzeilen der Absenderprüfung aus headerFields(). */
export function authHeaders(fields: Map<string, string[]>): AuthHeaders {
  return {
    received: fields.get("received") ?? [],
    xSpamStatus: fields.get("x-spam-status") ?? [],
    xHamReport: fields.get("x-ham-report") ?? [],
    xGetMessageSenderVia: fields.get("x-get-message-sender-via") ?? [],
    xAuthenticatedSender: fields.get("x-authenticated-sender") ?? [],
  };
}

export interface ReceivedHop {
  /** Erster Wert nach „from“ (bei Exim der geprüfte Rechnername oder [IP]), klein geschrieben. */
  from: string | null;
  /** Kommentare in Klammern nach „from“, z. B. „(name [1.2.3.4])“ bei Postfix. */
  fromComments: string[];
  by: string | null;
  /** Wert nach „with“, klein geschrieben (esmtps, esmtpsa, lmtp …). */
  protocol: string | null;
}

/** Zerlegt eine Received-Zeile; Kommentare in Klammern (auch verschachtelt) zählen nie als Schlüsselwort. */
export function parseReceived(value: string): ReceivedHop {
  const tokens: { text: string; comment: boolean }[] = [];
  const n = Math.min(value.length, 4000);
  let i = 0;
  while (i < n) {
    const c = value[i]!;
    if (c === "(") {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const ch = value[j];
        if (ch === "\\") j++;
        else if (ch === "(") depth++;
        else if (ch === ")" && --depth === 0) break;
      }
      tokens.push({ text: value.slice(i + 1, Math.min(j, n)), comment: true });
      i = j + 1;
    } else if (c === ";") {
      break; // danach folgt nur noch das Datum
    } else if (/\s/.test(c)) {
      i++;
    } else {
      let j = i;
      while (j < n && !/[\s();]/.test(value[j]!)) j++;
      tokens.push({ text: value.slice(i, j), comment: false });
      i = j;
    }
  }
  const hop: ReceivedHop = { from: null, fromComments: [], by: null, protocol: null };
  const keys = new Set(["from", "by", "via", "with", "id", "for"]);
  const seen = new Set<string>();
  let pending: string | null = null;
  let last: string | null = null;
  for (const t of tokens) {
    if (t.comment) {
      if ((pending ?? last) === "from") hop.fromComments.push(t.text);
      continue;
    }
    const word = t.text.toLowerCase();
    if (pending === null && keys.has(word)) {
      pending = word;
      continue;
    }
    if (pending !== null) {
      if (!seen.has(pending)) {
        seen.add(pending);
        if (pending === "from") hop.from = word;
        else if (pending === "by") hop.by = word.replace(/\.$/, "");
        else if (pending === "with") hop.protocol = word;
      }
      last = pending;
      pending = null;
      continue;
    }
    last = null;
  }
  return hop;
}

export function isCyonHost(host: string | null | undefined): boolean {
  return Boolean(host && /^(?:[a-z0-9-]+\.)*cyon\.(?:net|ch)\.?$/i.test(host));
}

const LOOPBACK = /^\[(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|ipv6:::1)\](?::\d+)?$/i;
const internalHost = (h: string) => {
  const x = h.toLowerCase().replace(/\.$/, "");
  return x === "localhost" || isCyonHost(x) || LOOPBACK.test(x);
};

/** Hat cyon diesen Schritt von einem eigenen Rechner (oder lokal) angenommen? */
function fromInsideCyon(hop: ReceivedHop): boolean {
  if (!hop.from || !internalHost(hop.from)) return false;
  for (const c of hop.fromComments) {
    // Postfix schreibt den geprüften Namen in die Klammer: „(name [1.2.3.4])“, „(unknown [1.2.3.4])“
    const m = c.trim().match(/^([A-Za-z0-9.-]+)\s+\[[^\]]*\]/);
    if (m && !internalHost(m[1]!)) return false;
  }
  return true;
}

/**
 * Unterster Schritt der zusammenhängenden cyon-Schritte von oben. Die Kette läuft über Zustellschritte (LMTP)
 * und über SMTP-Schritte zwischen cyon-Rechnern; sie endet beim ersten Schritt, den cyon von aussen angenommen
 * hat, und bei jedem anderen Protokoll.
 */
export function lowestCyonHop(received: string[]): ReceivedHop | null {
  let lowest: ReceivedHop | null = null;
  for (const raw of received.slice(0, MAX_HOPS)) {
    const hop = parseReceived(raw);
    if (!isCyonHost(hop.by)) break;
    lowest = hop;
    const p = hop.protocol ?? "";
    if (DELIVERY_PROTOCOL.test(p)) continue;
    if (SMTP_PROTOCOL.test(p) && fromInsideCyon(hop)) continue;
    break;
  }
  return lowest;
}

const SYMBOL_ITEM = /^\s*[A-Z][A-Z0-9_]{2,}(?:\s*[=:]\s*-?\d+(?:\.\d+)?|\(-?\d+(?:\.\d+)?\))?\s*$/;

/**
 * Symbole aus einem Spamfilter-Ergebnis. Teile, die Inhalte der Mail zitieren können, werden vorher entfernt:
 * „Content preview“ (bis zum letzten „Content analysis details“), Zusatzangaben in [eckigen Klammern] direkt
 * nach einem Symbol (dort stehen z. B. Adressen, Domains oder Teile von Empfängeradressen), andere eckige
 * Klammern, ausser sie enthalten nur eine Symbolliste („tests=[A=0.1, B=0]“), Anführungszeichen und
 * <spitze Klammern>. Ein Symbol steht zwischen Trennzeichen.
 */
export function rspamdSymbols(value: string): Set<string> {
  let v = value.slice(0, 20_000);
  const p = v.search(/content\s+preview\s*:/i);
  if (p >= 0) {
    const rest = v.slice(p);
    let d = -1;
    for (const m of rest.matchAll(/content\s+analysis\s+details\s*:/gi)) d = m.index;
    v = v.slice(0, p) + (d >= 0 ? rest.slice(d) : "");
  }
  v = v
    .replace(/(?<=[A-Za-z0-9_)])\[[^[\]]*\]/g, " ")
    .replace(/\[([^[\]]*)\]/g, (_, inner: string) => (inner.split(",").every((item) => SYMBOL_ITEM.test(item)) ? ` ${inner} ` : " "))
    .replace(/"[^"]*"/g, " ")
    .replace(/<[^<>]*>/g, " ");
  const out = new Set<string>();
  for (const m of v.matchAll(/(?<=^|[\s,=;(])([A-Z][A-Z0-9_]{2,})(?=$|[\s,;()[:=])/g)) out.add(m[1]!);
  return out;
}

/** Angemeldetes Konto aus X-Get-Message-Sender-Via („host: authenticated_id: konto@domain“). */
export function accountFromSenderVia(value: string): string | null {
  const m = value.match(/(?:^|[\s:;])authenticated_id:\s*([^\s;,]+)/i);
  return m ? m[1]!.toLowerCase() : null;
}

/** Angemeldetes Konto aus X-Authenticated-Sender („host: konto@domain“). */
export function accountFromAuthenticatedSender(value: string): string | null {
  const m = value.trim().match(/(?:^|[\s:])([^\s:<>@]+@[^\s:<>@]+)$/);
  return m ? m[1]!.toLowerCase() : null;
}

const ownAccount = (account: string) => /^[^@\s]+@[^@\s]+$/.test(account) && OWN_AUTH_DOMAINS.includes(domainOf(account));

/** (b): Versand mit Anmeldung bei cyon durch ein eigenes Konto. */
export function cyonAuthenticated(h: AuthHeaders): boolean {
  const hop = lowestCyonHop(h.received ?? []);
  if (!hop?.protocol || !AUTH_PROTOCOLS.has(hop.protocol)) return false;
  const via = h.xGetMessageSenderVia ?? [];
  const sender = h.xAuthenticatedSender ?? [];
  if (via.length > 1 || sender.length > 1) return false;
  const accounts = [via[0] !== undefined ? accountFromSenderVia(via[0]) : null, sender[0] !== undefined ? accountFromAuthenticatedSender(sender[0]) : null].filter(
    (a): a is string => a !== null,
  );
  return accounts.length > 0 && accounts.every(ownAccount);
}

/**
 * Prüft den Absender einer Mail. from: alle Adressen aus der Kopfzeile From (mehrere Absender aus einer
 * geschützten Domain gelten nie als bestätigt).
 */
export function verifySender(input: { from: string | string[]; headers?: AuthHeaders | null | undefined }): SenderAuth {
  const froms = (Array.isArray(input.from) ? input.from : [input.from]).filter((f) => f.trim() !== "");
  const groups = froms.map(senderGroup);
  const group: SenderGroup | null = groups.includes("eigen") ? "eigen" : groups.includes("calendly") ? "calendly" : groups.includes("zoom") ? "zoom" : null;
  if (!group) return { group: null, trusted: false, via: null };
  const no = (reason: string): SenderAuth => ({ group, trusted: false, via: null, reason });
  if (froms.length > 1) return no("mehrere_absender");
  const h = input.headers ?? {};
  const spam = h.xSpamStatus ?? [];
  const ham = h.xHamReport ?? [];
  if (spam.length > 1 || ham.length > 1) return no("spamfilter_mehrfach");
  const symbols = new Set([...(spam[0] !== undefined ? rspamdSymbols(spam[0]) : []), ...(ham[0] !== undefined ? rspamdSymbols(ham[0]) : [])]);
  if (DMARC_FAIL.some((s) => symbols.has(s))) return no("dmarc_fehlgeschlagen");
  if (symbols.has(DMARC_PASS)) return { group, trusted: true, via: "dmarc" };
  if (group === "eigen" && cyonAuthenticated(h)) return { group, trusted: true, via: "cyon" };
  return no("nicht_bestaetigt");
}

/** Ordner „Gesendet“ aus Thunderbird: eigene Mails gelten als bestätigt, andere Absender nicht. */
export function sentFolderAuth(from: string): SenderAuth {
  const group = senderGroup(from);
  return group === "eigen" ? { group, trusted: true, via: "gesendet" } : { group, trusted: false, via: null, reason: "gesendet_fremder_absender" };
}

/** Darf diese Mail Karten bewegen? Prüft die geschützte Domain selbst neu, statt sie aus auth zu übernehmen. */
export function senderTrusted(mail: { from: string; auth?: SenderAuth | undefined }): { group: SenderGroup | null; trusted: boolean } {
  const group = senderGroup(mail.from);
  if (!group) return { group, trusted: true };
  const a = mail.auth;
  const trusted = a?.trusted === true && a.group === group && (a.via === "dmarc" || ((a.via === "cyon" || a.via === "gesendet") && group === "eigen"));
  return { group, trusted };
}
