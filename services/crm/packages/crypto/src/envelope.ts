/**
 * Verschlüsselte Umschläge zwischen Browser und Server.
 *
 * Anfrage:  Browser verschlüsselt mit HPKE an den öffentlichen Schlüssel des Servers
 *           und signiert (enc ‖ ct) mit dem Geräteschlüssel.
 * Antwort:  Server verschlüsselt mit einem Schlüssel, der aus dem HPKE-Kontext der
 *           Anfrage abgeleitet ist (wie bei Oblivious HTTP, RFC 9458). Nur das Gerät,
 *           das die Anfrage gestellt hat, kann die Antwort öffnen.
 * Sitzung:  Bei der Anmeldung wird aus dem Kontext ein Sitzungsschlüssel abgeleitet,
 *           mit dem der Server Live-Updates an genau diese Sitzung verschlüsselt.
 *
 * Cloudflare (oder wer sonst zwischen Browser und Server sitzt) sieht nur base64url-Zeichen.
 */
import { MAX_CIPHERTEXT_BYTES, MAX_CLOCK_SKEW_MS, LABELS, PROTOCOL_VERSION, suite } from "./suite.ts";
import { concat, fromBase64Url, fromUtf8, randomBytes, toBase64Url, utf8 } from "./encoding.ts";
import { isDevicePublicKeyJwk, type DevicePublicKeyJwk } from "./keys.ts";

export class EnvelopeError extends Error {
  override name = "EnvelopeError";
}

// ---------------------------------------------------------------- Typen

export interface RequestPayload {
  /** Kennung des Geräts (vom Server bei der ersten Anfrage vergeben oder vom Gerät erzeugt). */
  deviceId: string;
  /** Zeitpunkt in Millisekunden seit 1970, gegen Wiederholung. */
  ts: number;
  /** Zufällige Einmalnummer, gegen Wiederholung. */
  nonce: string;
  /** Aufgerufene Aktion, z. B. "board.list". */
  op: string;
  /** Daten der Aktion. */
  body?: unknown;
  /** Sitzungskennung nach der Anmeldung. */
  sessionId?: string;
  /** Öffentlicher Geräteschlüssel, nur bei Aktionen eines noch unbekannten Geräts. */
  devicePublicKey?: DevicePublicKeyJwk;
}

export interface RequestEnvelope {
  v: typeof PROTOCOL_VERSION;
  kid: string;
  enc: string;
  ct: string;
  sig: string;
}

export interface ResponseEnvelope {
  v: typeof PROTOCOL_VERSION;
  iv: string;
  ct: string;
}

export interface EventEnvelope {
  v: typeof PROTOCOL_VERSION;
  iv: string;
  ct: string;
}

// ---------------------------------------------------------------- Hilfsfunktionen

const SIG_ALG: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };

function signatureInput(kid: string, enc: Uint8Array, ct: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(LABELS.signature, utf8(kid), new Uint8Array([0]), enc, ct);
}

async function aesKey(raw: ArrayBuffer | Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.length !== 32) throw new EnvelopeError("Schlüssellänge falsch");
  return crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "AES-GCM" }, false, usages);
}

async function aesSeal(key: CryptoKey, aad: Uint8Array<ArrayBuffer>, data: unknown): Promise<{ iv: string; ct: string }> {
  const iv = randomBytes(12);
  const plaintext = utf8(JSON.stringify(data ?? null));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext);
  return { iv: toBase64Url(iv), ct: toBase64Url(ct) };
}

async function aesOpen(key: CryptoKey, aad: Uint8Array<ArrayBuffer>, env: { iv: string; ct: string }): Promise<unknown> {
  const iv = fromBase64Url(env.iv);
  const ct = fromBase64Url(env.ct);
  if (iv.length !== 12 || ct.length > MAX_CIPHERTEXT_BYTES) throw new EnvelopeError("Umschlag ungültig");
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ct);
  } catch {
    throw new EnvelopeError("Umschlag lässt sich nicht öffnen");
  }
  return JSON.parse(fromUtf8(new Uint8Array(plaintext)));
}

function isString(v: unknown, max = 4096): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

