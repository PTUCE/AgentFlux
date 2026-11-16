/**
 * Verschlüsselte Verbindung zum Server. Jede Anfrage ist ein HPKE-Umschlag, signiert mit
 * dem Geräteschlüssel; jede Antwort ist an genau diese Anfrage gebunden.
 */
import { importServerPublicKey, openEvent, sealRequest } from "@crm/crypto";
import { startAuthentication } from "@simplewebauthn/browser";
import { getDevice, resetDevice } from "./deviceStore";

const KID = import.meta.env.VITE_SERVER_KID || document.querySelector<HTMLMetaElement>('meta[name="crm-kid"]')!.content;
const PUBLIC_KEY = import.meta.env.VITE_SERVER_PUBLIC_KEY || document.querySelector<HTMLMetaElement>('meta[name="crm-key"]')!.content;

let serverKey: Promise<CryptoKey> | null = null;
function getServerKey() {
  serverKey ??= importServerPublicKey(PUBLIC_KEY);
  return serverKey;
}

export interface SessionUser {
  id: string;
  name: string;
  role: "superadmin" | "admin" | "mitarbeit";
}

interface Session {
  id: string;
  key: CryptoKey;
  user: SessionUser;
}

let session: Session | null = null;
const listeners = new Set<(user: SessionUser | null) => void>();

export function onSessionChange(fn: (user: SessionUser | null) => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function setSession(next: Session | null) {
  session = next;
  for (const fn of listeners) fn(next?.user ?? null);
}

export function currentUser() {
  return session?.user ?? null;
}

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

const COOKIE_OPS = new Set(["admin.bexio.authStart"]);

async function request(op: string, body: unknown, retried = false): Promise<{ data: unknown; sealed: Awaited<ReturnType<typeof sealRequest>> }> {
  const device = await getDevice();
  const sealed = await sealRequest({
    serverPublicKey: await getServerKey(),
    kid: KID,
    devicePrivateKey: device.keyPair.privateKey,
    payload: {
      deviceId: device.deviceId,
      op,
      body,
      devicePublicKey: device.publicJwk,
      ...(session ? { sessionId: session.id } : {}),
    },
  });
  const res = await fetch("/crm/api/v1/e", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sealed.envelope),
    // Grundsätzlich ohne Cookies. Einzige Ausnahme: der Start der Bexio-Verbindung, dessen Antwort das
    // Bindungs-Cookie setzt (nur für die Rückleitungsadresse, eine Minute). Mit "omit" verwirft der Browser es.
    credentials: COOKIE_OPS.has(op) ? "same-origin" : "omit",
    cache: "no-store",
  });
  if (res.status === 429) throw new ApiError("rate_limited");
  if (!res.ok) throw new ApiError(`http_${res.status}`);
  const out = (await sealed.openResponse(await res.json())) as { ok: boolean; code?: string; data?: unknown } & Record<string, unknown>;
  if (!out.ok) {
    const { ok: _ok, code, ...extra } = out;
    if (code === "unauthorized" || code === "device_blocked" || code === "device_retired") setSession(null);
    // Das Konto dieses Geräts wurde gelöscht: neue Geräteschlüssel anlegen und die Aktion einmal wiederholen
    // (z. B. eine neue Einladung derselben Person auf demselben Gerät).
    if (code === "device_retired" && !retried) {
      await resetDevice(device.deviceId);
      return request(op, body, true);
    }
    throw new ApiError(code ?? "unknown", extra);
  }
  return { data: out.data, sealed };
}

export async function call<T = unknown>(op: string, body: unknown = {}): Promise<T> {
  return (await request(op, body)).data as T;
}

export type LoginResult = { status: "ok"; user: SessionUser } | { status: "pending"; fingerprint: string };

export async function login(email: string): Promise<LoginResult> {
  const { options } = await call<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("auth.loginOptions", { email });
  const response = await startAuthentication({ optionsJSON: options });
  const { data, sealed } = await request("auth.login", { response, deviceName: guessDeviceName() });
  const result = data as { status: "ok" | "pending"; sessionId?: string; user?: SessionUser; fingerprint?: string };
  if (result.status === "ok" && result.sessionId && result.user) {
    setSession({ id: result.sessionId, key: await sealed.sessionKey(), user: result.user });
    return { status: "ok", user: result.user };
  }
  return { status: "pending", fingerprint: result.fingerprint ?? "" };
}

