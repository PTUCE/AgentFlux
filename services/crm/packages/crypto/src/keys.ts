/**
 * Schlüssel für die Zusatzverschlüsselung.
 *
 * - Server: HPKE-Schlüsselpaar (DHKEM P-256, HKDF-SHA256, AES-256-GCM).
 *   Der private Teil liegt nur im verschlüsselten Container des Servers.
 * - Geräte: ECDSA-P-256-Schlüsselpaar aus Web Crypto. Der private Teil ist
 *   nicht exportierbar; nicht einmal die App selbst kann ihn auslesen.
 */
import { suite } from "./suite.ts";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding.ts";

export interface ServerKeyMaterial {
  /** Kurze Kennung des Schlüssels, damit Schlüssel gewechselt werden können. */
  kid: string;
  /** Öffentlicher Schlüssel, base64url (wird in die App eingebaut). */
  publicKey: string;
  /** Privater Schlüssel, base64url (nur im verschlüsselten Container speichern). */
  privateKey: string;
}

export async function keyIdFor(publicKeyRaw: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = publicKeyRaw instanceof Uint8Array ? publicKeyRaw : new Uint8Array(publicKeyRaw);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return toHex(digest.slice(0, 8));
}

/** Erzeugt ein neues Schlüsselpaar für den Server (einmalig bei der Einrichtung bzw. beim jährlichen Wechsel). */
export async function generateServerKeyMaterial(): Promise<ServerKeyMaterial> {
  const pair = await suite.kem.generateKeyPair();
  const pub = await suite.kem.serializePublicKey(pair.publicKey);
  const priv = await suite.kem.serializePrivateKey(pair.privateKey);
  return {
    kid: await keyIdFor(pub),
    publicKey: toBase64Url(pub),
    privateKey: toBase64Url(priv),
  };
}

export async function importServerPublicKey(publicKey: string): Promise<CryptoKey> {
  return suite.kem.deserializePublicKey(fromBase64Url(publicKey));
}

export async function importServerPrivateKey(privateKey: string): Promise<CryptoKey> {
  return suite.kem.deserializePrivateKey(fromBase64Url(privateKey));
}

/** Öffentlicher Geräteschlüssel als JWK (nur die nötigen Felder). */
export interface DevicePublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

const DEVICE_KEY_ALG: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };

/** Erzeugt das Geräteschlüsselpaar. Der private Schlüssel ist nicht exportierbar. */
export async function generateDeviceKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(DEVICE_KEY_ALG, false, ["sign", "verify"]);
}

export async function exportDevicePublicKey(publicKey: CryptoKey): Promise<DevicePublicKeyJwk> {
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
    throw new TypeError("Unerwarteter Gerätschlüssel");
  }
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

export function isDevicePublicKeyJwk(value: unknown): value is DevicePublicKeyJwk {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.kty === "EC" &&
    v.crv === "P-256" &&
    typeof v.x === "string" &&
    typeof v.y === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(v.x) &&
    /^[A-Za-z0-9_-]{43}$/.test(v.y)
  );
}

export async function importDevicePublicKey(jwk: DevicePublicKeyJwk): Promise<CryptoKey> {
  if (!isDevicePublicKeyJwk(jwk)) throw new TypeError("Ungültiger Gerätschlüssel");
  return crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, DEVICE_KEY_ALG, true, [
    "verify",
  ]);
}

/**
 * Kurzer Fingerabdruck eines Gerätschlüssels, den der Superadmin bei der
 * Freigabe mit der Anzeige auf dem Gerät vergleichen kann, z. B. "3F9A-0C21-77BE-D410".
 */
export async function deviceFingerprint(jwk: DevicePublicKeyJwk): Promise<string> {
  const canonical = `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(canonical)));
  const hex = toHex(digest.slice(0, 8)).toUpperCase();
  return hex.match(/.{4}/g)!.join("-");
}
