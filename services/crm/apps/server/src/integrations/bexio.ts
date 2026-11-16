/**
 * Verbindung zu Bexio, nur lesend.
 *
 * Ablauf der Verbindung: Ein Superadmin startet sie in den Einstellungen; Bexio fragt nach der
 * Zustimmung und leitet mit einem einmaligen Code zurück. Der Server tauscht ihn gegen Tokens
 * (mit PKCE) und speichert sie verschlüsselt. Die Tokens gelangen nie zum Browser.
 */
import { constantTimeEqual, randomBytes, toBase64Url, utf8 } from "@crm/crypto";
import type { Db } from "../db.ts";
import { deleteInternalSecrets, INTERNAL_SECRETS, readInternalSecret, readSection, writeInternalSecret } from "../settings/store.ts";
import { BEXIO_AUTHORIZE_URL, BEXIO_SCOPES, bexioTokenRequest, OAuthError } from "./oauth.ts";
import { getJson } from "./readonly.ts";

export interface PendingAuth {
  userId: string;
  verifier: string;
  /** SHA-256 des Bindungswerts im Cookie des Browsers, der die Anmeldung gestartet hat. */
  bindingHash: string;
  expires: number;
}

/** So lange gibt es die Rückleitungsadresse überhaupt (Wunsch: eine Minute). */
export const PENDING_MS = 60_000;
export const BINDING_COOKIE = "crm_bexio";

/** Entfernt abgelaufene Anmeldungen; true, wenn noch eine läuft. */
export function hasPendingAuth(pending: Map<string, PendingAuth>): boolean {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  return pending.size > 0;
}

export function bexioRedirectUri(origin: string) {
  return `${origin}/crm/api/v1/bexio/callback`;
}

async function sha256b64(text: string) {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** Startet die Verbindung: liefert die Adresse der Bexio-Anmeldung. */
export async function startBexioAuth(db: Db, fieldKey: CryptoKey, origin: string, userId: string, pending: Map<string, PendingAuth>) {
  const { values, secrets } = await readSection(db, fieldKey, "bexio");
  if (!values.clientId || !secrets.clientSecret) throw new OAuthError("Bitte zuerst Client-ID und Client Secret speichern.");
  hasPendingAuth(pending);
  const state = toBase64Url(randomBytes(32));
  const verifier = toBase64Url(randomBytes(32));
  const binding = toBase64Url(randomBytes(32));
  pending.set(state, { userId, verifier, bindingHash: await sha256b64(binding), expires: Date.now() + PENDING_MS });
  const url = new URL(BEXIO_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: values.clientId,
    redirect_uri: bexioRedirectUri(origin),
    scope: BEXIO_SCOPES.join(" "),
    state,
    code_challenge: await sha256b64(verifier),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.toString(), binding };
}

/** Rückleitung von Bexio: Code gegen Tokens tauschen und verschlüsselt speichern. */
export async function finishBexioAuth(db: Db, fieldKey: CryptoKey, origin: string, pending: Map<string, PendingAuth>, state: string, code: string, binding: string | null) {
  const entry = pending.get(state);
  pending.delete(state);
  if (!entry || entry.expires < Date.now()) throw new OAuthError("Die Anfrage ist abgelaufen oder ungültig. Bitte in den Einstellungen erneut verbinden.", "state_ungueltig");
  if (!binding || !constantTimeEqual(utf8(await sha256b64(binding)), utf8(entry.bindingHash))) {
    throw new OAuthError("Die Anmeldung muss im selben Browser abgeschlossen werden, in dem sie gestartet wurde.", "bindung_fehlt");
  }
  const { values, secrets } = await readSection(db, fieldKey, "bexio");
  if (!values.clientId || !secrets.clientSecret) throw new OAuthError("Client-ID oder Client Secret fehlen.");
  const tokens = await bexioTokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: bexioRedirectUri(origin),
    client_id: values.clientId,
    client_secret: secrets.clientSecret,
    code_verifier: entry.verifier,
  });
  if (!tokens.refresh_token) throw new OAuthError("Bexio hat kein Erneuerungs-Token geliefert (Berechtigung offline_access fehlt).");
  await saveTokens(db, fieldKey, tokens.access_token, tokens.refresh_token, tokens.expires_in, entry.userId);
  return { userId: entry.userId, scope: tokens.scope ?? "" };
}

