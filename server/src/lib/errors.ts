// Errors the API returns as { error, field? }. The web app shows `error` as a toast or next to `field`.
export class ApiError extends Error {
  constructor(message: string, public status = 400, public field?: string) { super(message); }
}
export const notFound = (label: string) => new ApiError(`${label} not found`, 404);
export const forbidden = (msg = "You don't have access to that") => new ApiError(msg, 403);
export const unauthorized = (msg = 'Please sign in') => new ApiError(msg, 401);
export const bad = (msg: string, field?: string) => new ApiError(msg, 400, field);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID_RE.test(s);
