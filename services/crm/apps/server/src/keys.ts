import { readFile } from "node:fs/promises";
import { fromBase64Url, importServerPrivateKey, type ServerKeyMaterial } from "@crm/crypto";

/** Liest die Schlüsselpaare des Servers. Die Datei liegt im verschlüsselten Container. */
export async function loadServerKeys(path: string): Promise<{
  privateKeys: Map<string, CryptoKey>;
  publicKeys: { kid: string; publicKey: string }[];
}> {
  const raw = JSON.parse(await readFile(path, "utf8")) as { keys: ServerKeyMaterial[] };
  if (!Array.isArray(raw.keys) || raw.keys.length === 0) throw new Error("Keine Serverschlüssel gefunden");
  const privateKeys = new Map<string, CryptoKey>();
  for (const k of raw.keys) privateKeys.set(k.kid, await importServerPrivateKey(k.privateKey));
  return { privateKeys, publicKeys: raw.keys.map((k) => ({ kid: k.kid, publicKey: k.publicKey })) };
}

/** Liest den Schlüssel für die Feldverschlüsselung (Stufe 2). */
/**
 * Schlüssel für Platzhalter-Passkeys bei der Anmeldung: Für unbekannte E-Mail-Adressen antwortet
 * der Server mit einer stets gleichen, erfundenen Passkey-Kennung. So verrät die Anmeldung nicht,
 * ob es ein Konto gibt. Abgeleitet aus dem Feldschlüssel (HKDF, eigener Verwendungszweck).
 */
export async function loadDecoyKey(path: string): Promise<CryptoKey> {
  const bytes = fromBase64Url((await readFile(path, "utf8")).trim());
  const base = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("crm:login-decoy:v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

export async function loadFieldKey(path: string): Promise<CryptoKey> {
  const bytes = fromBase64Url((await readFile(path, "utf8")).trim());
  if (bytes.length !== 32) throw new Error("Feldschlüssel muss 32 Bytes lang sein");
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