export function parseRequestEnvelope(value: unknown): RequestEnvelope {
  if (typeof value !== "object" || value === null) throw new EnvelopeError("Umschlag fehlt");
  const v = value as Record<string, unknown>;
  const maxB64 = Math.ceil((MAX_CIPHERTEXT_BYTES * 4) / 3) + 4;
  if (
    v.v !== PROTOCOL_VERSION ||
    !isString(v.kid, 64) ||
    !isString(v.enc, 256) ||
    !isString(v.ct, maxB64) ||
    !isString(v.sig, 256)
  ) {
    throw new EnvelopeError("Umschlag ungültig");
  }
  return { v: PROTOCOL_VERSION, kid: v.kid, enc: v.enc, ct: v.ct, sig: v.sig };
}

function parsePayload(value: unknown): RequestPayload {
  if (typeof value !== "object" || value === null) throw new EnvelopeError("Inhalt ungültig");
  const v = value as Record<string, unknown>;
  // Gerätekennung: zufällige UUID aus dem Browser; nur diese Zeichen, damit nichts Fremdes ins Protokoll gelangt.
  if (!isString(v.deviceId, 64) || !/^[A-Za-z0-9-]+$/.test(v.deviceId) || typeof v.ts !== "number" || !Number.isFinite(v.ts) || !isString(v.nonce, 64) || !isString(v.op, 64)) {
    throw new EnvelopeError("Inhalt ungültig");
  }
  if (v.sessionId !== undefined && !isString(v.sessionId, 128)) throw new EnvelopeError("Inhalt ungültig");
  if (v.devicePublicKey !== undefined && !isDevicePublicKeyJwk(v.devicePublicKey)) throw new EnvelopeError("Inhalt ungültig");
  const payload: RequestPayload = { deviceId: v.deviceId, ts: v.ts, nonce: v.nonce, op: v.op };
  if (v.body !== undefined) payload.body = v.body;
  if (v.sessionId !== undefined) payload.sessionId = v.sessionId as string;
  if (v.devicePublicKey !== undefined) payload.devicePublicKey = v.devicePublicKey as DevicePublicKeyJwk;
  return payload;
}

// ---------------------------------------------------------------- Browser-Seite

export interface SealRequestParams {
  serverPublicKey: CryptoKey;
  kid: string;
  devicePrivateKey: CryptoKey;
  payload: Omit<RequestPayload, "ts" | "nonce"> & { ts?: number; nonce?: string };
}

export interface SealedRequest {
  envelope: RequestEnvelope;
  /** Öffnet die Antwort des Servers auf genau diese Anfrage. */
  openResponse(envelope: ResponseEnvelope): Promise<unknown>;
  /** Sitzungsschlüssel für Live-Updates (nur bei der Anmeldung verwenden). */
  sessionKey(): Promise<CryptoKey>;
}

export async function sealRequest(params: SealRequestParams): Promise<SealedRequest> {
  const payload: RequestPayload = {
    ...params.payload,
    ts: params.payload.ts ?? Date.now(),
    nonce: params.payload.nonce ?? toBase64Url(randomBytes(16)),
  };
  const sender = await suite.createSenderContext({
    recipientPublicKey: params.serverPublicKey,
    info: LABELS.requestInfo,
  });
  const ct = new Uint8Array(await sender.seal(utf8(JSON.stringify(payload)), LABELS.requestAad));
  const enc = new Uint8Array(sender.enc);
  const sig = await crypto.subtle.sign(SIG_ALG, params.devicePrivateKey, signatureInput(params.kid, enc, ct));
  const responseKey = await aesKey(await sender.export(LABELS.responseExport, 32), ["decrypt"]);
  const sessionRaw = await sender.export(LABELS.sessionExport, 32);
  return {
    envelope: {
      v: PROTOCOL_VERSION,
      kid: params.kid,
      enc: toBase64Url(enc),
      ct: toBase64Url(ct),
      sig: toBase64Url(sig),
    },
    openResponse: (env) => aesOpen(responseKey, LABELS.responseAad, parseResponseEnvelope(env)),
    sessionKey: () => aesKey(sessionRaw, ["decrypt"]),
  };
}

