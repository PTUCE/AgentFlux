/**
 * Feldverschlüsselung (Stufe 2, Architektur 9.10): Anliegen, Notizen und Telefonnummer
 * liegen in der Datenbank nur verschlüsselt. Format: Version (1 Byte) ‖ IV (12) ‖ Geheimtext.
 */
import { randomBytes, utf8, fromUtf8 } from "@crm/crypto";

const VERSION = 1;

export async function encryptField(key: CryptoKey, value: string, context: string): Promise<Uint8Array> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(context) }, key, utf8(value)),
  );
  const out = new Uint8Array(1 + iv.length + ct.length);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + iv.length);
  return out;
}

export async function decryptField(key: CryptoKey, data: Uint8Array, context: string): Promise<string> {
  if (data[0] !== VERSION || data.length < 1 + 12 + 16) throw new Error("Verschlüsseltes Feld ungültig");
  const iv = data.slice(1, 13);
  const ct = data.slice(13);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8(context) }, key, ct);
  return fromUtf8(new Uint8Array(pt));
}

export async function encryptOptional(key: CryptoKey, value: string | null | undefined, context: string) {
  return value ? encryptField(key, value, context) : null;
}

export async function decryptOptional(key: CryptoKey, data: Uint8Array | null | undefined, context: string) {
  return data ? decryptField(key, data, context) : null;
}
