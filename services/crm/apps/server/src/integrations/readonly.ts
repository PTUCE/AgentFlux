const ALLOWED_HOSTS = new Set(["api.calendly.com", "api.bexio.com", "api.zoom.us"]);

export class ReadOnlyError extends Error {}

export interface GetResult<T> {
  status: number;
  data: T | null;
  /** Fehlerantwort der Schnittstelle (nur bei Fehlern), z. B. fehlende Berechtigungen. */
  error?: unknown;
}

export async function getJson<T>(url: string, token: string, timeoutMs = 15_000): Promise<GetResult<T>> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname)) {
    throw new ReadOnlyError(`Nicht freigegebene Adresse: ${u.protocol}//${u.hostname}`);
  }
  const res = await fetch(u, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return { status: res.status, data: null, error: await res.json().catch(() => null) };
  return { status: res.status, data: (await res.json()) as T };
}
