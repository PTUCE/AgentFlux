import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { utf8 } from "./encoding.ts";

/**
 * HPKE nach RFC 9180, Basis-Modus: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM.
 * P-256 statt X25519, weil damit alles über die eingebaute Web-Crypto-Schnittstelle läuft,
 * die jeder aktuelle Browser und Node.js mitbringen.
 */
export const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});

export const PROTOCOL_VERSION = 1 as const;

/** Feste Kontext-Bezeichner. Jeder Zweck hat seinen eigenen, damit nichts verwechselt werden kann. */
export const LABELS = {
  requestInfo: utf8("agentflux-crm/v1 request"),
  requestAad: utf8("agentflux-crm/v1 request aad"),
  signature: utf8("agentflux-crm/v1 signature"),
  responseExport: utf8("agentflux-crm/v1 response"),
  responseAad: utf8("agentflux-crm/v1 response aad"),
  sessionExport: utf8("agentflux-crm/v1 session"),
  eventAad: "agentflux-crm/v1 event ",
} as const;

/** Obergrenze für einen verschlüsselten Umschlag, damit niemand den Server mit Riesenanfragen lahmlegt. */
export const MAX_CIPHERTEXT_BYTES = 1024 * 1024;

/** Erlaubte Zeitabweichung zwischen Gerät und Server. */
export const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;
