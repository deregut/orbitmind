/* Typed API client for the OrbitMind server */

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Called when the session is gone, so the app can return to the login screen. */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) { onUnauthorized = fn; }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    credentials: "same-origin",
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); msg = j.error ?? msg; } catch {}
    if (res.status === 401 && !path.startsWith("/api/auth/")) onUnauthorized?.();
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const api = {
  get: <T,>(path: string) => request<T>(path),
  post: <T,>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T,>(path: string, body?: unknown) =>
    request<T>(path, { method: "PUT", body: body !== undefined ? JSON.stringify(body) : undefined }),
  del: <T,>(path: string) => request<T>(path, { method: "DELETE" }),
};

export interface ProviderConfig {
  id: string;
  label: string;
  baseUrl?: string;
  defaultModel?: string;
  embeddingModel?: string;
  keyRef?: string;
  enabled: boolean;
  pricing?: { input: number; output: number };
}

export interface Settings {
  defaultModel: string;
  permissionMode: string;
  models: ProviderConfig[];
  spendCap: { daily: number; monthly: number; warningPct: number };
  locale: string;
}

export async function getSettings(): Promise<Settings | null> {
  try { return await api.get<Settings>("/api/settings"); } catch { return null; }
}

export async function getAuthStatus(): Promise<{ setup: boolean; authed: boolean }> {
  return api.get("/api/auth/status");
}