export function parseResponseEnvelope(value: unknown): ResponseEnvelope {
  if (typeof value !== "object" || value === null) throw new EnvelopeError("Antwort ungültig");
  const v = value as Record<string, unknown>;
  if (v.v !== PROTOCOL_VERSION || !isString(v.iv, 32) || !isString(v.ct, Math.ceil((MAX_CIPHERTEXT_BYTES * 4) / 3) + 4)) {
    throw new EnvelopeError("Antwort ungültig");
  }
  return { v: PROTOCOL_VERSION, iv: v.iv, ct: v.ct };
}

// ---------------------------------------------------------------- Server-Seite

export interface OpenedRequest {
  kid: string;
  payload: RequestPayload;
  /** Prüft die Signatur mit dem öffentlichen Schlüssel des Geräts. */
  verifySignature(devicePublicKey: CryptoKey): Promise<boolean>;
  /** Verschlüsselt die Antwort so, dass nur das anfragende Gerät sie öffnen kann. */
  sealResponse(body: unknown): Promise<ResponseEnvelope>;
  /** Rohbytes des Sitzungsschlüssels (nur bei der Anmeldung verwenden). */
  sessionKeyBytes(): Promise<Uint8Array>;
}

export async function openRequest(params: {
  envelope: unknown;
  serverPrivateKeys: ReadonlyMap<string, CryptoKey>;
}): Promise<OpenedRequest> {
  const env = parseRequestEnvelope(params.envelope);
  const privateKey = params.serverPrivateKeys.get(env.kid);
  if (!privateKey) throw new EnvelopeError("Unbekannter Serverschlüssel");
  const enc = fromBase64Url(env.enc);
  const ct = fromBase64Url(env.ct);
  const sig = fromBase64Url(env.sig);
  if (ct.length > MAX_CIPHERTEXT_BYTES) throw new EnvelopeError("Umschlag zu gross");

  let recipient;
  let plaintext: ArrayBuffer;
  try {
    recipient = await suite.createRecipientContext({ recipientKey: privateKey, enc, info: LABELS.requestInfo });
    plaintext = await recipient.open(ct, LABELS.requestAad);
  } catch {
    throw new EnvelopeError("Umschlag lässt sich nicht öffnen");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(new Uint8Array(plaintext)));
  } catch {
    throw new EnvelopeError("Inhalt ungültig");
  }
  const payload = parsePayload(parsed);
  const responseKey = await aesKey(await recipient.export(LABELS.responseExport, 32), ["encrypt"]);
  const sessionRaw = new Uint8Array(await recipient.export(LABELS.sessionExport, 32));

  return {
    kid: env.kid,
    payload,
    verifySignature: async (devicePublicKey) => {
      try {
        return await crypto.subtle.verify(SIG_ALG, devicePublicKey, sig, signatureInput(env.kid, enc, ct));
      } catch {
        return false;
      }
    },
    sealResponse: async (body) => ({ v: PROTOCOL_VERSION, ...(await aesSeal(responseKey, LABELS.responseAad, body)) }),
    sessionKeyBytes: async () => sessionRaw.slice(),
  };
}

/** Prüft, ob der Zeitstempel einer Anfrage aktuell genug ist. */
export function isFresh(ts: number, now = Date.now(), maxSkewMs = MAX_CLOCK_SKEW_MS): boolean {
  return Math.abs(now - ts) <= maxSkewMs;
}

// ---------------------------------------------------------------- Live-Updates

export async function importSessionKey(raw: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return aesKey(raw, [usage]);
}

export async function sealEvent(sessionKey: CryptoKey, sessionId: string, data: unknown): Promise<EventEnvelope> {
  return { v: PROTOCOL_VERSION, ...(await aesSeal(sessionKey, utf8(LABELS.eventAad + sessionId), data)) };
}

export async function openEvent(sessionKey: CryptoKey, sessionId: string, envelope: unknown): Promise<unknown> {
  return aesOpen(sessionKey, utf8(LABELS.eventAad + sessionId), parseResponseEnvelope(envelope));
}
