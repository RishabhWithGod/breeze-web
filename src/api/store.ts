// Local persistence for the mock backend. Everything lives in localStorage under one key.
// Replace src/api/index.ts with real HTTP calls and this file can be deleted.
import type { Database } from './types';
import { emptyNotificationState, type NotificationState } from './notifications';
import { DB_VERSION, emptyDatabase, northClinicDetections } from './seed';
import { applyCommercialDemo } from './seedCommercial';

const DB_KEY = 'breeze.db';
const AUTH_KEY = 'breeze.auth';
const SESSION_KEY = 'breeze.session';

let memory: Database | null = null;
let memoryAuth: Record<string, string> = {};
let memorySession: string | null = null;

const safeGet = (k: string) => {
  try { return localStorage.getItem(k); } catch { return null; }
};
const safeSet = (k: string, v: string | null) => {
  try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode: memory only */ }
};

export function loadDb(): Database {
  if (memory) return memory;
  const raw = safeGet(DB_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Database;
      parsed.clockIns ??= []; // added after v5; older saved data simply has none
      parsed.crewAlerts ??= [];
      parsed.serviceSites ??= []; // service work came later; older saved data starts with none
      parsed.serviceTemplates ??= [];
      parsed.serviceCalls ??= [];
      parsed.fieldQuestions ??= [];
      parsed.fieldPlans ??= [];
      if (parsed.version === DB_VERSION) return (memory = parsed);
      if (parsed.version === 3) return (memory = migrate4to5(migrate3to4(parsed)));
      if (parsed.version === 4) return (memory = migrate4to5(parsed));
    } catch { /* fall through to a fresh database */ }
  }
  return (memory = emptyDatabase());
}

/** v4 gave the sample clinic takeoff devices and fixtures, so its drawing review shows every sheet. */
function migrate3to4(db: Database): Database {
  const t = db.takeoffs.find((x) => x.id === 'to-north');
  if (t && t.status === 'Ready for review' && t.detections.every((d) => d.status === 'pending')) t.detections = northClinicDetections();
  db.version = 4;
  return db;
}

/** v5 added the commercial workflow: assemblies, pay apps, purchasing, field reports, T&M and permits. */
function migrate4to5(db: Database): Database {
  applyCommercialDemo(db);
  db.counters = { payapp: 0, po: 2000, tm: 0, ...db.counters };
  db.version = 5;
  return db;
}

export function saveDb(db: Database) {
  memory = db;
  safeSet(DB_KEY, JSON.stringify(db));
}

export function resetDb(db: Database) {
  saveDb(db);
}

/** email -> password hash */
export function loadAuth(): Record<string, string> {
  const raw = safeGet(AUTH_KEY);
  if (raw) try { return (memoryAuth = JSON.parse(raw)); } catch { /* ignore */ }
  return memoryAuth;
}
export function saveAuth(a: Record<string, string>) {
  memoryAuth = a;
  safeSet(AUTH_KEY, JSON.stringify(a));
}

export function getSession(): string | null {
  return safeGet(SESSION_KEY) ?? memorySession;
}
export function setSession(email: string | null) {
  memorySession = email;
  safeSet(SESSION_KEY, email);
}

export async function hashPassword(pw: string) {
  const data = new TextEncoder().encode('breeze:' + pw);
  try {
    const buf = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    // crypto.subtle needs a secure context; fall back to a simple (non-secure) hash for file:// previews.
    let h = 0;
    for (const b of data) h = (h * 31 + b) | 0;
    return 'x' + (h >>> 0).toString(16);
  }
}

/** Each person's notification center state (what they've read, which kinds they want), by email. */
const NOTIFY_KEY = 'breeze.notifications';
let memoryNotify: Record<string, NotificationState> = {};
export function loadNotificationState(email: string): NotificationState {
  const raw = safeGet(NOTIFY_KEY);
  if (raw) try { memoryNotify = JSON.parse(raw); } catch { /* ignore */ }
  return { ...emptyNotificationState(), ...memoryNotify[email.toLowerCase()] };
}
export function saveNotificationState(email: string, s: NotificationState) {
  memoryNotify = { ...memoryNotify, [email.toLowerCase()]: s };
  safeSet(NOTIFY_KEY, JSON.stringify(memoryNotify));
}
