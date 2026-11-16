/**
 * Geräteschlüssel im Browser. Das Schlüsselpaar wird einmal erzeugt
 * und in IndexedDB abgelegt. Der private Schlüssel ist nicht exportierbar: Auch diese
 * App kann ihn nicht auslesen, nur damit signieren.
 */
import { deviceFingerprint, exportDevicePublicKey, generateDeviceKeyPair, type DevicePublicKeyJwk } from "@crm/crypto";

const DB_NAME = "agentflux-crm";
const STORE = "geraet";
const KEY = "schluessel";

export interface DeviceIdentity {
  deviceId: string;
  keyPair: CryptoKeyPair;
  publicJwk: DevicePublicKeyJwk;
  fingerprint: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let cached: Promise<DeviceIdentity> | null = null;

/**
 * Geräteschlüssel verwerfen; beim nächsten Aufruf entstehen neue. Nur auf Antwort des Servers „device_retired“
 * (das Konto, zu dem dieses Gerät gehörte, wurde gelöscht). Das neue Gerät braucht Passkey und Freigabe.
 * Gelöscht wird nur der abgelöste Schlüssel: Hat ein anderer Tab schon neue Schlüssel angelegt (und vielleicht
 * schon freigeben lassen), bleiben diese; dieser Tab liest sie nur neu.
 */
export async function resetDevice(retiredId: string): Promise<void> {
  cached = null;
  const db = await openDb();
  const stored = await tx<{ deviceId: string } | undefined>(db, "readonly", (s) => s.get(KEY));
  if (stored?.deviceId === retiredId) await tx(db, "readwrite", (s) => s.delete(KEY));
}

export function getDevice(): Promise<DeviceIdentity> {
  cached ??= (async () => {
    const db = await openDb();
    let stored = await tx<{ deviceId: string; keyPair: CryptoKeyPair } | undefined>(db, "readonly", (s) => s.get(KEY));
    if (!stored) {
      stored = { deviceId: crypto.randomUUID(), keyPair: await generateDeviceKeyPair() };
      await tx(db, "readwrite", (s) => s.put(stored, KEY));
    }
    const publicJwk = await exportDevicePublicKey(stored.keyPair.publicKey);
    return { ...stored, publicJwk, fingerprint: await deviceFingerprint(publicJwk) };
  })();
  return cached;
}
