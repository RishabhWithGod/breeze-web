// Talks to the Breeze Node API (server/). Used when the app is built with VITE_API_URL set, e.g. VITE_API_URL=/api.
import { ApiError } from './errors';

export const API_URL: string = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').replace(/\/$/, '');
export const useServer = !!API_URL;

export async function request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  const isRaw = body instanceof Blob || body instanceof ArrayBuffer;
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      credentials: 'include',
      headers: body === undefined ? undefined : isRaw ? { 'Content-Type': (body as Blob).type || 'application/octet-stream' } : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : isRaw ? (body as BodyInit) : JSON.stringify(body),
      ...init,
    });
  } catch {
    throw new ApiError("Can't reach Breeze. Check your connection and try again.");
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    // A gateway page (502/503/504 while the server restarts) is HTML, not JSON: show a friendly line instead.
    const busy = res.status >= 500 && !data?.error;
    throw new ApiError(busy ? 'Breeze is busy for a moment. Please try again in a few seconds.' : data?.error ?? `Request failed (${res.status})`, data?.field, res.status);
  }
  return data as T;
}