export async function logout() {
  try {
    await call("auth.logout");
  } finally {
    setSession(null);
  }
}

/** Erneute Bestätigung mit Passkey. */
export async function reauth() {
  const { options } = await call<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("auth.reauthOptions");
  const response = await startAuthentication({ optionsJSON: options });
  await call("auth.reauth", { response });
}

/** Führt eine Aktion aus und fragt bei Bedarf einmal nach der Passkey-Bestätigung. */
export async function withReauth<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError && err.code === "reauth_required") {
      await reauth();
      return fn();
    }
    throw err;
  }
}

export function guessDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows-PC" : "Gerät";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${os}, ${browser}`;
}

/** Live-Kanal: verschlüsselte Ereignisse für diese Sitzung. */
export function openLive(onEvent: (event: { type: string; dealId?: string }) => void, onState: (live: boolean) => void) {
  let source: EventSource | null = null;
  let stopped = false;
  let retry = 1000;

  const connect = async () => {
    if (stopped || !session) return;
    try {
      const { ticket } = await call<{ ticket: string }>("events.ticket");
      const s = session;
      if (!s) return;
      source = new EventSource(`/crm/api/v1/stream?t=${encodeURIComponent(ticket)}`);
      source.onopen = () => {
        retry = 1000;
        onState(true);
      };
      source.onmessage = async (msg) => {
        try {
          const event = (await openEvent(s.key, s.id, JSON.parse(msg.data))) as { type: string; dealId?: string };
          if (event.type === "session.ended") setSession(null);
          onEvent(event);
        } catch {
          /* Ereignis nicht lesbar: ignorieren */
        }
      };
      source.onerror = () => {
        onState(false);
        source?.close();
        if (!stopped) setTimeout(connect, (retry = Math.min(retry * 2, 30_000)));
      };
    } catch {
      onState(false);
      if (!stopped) setTimeout(connect, (retry = Math.min(retry * 2, 30_000)));
    }
  };
  void connect();
  return () => {
    stopped = true;
    source?.close();
  };
}

export const ERROR_TEXT: Record<string, string> = {
  login_failed: "Anmeldung fehlgeschlagen.",
  rate_limited: "Zu viele Versuche. Bitte später erneut versuchen.",
  invitation_invalid: "Diese Einladung ist ungültig oder abgelaufen.",
  passkey_invalid: "Der Passkey konnte nicht eingerichtet werden.",
  passkey_must_be_device_bound: "Für Superadmins ist nur ein fest an dieses Gerät gebundener Passkey erlaubt (z. B. Windows Hello), kein synchronisierter.",
  device_limit: "Für diese Person sind bereits drei Geräte eingetragen.",
  device_blocked: "Dieses Gerät ist gesperrt.",
  device_retired: "Das Konto zu diesem Gerät wurde gelöscht. Bitte die Seite neu laden.",
  cannot_delete_self: "Das eigene Konto lässt sich nicht löschen.",
  unauthorized: "Bitte erneut anmelden.",
  forbidden: "Dafür fehlen die Rechte.",
  invalid_input: "Eingabe ungültig.",
  max_two_superadmins: "Es gibt bereits zwei Superadmins.",
  cannot_change_own_role: "Die eigene Rolle lässt sich nicht ändern.",
  last_superadmin: "Es muss mindestens ein aktiver Superadmin bleiben.",
  superadmin_needs_device_bound_passkey: "Superadmins brauchen einen gerätegebundenen Passkey.",
  user_exists: "Für diese E-Mail-Adresse gibt es schon ein Konto.",
  invitation_exists: "Für diese E-Mail-Adresse gibt es schon eine offene Einladung.",
  mail_failed: "Mail nicht verschickt.",
  server_error: "Unerwarteter Fehler auf dem Server.",
  settings_invalid: "Eingabe ungültig.",
};

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const base = ERROR_TEXT[err.code] ?? `Fehler (${err.code})`;
    return typeof err.extra.message === "string" ? `${base} ${err.extra.message}` : base;
  }
  if (err instanceof Error && err.name === "NotAllowedError") return "Der Passkey-Vorgang wurde abgebrochen.";
  return "Unerwarteter Fehler.";
}
