/**
 * Anmeldung bei Bexio (OAuth 2.0 / OpenID Connect) und Zoom (Server-to-Server OAuth): die einzigen POSTs, die das
 * Tool nach aussen schickt.
 *
 * Sie gehen ausschliesslich an den Token-Endpunkt von Bexio bzw. Zoom und tauschen Zugangsdaten gegen ein
 * Zugangs-Token. Sie ändern keine Daten. Alle Datenzugriffe laufen danach über die Lese-Funktion (readonly.ts),
 * nur mit GET.
 */
export const BEXIO_ISSUER = "https://auth.bexio.com/realms/bexio";
export const BEXIO_AUTHORIZE_URL = `${BEXIO_ISSUER}/protocol/openid-connect/auth`;
export const BEXIO_TOKEN_URL = `${BEXIO_ISSUER}/protocol/openid-connect/token`;

/** Nur lesende Berechtigungen; offline_access für das Erneuerungs-Token. */
export const BEXIO_SCOPES = ["openid", "offline_access", "company_profile", "kb_invoice_show", "contact_show", "bank_payment_show"];

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Zoom, Server-to-Server OAuth: Token nur für das eigene Konto (grant_type=account_credentials). */
export const ZOOM_TOKEN_URL = "https://zoom.us/oauth/token";

export async function zoomTokenRequest(accountId: string, clientId: string, clientSecret: string): Promise<TokenResponse> {
  const res = await fetch(ZOOM_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "account_credentials", account_id: accountId }).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; reason?: string };
  if (!res.ok || !body.access_token) throw new OAuthError("Zoom hat die Anmeldung abgelehnt (Account-ID, Client-ID oder Client Secret prüfen).", body.error ?? `http_${res.status}`);
  return body as TokenResponse;
}

export async function bexioTokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(BEXIO_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string };
  if (!res.ok || !body.access_token) throw new OAuthError("Bexio hat die Anmeldung abgelehnt.", body.error ?? `http_${res.status}`);
  return body as TokenResponse;
}