async function saveTokens(db: Db, fieldKey: CryptoKey, access: string, refresh: string, expiresIn: number | undefined, userId: string | null) {
  const expiresAt = Date.now() + Math.max(60, expiresIn ?? 300) * 1000;
  await writeInternalSecret(db, fieldKey, "bexio.accessToken", JSON.stringify({ token: access, expiresAt }), userId);
  await writeInternalSecret(db, fieldKey, "bexio.refreshToken", refresh, userId);
}

/**
 * Laufende Erneuerung: Bexio gibt bei jeder Erneuerung ein neues Erneuerungs-Token aus und das alte verfällt.
 * Zwei gleichzeitige Erneuerungen würden sich gegenseitig ungültig machen; deshalb immer nur eine.
 */
let refreshing: Promise<string> | null = null;

/** Gültiges Zugangs-Token; erneuert es bei Bedarf. Ohne Verbindung: Fehler mit verständlichem Text. */
export async function bexioAccessToken(db: Db, fieldKey: CryptoKey): Promise<string> {
  const stored = await readInternalSecret(db, fieldKey, "bexio.accessToken");
  if (stored) {
    const { token, expiresAt } = JSON.parse(stored) as { token: string; expiresAt: number };
    if (expiresAt - 60_000 > Date.now()) return token;
  }
  refreshing ??= refreshAccessToken(db, fieldKey).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function refreshAccessToken(db: Db, fieldKey: CryptoKey): Promise<string> {
  const refresh = await readInternalSecret(db, fieldKey, "bexio.refreshToken");
  if (!refresh) throw new OAuthError("Bexio ist noch nicht verbunden. In den Einstellungen „Mit Bexio verbinden“ wählen.");
  const { values, secrets } = await readSection(db, fieldKey, "bexio");
  if (!values.clientId || !secrets.clientSecret) throw new OAuthError("Client-ID oder Client Secret fehlen.");
  try {
    const tokens = await bexioTokenRequest({ grant_type: "refresh_token", refresh_token: refresh, client_id: values.clientId, client_secret: secrets.clientSecret });
    await saveTokens(db, fieldKey, tokens.access_token, tokens.refresh_token ?? refresh, tokens.expires_in, null);
    return tokens.access_token;
  } catch (err) {
    if (err instanceof OAuthError && err.code === "invalid_grant") {
      // Hat ein anderer Vorgang (z. B. ein Probelauf auf der Kommandozeile) inzwischen erneuert, gilt dessen Token.
      const current = await readInternalSecret(db, fieldKey, "bexio.accessToken");
      const currentRefresh = await readInternalSecret(db, fieldKey, "bexio.refreshToken");
      if (current && currentRefresh && currentRefresh !== refresh) {
        const { token, expiresAt } = JSON.parse(current) as { token: string; expiresAt: number };
        if (expiresAt - 60_000 > Date.now()) return token;
      }
      await deleteInternalSecrets(db, INTERNAL_SECRETS);
      throw new OAuthError("Die Bexio-Verbindung ist abgelaufen. Bitte in den Einstellungen neu verbinden.");
    }
    throw err;
  }
}

/** Lesender Abruf bei Bexio. */
export async function bexioGet<T>(db: Db, fieldKey: CryptoKey, path: string) {
  if (!path.startsWith("/")) throw new Error("Pfad muss mit / beginnen");
  return getJson<T>(`https://api.bexio.com${path}`, await bexioAccessToken(db, fieldKey));
}
