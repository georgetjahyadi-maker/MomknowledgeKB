import { setBaseUrl } from "@workspace/api-client-react";

const BASE_URL = import.meta.env.BASE_URL ?? "/";
// Generated hooks use /api paths; preserve the artifact prefix just like api().
setBaseUrl(BASE_URL.replace(/\/$/, "") || null);
const apiBase = (() => {
  const base = BASE_URL.endsWith("/") ? BASE_URL.slice(0, -1) : BASE_URL;
  return `${base}/api`;
})();

export function api(path: string) {
  return `${apiBase}${path}`;
}

const ADMIN_API_KEY = import.meta.env.VITE_ADMIN_API_KEY ?? "";

function authHeaders(): Record<string, string> {
  return ADMIN_API_KEY ? { Authorization: `Bearer ${ADMIN_API_KEY}` } : {};
}

export function apiFetch(url: string, options?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...options,
    headers: {
      ...(options?.headers as Record<string, string> | undefined),
      ...authHeaders(),
    },
  });
}

/** Request options for generated hooks; carries the same admin auth header as apiFetch. */
export const adminRequest: RequestInit = { headers: authHeaders() };

export function describeError(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const e = err as { status?: number; data?: unknown; message?: string };
    const dataMsg =
      e.data && typeof e.data === "object" && typeof (e.data as { error?: unknown }).error === "string"
        ? (e.data as { error: string }).error
        : null;
    if (e.status) return `${dataMsg ?? fallback} (HTTP ${e.status})`;
    if (e.message) return e.message;
  }
  return fallback;
}
