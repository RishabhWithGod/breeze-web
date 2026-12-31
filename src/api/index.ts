// The app's API. Every screen goes through these async functions, so swapping the localStorage
// mock for a real backend means re-implementing this file with fetch() calls of the same shape.
import type { AiJobInfo, ElectricalData, PaymentInput, TakeoffEvent,
  Account, Activity, BillingCycle, ChangeOrder, Client, Commodity, Company, Database, Estimate, Invoice, Job, Member,
  PlanKey, Project, SavedCalc, ServiceCall, ServiceSite, ServiceTemplate, ServiceVisit, Takeoff, Task, Team, TimeEntry, Detection, HistoryEntry, Assembly, LostReason, SOVLine,
  PayApp, PermissionOverrides, PurchaseOrder, SupplierBill, DailyReport, TMTicket, Permit, Inspection, Measure, TakeoffMarks, BuildingData, ClockIn, ClockSource, FieldQuestion, FieldPlan, Photo, Redline,
} from './types';
import { buildSeed, canaanDetections, emptyDatabase, linesFromDetections, STARTER_COMMODITIES } from './seed';
import { getSession, hashPassword, loadAuth, loadDb, loadNotificationState, saveAuth, saveDb, saveNotificationState, setSession } from './store';
import { buildFeed, cleanPrefs, markAllRead, markRead, type NotificationFeed, type NotificationPrefs, type NotificationState } from './notifications';
import { addDays, today, uid } from '@/lib/format';
import { cleanOverrides, FIELD_ACCESS, FIELD_PERMISSIONS, FIELD_ROLES, roleDefault, PLANS, TRIAL_DAYS, distanceFt, phoneTime, coTotals, invoiceTotals, jobSOV, payAppMath, round2, sovFromEstimates, subscriptionTotal, subscriptionTotalMix, dominantPlan, totalSeats, type PlanSeats } from './calc';

import { ApiError } from './errors';
import { assertCanMove, assertUniqueStore, cleanServiceMaterials, cleanSite, cleanTemplate, cleanVisit, fromTemplate, SERVICE_PRIORITIES, serviceInvoiceLines, serviceTotals, ServiceRuleError } from './service';
import { approversFor, assertNoOverlap, checkEntry, checkInHours, cleanChangeRequest, overlapping, payroll as payrollOf, payrollCsv, SIGNED_OUT_REASON, TimeRuleError } from './timeRules';
import { alertOnEnd, alertOnStart, type AlertDraft } from './crew';
import { scheduleChanges } from './schedule';
import { assertCanAnswer, assertCanClose, cleanAnswer, cleanQuestion, QuestionRuleError } from './rfi';
import { cleanPhoneReport, FailureRuleError, groupFailures, type Failure } from './failures';
import { addReview, cleanIssue, cleanNote, PlanRuleError, supersedes } from './plans';
import { cleanRedlines, RedlineError } from './redlines';
import { applyReviewMarks, carryHandMarks, cleanReviewMarks, isReviewMeasure, ReviewMarkError } from './reviewMarks';
import { useServer } from './http';
import { createRemoteApi } from './remote';
import { withDemoTakeoff } from './demoTakeoff';
import { adjustmentNotes, applyLineOverrides, cleanAdjustments, versionOf } from './estimating';
import { cleanElectrical, electricalChangeNotes, isAiLength, linesFromCalc, takeoffExceptions, type PanelScheduleIn } from './electrical';
export { ApiError };

const LATENCY = 120;
const delay = <T,>(v: T) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), LATENCY));

const read = <T,>(fn: (db: Database) => T) => delay(fn(advance(loadDb())));
const write = <T,>(fn: (db: Database) => T) => {
  const db = structuredClone(loadDb());
  const out = fn(db);
  saveDb(db);
  return delay(out);
};

const actor = (db: Database) => db.account?.user.name ?? 'System';
/** Shared field-question rules throw their own error type; the mock reports them like any other refusal. */
const ruleQ = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof QuestionRuleError || e instanceof PlanRuleError) throw new ApiError(e.message); throw e; } };
/** Adds a line to a takeoff's change history (kept to the last 5,000). */
const takeoffEvent = (db: Database, t: Takeoff, e: Omit<TakeoffEvent, 'at' | 'by'>) => {
  t.history = [...(t.history ?? []), { at: new Date().toISOString(), by: actor(db), ...e }].slice(-5000);
};
const currentMember = (db: Database) => db.members.find((m) => m.email.toLowerCase() === db.account?.user.email.toLowerCase());
const log = (db: Database, text: string, entity?: Activity['entity'], by = actor(db)) => {
  db.activity.unshift({ id: uid('a-'), at: new Date().toISOString(), by, text, entity });
  db.activity = db.activity.slice(0, 200);
};
const hist = (db: Database, text: string, by = actor(db)): HistoryEntry => ({ at: new Date().toISOString(), by, text });
const next = (db: Database, key: string) => (db.counters[key] = (db.counters[key] ?? 0) + 1);
const find = <T extends { id: string }>(list: T[], id: string, label: string) => {
  const x = list.find((i) => i.id === id);
  if (!x) throw new ApiError(`${label} not found`);
  return x;
};

/* ------------------------------------------------------------------ AI takeoff simulation */
const ANALYSIS_MS_PER_PAGE = 180;
const ANALYSIS_MIN_MS = 6000;
function analysisDuration(t: Takeoff) {
  return Math.max(ANALYSIS_MIN_MS, t.pages * ANALYSIS_MS_PER_PAGE);
}
/** Moves "Analyzing" takeoffs forward based on elapsed time, like a background job would. */
function advance(db: Database): Database {
  let changed = false;
  for (const t of db.takeoffs) {
    if (t.status !== 'Analyzing') continue;
    const elapsed = Date.now() - new Date(t.uploadedAt).getTime();
    const p = Math.min(100, Math.round((elapsed / analysisDuration(t)) * 100));
    if (p !== t.progress) { t.progress = p; changed = true; }
    if (p >= 100) {
      t.status = 'Ready for review';
      // Lines added by hand stay, and hand marks on the AI's lines move to the new lines of the same name.
      const prev = t.detections;
      t.detections = [...generateDetections(t), ...prev.filter((d) => d.aiQty === 0)];
      carryHandMarks(t, prev, () => uid('d-'));
      log(db, `AI takeoff finished on ${t.fileName} (${t.detections.length} items)`, { type: 'takeoff', id: t.id }, 'Breeze AI');
      changed = true;
    }
  }
  if (changed) saveDb(db);
  return db;
}
function generateDetections(t: Takeoff): Detection[] {
  const all = canaanDetections('pending');
  if (/canaan/i.test(t.fileName)) return all;
  // Scale the sample set by drawing size so different files give different, stable results.
  let seed = [...t.fileName].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const scale = Math.max(0.2, Math.min(2.5, t.pages / 40));
  return all
    .filter(() => rnd() > 0.25)
    .map((d) => {
      const q = Math.max(1, Math.round(d.qty * scale * (0.7 + rnd() * 0.6)));
      return { ...d, qty: q, aiQty: q, confidence: Math.min(0.99, Math.max(0.55, d.confidence - 0.1 + rnd() * 0.2)) };
    });
}

/* ------------------------------------------------------------------ auth & account */
export interface SignupInput {
  /** Mix-and-match: seats split across tiers (1-25 total, combined across all tiers). */
  planSeats: PlanSeats;
  cycle: BillingCycle;
  user: { name: string; email: string; password: string; title: string };
  company: Omit<Company, 'id' | 'defaultLaborRate' | 'defaultMarkupPct' | 'defaultTaxPct'> & Partial<Pick<Company, 'defaultLaborRate' | 'defaultMarkupPct' | 'defaultTaxPct'>>;
  termsSigner: string;
  /** Omitted for a free trial: no card until the trial ends. */
  card?: { last4: string; brand: string };
  /** The Stripe PaymentMethod id created client-side by Stripe Elements; omitted for a free trial. */
  paymentToken?: string;
  /** Paid through Stripe's own hosted Checkout page instead: the session id from the redirect back. */
  checkoutSessionId?: string;
  /** A flat-dollar signup promo code (see PROMO_CODES in @/api/calc). */
  promoCode?: string;
  sampleData: boolean;
}

export interface SignupCheckoutInput { planSeats: PlanSeats; cycle: BillingCycle; promoCode?: string }

export const DEMO_LOGIN = { email: 'john@abcelectric.com', password: 'Breeze2026!' };

export const auth = {
  async session(): Promise<Account | null> {
    const email = getSession();
    const db = loadDb();
    if (!email || !db.account || db.account.user.email.toLowerCase() !== email.toLowerCase()) return delay(null);
    return delay(db.account);
  },
  async login(email: string, password: string): Promise<Account> {
    const users = loadAuth();
    const key = email.trim().toLowerCase();
    if (key === DEMO_LOGIN.email && password === DEMO_LOGIN.password && (!users[key] || !loadDb().account)) {
      return auth.loadDemo();
    }
    const h = await hashPassword(password);
    if (!users[key]) throw new ApiError('No account found for that email', 'email');
    if (users[key] !== h) throw new ApiError('Incorrect password', 'password');
    const db = loadDb();
    if (!db.account || db.account.user.email.toLowerCase() !== key) throw new ApiError('This account has no workspace on this device', 'email');
    setSession(key);
    return delay(db.account);
  },
  async loadDemo(): Promise<Account> {
    const db = buildSeed();
    saveDb(db);
    saveAuth({ ...loadAuth(), [DEMO_LOGIN.email]: await hashPassword(DEMO_LOGIN.password) });
    setSession(DEMO_LOGIN.email);
    return delay(db.account!);
  },
  async logout() {
    setSession(null);
    return delay(true);
  },
  async emailAvailable(email: string) {
    return delay(!loadAuth()[email.trim().toLowerCase()]);
  },
  /** No real Stripe in the browser demo: "pay" immediately and hand back a session id register() accepts as-is. */
  async signupCheckout(_input: SignupCheckoutInput) {
    return delay({ id: 'demo', url: `${window.location.origin}/signup?checkout=done&session_id=demo` });
  },
  async register(input: SignupInput): Promise<Account> {
    const email = input.user.email.trim().toLowerCase();
    const t = today();
    const plan = dominantPlan(input.planSeats);
    const seats = totalSeats(input.planSeats);
    const total = subscriptionTotalMix(input.planSeats, input.cycle);
    const card = input.card ?? (input.checkoutSessionId ? { last4: '4242', brand: 'Visa' } : undefined);
    const mixed = Object.values(input.planSeats).filter((n) => (n ?? 0) > 0).length > 1;
    const account: Account = {
      user: { id: 'u-owner', name: input.user.name, email, title: input.user.title },
      company: { id: 'co-1', defaultLaborRate: 50, defaultMarkupPct: 25, defaultTaxPct: 0, ...input.company },
      subscription: {
        plan, seats, ...(mixed ? { planSeats: input.planSeats } : {}), cycle: input.cycle, status: card ? 'active' : 'trialing', startedAt: t,
        trialEndsAt: card ? undefined : addDays(t, TRIAL_DAYS),
        renewsAt: card ? addDays(t, input.cycle === 'annual' ? 365 : 30) : addDays(t, TRIAL_DAYS),
        cardLast4: card?.last4 ?? '', cardBrand: card?.brand ?? '',
        confirmation: 'BRZ-' + Math.random().toString(36).slice(2, 6).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
      },
      receipts: [],
      termsAcceptedAt: new Date().toISOString(),
      termsSigner: input.termsSigner,
      // A sample workspace is already filled in, so it skips the first-run setup steps.
      onboardedAt: input.sampleData ? new Date().toISOString() : null,
    };
    let db: Database;
    if (input.sampleData) {
      db = buildSeed();
      const owner = db.members.find((m) => m.role === 'Owner')!;
      owner.name = input.user.name;
      owner.email = email;
      for (const e of [...db.changeOrders]) e.history.forEach((x) => { if (x.by === 'John Smith') x.by = input.user.name; });
      db.activity.forEach((a) => { if (a.by === 'John Smith') a.by = input.user.name; });
    } else {
      db = emptyDatabase();
      db.commodities = STARTER_COMMODITIES.map((c) => ({ ...c }));
      db.members = [{ id: 'm-owner', name: input.user.name, email, phone: input.company.phone, role: 'Owner', teamId: null, hourlyCost: 55, status: 'Active', invitedAt: t }];
    }
    if (card) {
      const n = next(db, 'receipt');
      const desc = (Object.keys(input.planSeats) as PlanKey[])
        .filter((k) => (input.planSeats[k] ?? 0) > 0)
        .map((k) => `${PLANS[k].name} ×${input.planSeats[k]}`)
        .join(', ') + ` · ${input.cycle === 'annual' ? 'Annual' : 'Monthly'}`;
      account.receipts = [{ id: uid('r-'), number: `RCPT-${n}`, date: t, description: desc, amount: total, cardLast4: card.last4 }];
    }
    db.account = account;
    log(db, `${input.user.name} created the ${input.company.name} workspace`);
    saveDb(db);
    saveAuth({ ...loadAuth(), [email]: await hashPassword(input.user.password) });
    setSession(email);
    return delay(account);
  },
  /** Changes the signed-in person's password. Other devices are signed out on the server. */
  async changePassword(current: string, password: string): Promise<boolean> {
    const email = getSession();
    const users = loadAuth();
    if (!email || !users[email]) throw new ApiError('Please sign in again', 'current');
    if (users[email] !== (await hashPassword(current))) throw new ApiError('Current password is incorrect', 'current');
    if (password.length < 8) throw new ApiError('Use at least 8 characters', 'password');
    if (current === password) throw new ApiError('Choose a password different from your current one', 'password');
    saveAuth({ ...users, [email]: await hashPassword(password) });
    return delay(true);
  },
};

export const account = {
  get: () => read((db) => db.account!),
  updateCompany: (patch: Partial<Company>) => write((db) => { Object.assign(db.account!.company, patch); log(db, 'Updated company profile'); return db.account!; }),
  updateUser: (patch: Partial<Account['user']>) => write((db) => { Object.assign(db.account!.user, patch); return db.account!; }),
  /** Field permission changes per role (Team > Roles & permissions). Owners and admins only; the Node API enforces the same. */
  setPermissions: (table: PermissionOverrides) => write((db) => {
    const me = currentMember(db);
    if (me && me.role !== 'Owner' && me.role !== 'Admin') throw new ApiError('Only an owner or admin can change permissions');
    const before = db.account!.company.permissions ?? {};
    const next = cleanOverrides(table);
    db.account!.company.permissions = next;
    const changes: string[] = [];
    for (const role of FIELD_ROLES) for (const p of FIELD_PERMISSIONS) {
      const was = before[role]?.[p] ?? roleDefault(role, p), now = next[role]?.[p] ?? roleDefault(role, p);
      if (was !== now) changes.push(`${role}: ${now ? 'can' : 'cannot'} ${FIELD_ACCESS[p].label.charAt(0).toLowerCase()}${FIELD_ACCESS[p].label.slice(1)}`);
    }
    if (changes.length) log(db, `Changed field permissions. ${changes.slice(0, 6).join('; ')}${changes.length > 6 ? `; and ${changes.length - 6} more` : ''}`);
    return db.account!;
  }),
  changePlan: (plan: PlanKey, seats: number, cycle: BillingCycle) => write((db) => {
    const used = db.members.length;
    if (seats < used) throw new ApiError(`You have ${used} members; seats can't go below that`, 'seats');
    Object.assign(db.account!.subscription, { plan, seats, cycle });
    const n = next(db, 'receipt');
    db.account!.receipts.unshift({ id: uid('r-'), number: `RCPT-${n}`, date: today(), description: `Plan change: ${PLANS[plan].name} · ${seats} seats · ${cycle}`, amount: 0, cardLast4: db.account!.subscription.cardLast4 });
    log(db, `Changed plan to ${PLANS[plan].name}, ${seats} seats`);
    return db.account!;
  }),
  /** End the trial: save a card and take the first payment. Used by the web Settings page, unchanged. */
  activate: (card: { last4: string; brand: string }) => write((db) => {
    const sub = db.account!.subscription;
    if (sub.status !== 'trialing') throw new ApiError('This subscription is already active');
    const t = today();
    Object.assign(sub, { status: 'active', cardLast4: card.last4, cardBrand: card.brand, startedAt: t, trialEndsAt: undefined, renewsAt: addDays(t, sub.cycle === 'annual' ? 365 : 30) });
    const n = next(db, 'receipt');
    db.account!.receipts.unshift({ id: uid('r-'), number: `RCPT-${n}`, date: t, description: `${PLANS[sub.plan].name} · ${sub.seats} seats · ${sub.cycle === 'annual' ? 'Annual' : 'Monthly'}`, amount: subscriptionTotal(sub.plan, sub.seats, sub.cycle), cardLast4: card.last4 });
    log(db, `Subscribed to ${PLANS[sub.plan].name} after the free trial`);
    return db.account!;
  }),
  /** For the mobile apps: a Stripe Checkout page for the card entry, like signupCheckout. No real Stripe in the
   *  browser demo, so this activates immediately and hands back a url that just reflects the success that already
   *  happened (mirrors how signupCheckout's demo mock fakes its round trip). A separate, additional method from
   *  activate() above, not a replacement — the web Settings page keeps using activate(). */
  checkout: () => write((db) => {
    const sub = db.account!.subscription;
    if (sub.status === 'active') throw new ApiError('This subscription is already active');
    const t = today();
    const planSeats: PlanSeats = sub.planSeats ?? { [sub.plan]: sub.seats };
    const amount = subscriptionTotalMix(planSeats, sub.cycle);
    const description = (Object.keys(planSeats) as PlanKey[]).filter((k) => (planSeats[k] ?? 0) > 0)
      .map((k) => `${PLANS[k].name} ×${planSeats[k]}`).join(', ') + ` · ${sub.cycle === 'annual' ? 'Annual' : 'Monthly'}`;
    Object.assign(sub, { status: 'active', cardLast4: '4242', cardBrand: 'Visa', startedAt: t, trialEndsAt: undefined, renewsAt: addDays(t, sub.cycle === 'annual' ? 365 : 30) });
    const n = next(db, 'receipt');
    db.account!.receipts.unshift({ id: uid('r-'), number: `RCPT-${n}`, date: t, description, amount, cardLast4: '4242' });
    log(db, `Subscribed to ${PLANS[sub.plan].name} after the free trial`);
    return { url: `${window.location.origin}/settings?tab=subscription&checkout=done` };
  }),
  /** The first-run setup steps were finished or skipped. They are shown once per company. */
  completeOnboarding: () => write((db) => { db.account!.onboardedAt ??= new Date().toISOString(); return db.account!; }),
  /** Replaces everything with the sample data. On the server the owner must type the company name (`confirm`). */
  resetSampleData: (_confirm?: string) => write((db) => {
    const fresh = buildSeed();
    const acct = db.account!;
    Object.assign(db, fresh, { account: acct });
    const owner = db.members.find((m) => m.role === 'Owner')!;
    owner.name = acct.user.name; owner.email = acct.user.email;
    return true;
  }),
};

/* ------------------------------------------------------------------ generic collection helpers */
type Coll = 'members' | 'teams' | 'commodities' | 'clients' | 'projects' | 'assemblies';
function collection<T extends { id: string }>(key: Coll, label: string, opts: { prefix: string; describe: (x: T) => string; beforeDelete?: (db: Database, x: T) => void }) {
  const list = (db: Database) => db[key] as unknown as T[];
  return {
    list: () => read((db) => list(db)),
    get: (id: string) => read((db) => find(list(db), id, label)),
    create: (data: Omit<T, 'id'>) => write((db) => {
      const x = { ...data, id: uid(opts.prefix) } as T;
      list(db).push(x);
      log(db, `Added ${label.toLowerCase()} ${opts.describe(x)}`);
      return x;
    }),
    update: (id: string, patch: Partial<T>) => write((db) => {
      const x = find(list(db), id, label);
      Object.assign(x, patch);
      return x;
    }),
    remove: (id: string) => write((db) => {
      const x = find(list(db), id, label);
      opts.beforeDelete?.(db, x);
      (db[key] as unknown as T[]) = list(db).filter((i) => i.id !== id);
      log(db, `Removed ${label.toLowerCase()} ${opts.describe(x)}`);
      return true;
    }),
  };
}

const memberBase = collection<Member>('members', 'Member', {
    prefix: 'm-', describe: (m) => m.name,
  beforeDelete: (db, m) => {
    if (m.role === 'Owner') throw new ApiError('The account owner cannot be removed');
    if (db.timeEntries.some((t) => t.memberId === m.id)) throw new ApiError(`${m.name} has time entries. Deactivate instead of deleting.`);
  },
});

export const members = {
  ...memberBase,
  // Permission history: a role change is what a person can do, so it is recorded like a permission change.
  update: (id: string, patch: Partial<Member>) => write((db) => {
    const m = find(db.members, id, 'Member');
    const before = m.role;
    Object.assign(m, patch);
    if (patch.role && patch.role !== before) log(db, `Changed ${m.name}'s role from ${before} to ${m.role}`);
    return m;
  }),
  invite: (data: Omit<Member, 'id' | 'status' | 'invitedAt'>) => write((db) => {
    const seats = db.account!.subscription.seats;
    if (db.members.length >= seats) throw new ApiError(`All ${seats} seats are used. Add seats in Subscription.`);
    if (db.members.some((m) => m.email.toLowerCase() === data.email.toLowerCase())) throw new ApiError('Someone with this email is already on the team', 'email');
    const m: Member = { ...data, id: uid('m-'), status: 'Invited', invitedAt: today() };
    db.members.push(m);
    log(db, `Invited ${m.name} as ${m.role}`);
    return m;
  }),
  resend: (id: string) => write((db) => { const m = find(db.members, id, 'Member'); m.invitedAt = today(); return m; }),
  activate: (id: string, password: string) => write((db) => {
    if (password.length < 8) throw new ApiError('Use at least 8 characters', 'password');
    const m = find(db.members, id, 'Member');
    if (db.members.some((x) => x.id !== id && x.email.toLowerCase() === m.email.toLowerCase())) throw new ApiError('This email already has a Breeze.Ai sign-in. Ask them to sign in with it instead.', 'email');
    m.status = 'Active';
    log(db, `${m.name} accepted the invitation`, undefined, m.name);
    return m;
  }),
};

export const teams = collection<Team>('teams', 'Team', {
  prefix: 't-', describe: (t) => t.name,
  beforeDelete: (db, t) => { db.members.forEach((m) => { if (m.teamId === t.id) m.teamId = null; }); },
});

export const commodities = {
  ...collection<Commodity>('commodities', 'Item', { prefix: 'c-', describe: (c) => c.name }),
  importRows: (rows: Omit<Commodity, 'id'>[], mode: 'merge' | 'replace') => write((db) => {
    if (mode === 'replace') db.commodities = [];
    let added = 0, updated = 0;
    for (const r of rows) {
      const ex = db.commodities.find((c) => c.name.toLowerCase() === r.name.toLowerCase() && c.unit === r.unit);
      if (ex) { Object.assign(ex, r); updated++; } else { db.commodities.push({ ...r, id: uid('c-') }); added++; }
    }
    log(db, `Imported price list: ${added} added, ${updated} updated`);
    return { added, updated };
  }),
};

export const clients = collection<Client>('clients', 'Client', {
  prefix: 'cl-', describe: (c) => c.name,
  beforeDelete: (db, c) => {
    if (db.projects.some((p) => p.clientId === c.id)) throw new ApiError(`${c.name} has projects. Remove those first.`);
    if (db.serviceSites.some((s) => s.clientId === c.id)) throw new ApiError(`${c.name} has service sites. Remove those first.`);
  },
});

export const projects = collection<Project>('projects', 'Project', {
  prefix: 'p-', describe: (p) => p.name,
  beforeDelete: (db, p) => { if (db.jobs.some((j) => j.projectId === p.id)) throw new ApiError(`${p.name} has a job. Projects with jobs can't be removed.`); },
});

/* ------------------------------------------------------------------ takeoffs */
export const takeoffs = {
  list: () => read((db) => db.takeoffs),
  get: (id: string) => read((db) => find(db.takeoffs, id, 'Takeoff')),
  upload: ({ aiEngine: _engine, revisionOf, revision, ...data }: { projectId: string; fileName: string; fileSizeMb: number; pages: number; aiEngine?: 'prebuilt' | 'custom'; revisionOf?: string; revision?: string }) => write((db) => {
    const t: Takeoff = { ...data, id: uid('to-'), status: 'Analyzing', progress: 0, detections: [], uploadedAt: new Date().toISOString() };
    if (revisionOf) {
      const base = find(db.takeoffs, revisionOf, 'Takeoff');
      if (base.projectId !== data.projectId) throw new ApiError('A revised drawing must be on the same project as the one it replaces');
      let n = 1;
      for (let cur: Takeoff | undefined = base; cur?.revisionOf && n < 50; n++) cur = db.takeoffs.find((x) => x.id === cur!.revisionOf);
      Object.assign(t, { revisionOf: base.id, revision: revision?.trim().slice(0, 40) || `Rev ${n}` });
      takeoffEvent(db, t, { kind: 'revision', text: `${t.revision} of ${base.fileName}` });
    }
    db.takeoffs.unshift(t);
    log(db, `Started AI takeoff on ${t.fileName} (${t.pages} pages)`, { type: 'takeoff', id: t.id });
    return t;
  }),
  updateDetection: (id: string, detId: string, patch: Partial<Detection> & { reason?: string }) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is already signed off');
    const { reason, ...p } = patch;
    const d = find(t.detections, detId, 'Item');
    const before = Object.fromEntries(Object.keys(p).map((k) => [k, (d as unknown as Record<string, unknown>)[k]]));
    Object.assign(d, p);
    const changed = Object.keys(p).filter((k) => JSON.stringify(before[k]) !== JSON.stringify((p as Record<string, unknown>)[k]));
    if (changed.length) takeoffEvent(db, t, { kind: changed.length === 1 && changed[0] === 'status' ? 'review' : 'edit', detId, text: `${d.name}: ${changed.map((k) => (k === 'qty' ? `quantity ${before.qty} → ${d.qty}` : k === 'status' ? `${before.status} → ${d.status}` : `${k} changed`)).join(', ')}`, before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, (p as Record<string, unknown>)[k]])), reason });
    return t;
  }),
  bulkStatus: (id: string, detIds: string[], status: Detection['status']) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    const hit = t.detections.filter((d) => detIds.includes(d.id) && d.status !== status);
    hit.forEach((d) => { d.status = status; });
    if (hit.length) takeoffEvent(db, t, { kind: 'review', text: `${status === 'approved' ? 'Approved' : status === 'rejected' ? 'Rejected' : 'Reopened'} ${hit.length} item${hit.length === 1 ? '' : 's'}`, after: { status, ids: hit.map((d) => d.id) } });
    return t;
  }),
  addDetection: (id: string, d: Omit<Detection, 'id' | 'aiQty' | 'confidence' | 'pages' | 'color'>) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    const added = { ...d, id: uid('d-'), aiQty: 0, confidence: 1, pages: [], color: '#94a3b8' };
    t.detections.push(added);
    takeoffEvent(db, t, { kind: 'add', detId: added.id, text: `Added ${added.qty} ${added.unit} ${added.name} by hand` });
    return t;
  }),
  /** What still needs a look before sign-off. */
  exceptions: (id: string) => read((db) => takeoffExceptions(find(db.takeoffs, id, 'Takeoff'), db.commodities)),
  /** Sign off the review and generate an estimate from the approved items and approved wire and conduit runs. */
  approve: (id: string, opts?: { reason?: string }) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.detections.some((d) => d.status === 'pending')) throw new ApiError('Approve or reject every item before signing off');
    const reason = opts?.reason?.trim();
    const blockers = takeoffExceptions(t, db.commodities).filter((x) => x.level === 'blocking');
    if (blockers.length && !reason) throw new ApiError(`Check these first, or give a reason to sign off anyway: ${blockers.map((b) => b.text).join(' ')}`);
    if (blockers.length) takeoffEvent(db, t, { kind: 'override', text: `Signed off with ${blockers.length} open check${blockers.length === 1 ? '' : 's'}`, before: blockers.map((b) => b.text), reason });
    const project = find(db.projects, t.projectId, 'Project');
    const client = db.clients.find((c) => c.id === project.clientId);
    t.status = 'Approved';
    t.approvedAt = new Date().toISOString();
    const calc = t.electrical?.approved;
    const dets = calc?.replaceAiLengths ? t.detections.filter((d) => !isAiLength(d)) : t.detections;
    const n = next(db, 'estimate');
    const e: Estimate = {
      id: uid('e-'), number: `EST-${n}`, projectId: t.projectId, takeoffId: t.id, title: `Takeoff: ${t.fileName}`, status: 'Draft',
      laborRate: client?.laborRate ?? db.account!.company.defaultLaborRate, markupPct: db.account!.company.defaultMarkupPct,
      taxPct: db.account!.company.defaultTaxPct, lines: [...linesFromDetections(dets, db.commodities), ...(calc ? linesFromCalc(calc.lines, db.commodities, () => uid('l-')) : [])], createdAt: today(),
      history: [{ at: new Date().toISOString(), by: actor(db), text: `Made from takeoff ${t.fileName}` }],
    };
    db.estimates.unshift(e);
    t.estimateId = e.id;
    takeoffEvent(db, t, { kind: 'signoff', text: `Signed off into ${e.number}` });
    log(db, `Signed off takeoff and generated ${e.number}`, { type: 'estimate', id: e.id });
    return e;
  }),
  /** The electrical chain: panels, circuits, device links, run edits and the approved wire and conduit. */
  saveElectrical: (id: string, data: ElectricalData) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is signed off. Its circuits are read-only.');
    let clean: ElectricalData;
    try { clean = cleanElectrical(data); } catch (e) { throw new ApiError(e instanceof Error ? e.message : 'Bad electrical data'); }
    const note = electricalChangeNotes(t.electrical, clean);
    t.electrical = clean;
    if (note) takeoffEvent(db, t, { kind: 'electrical', text: note.text, reason: note.reason });
    return t;
  }),
  /** Panel schedules the AI read. The browser-only build has no AI results, so none. */
  panelSchedules: async (_id: string): Promise<PanelScheduleIn[]> => [],
  remove: (id: string) => write((db) => { db.takeoffs = db.takeoffs.filter((t) => t.id !== id); return true; }),
  /** Run the AI on the same drawing again. Items added by hand are kept; the AI's own items are replaced when it finishes. */
  reanalyze: (id: string) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is already signed off');
    Object.assign(t, { status: 'Analyzing', progress: 0, uploadedAt: new Date().toISOString(), aiNotices: [], detections: t.detections.filter((d) => d.aiQty === 0) });
    log(db, `Restarted AI takeoff on ${t.fileName}`, { type: 'takeoff', id: t.id });
    return t;
  }),
  /** Stop the AI part way. Lines already on the review stay; with none the takeoff waits for a restart. */
  stopAi: (id: string) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is already signed off');
    if (t.status !== 'Analyzing') throw new ApiError('The AI isn\'t running on this takeoff');
    Object.assign(t, t.detections.length ? { status: 'Ready for review', progress: 100 } : { status: 'Uploaded', progress: 0 });
    log(db, `Stopped AI takeoff on ${t.fileName}`, { type: 'takeoff', id: t.id });
    return t;
  }),
  /** The browser-only build simulates the AI without a job queue. */
  aiJobs: async (_id: string): Promise<AiJobInfo[]> => [],
  /** Box one symbol and the AI finds every copy. Needs the AI service, so the browser-only build can't do it. */
  findSimilar: async (_id: string, _page: number, _bboxPt: number[], _name?: string): Promise<{ jobId: string }> => { throw new ApiError('Finding every copy needs the Breeze server'); },
  setHasFile: (id: string, hasFile: boolean) => write((db) => { find(db.takeoffs, id, 'Takeoff').hasFile = hasFile; return true; }),
  /** AI positions on the drawing. The browser-only build simulates the AI, so it has none; manual measurements are drawn from the takeoff itself. */
  marks: (id: string) => read((db): TakeoffMarks => { find(db.takeoffs, id, 'Takeoff'); return { sheets: [], marks: [], runs: [] }; }),
  saveMeasures: (id: string, measures: Measure[], scales: Record<number, number>) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is signed off. Measurements are locked.');
    // Marks added in the review change only through reviewMarks.
    t.measures = [...measures.filter((m) => !isReviewMeasure(m)), ...(t.measures ?? []).filter(isReviewMeasure)];
    t.scales = scales;
    return t;
  }),
  /** A reviewer marks a missed device, a new line, a legend symbol, or where a line or panel stands (see reviewMarks.ts). */
  reviewMarks: (id: string, body: unknown) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    let r;
    try { r = applyReviewMarks(t, cleanReviewMarks(body), actor(db), new Date().toISOString(), () => uid('d-')); }
    catch (e) { if (e instanceof ReviewMarkError) throw new ApiError(e.message); throw e; }
    const d = t.detections.find((x) => x.id === r.detId);
    takeoffEvent(db, t, { kind: 'edit', detId: r.detId, text: r.text, ...(d ? { after: { name: d.name, qty: d.qty, unit: d.unit } } : {}) });
    return { ...t, changedId: r.detId };
  }),
  /** Redlines are notes on the sheets, so they can be added after sign-off too. */
  saveRedlines: (id: string, redlines: Redline[]) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    try { t.redlines = cleanRedlines(redlines, actor(db)); } catch (e) { if (e instanceof RedlineError) throw new ApiError(e.message); throw e; }
    return t;
  }),
  saveBuilding: (id: string, building: BuildingData) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is signed off. The Building view is read-only.');
    t.building = building;
    return t;
  }),
  /** Turn manual measurements into review items: counts as EA, lengths as FT with waste. Re-sending updates the same items. */
  pushMeasures: (id: string) => write((db) => {
    const t = find(db.takeoffs, id, 'Takeoff');
    if (t.status === 'Approved') throw new ApiError('This takeoff is signed off');
    let n = 0;
    for (const m of t.measures ?? []) {
      if (isReviewMeasure(m)) continue;
      const qty = measureQty(m, t.scales ?? {});
      if (qty === null || qty <= 0) continue;
      const c = db.commodities.find((x) => x.id === m.commodityId);
      const pages = [...new Set(m.marks.map((k) => k.page))].sort((a, b) => a - b);
      const ex = t.detections.find((d) => d.id === m.detectionId);
      if (ex) Object.assign(ex, { qty, name: m.name, commodityId: m.commodityId, pages, unit: m.kind === 'count' ? 'EA' : 'FT' });
      else {
        const d: Detection = { id: uid('d-'), name: m.name, category: categoryFor(c?.category), qty, aiQty: 0, unit: m.kind === 'count' ? 'EA' : 'FT', confidence: 1, pages, status: 'approved', commodityId: m.commodityId, color: m.color };
        t.detections.push(d);
        m.detectionId = d.id;
      }
      n++;
    }
    if (!n) throw new ApiError('Nothing to send yet. Lengths need a scale on their page.');
    if (t.status === 'Uploaded' || t.status === 'Analyzing') { t.status = 'Ready for review'; t.progress = 100; }
    log(db, `Added ${n} measured item${n === 1 ? '' : 's'} to the ${t.fileName} takeoff`, { type: 'takeoff', id });
    return n;
  }),
};

const categoryFor = (cat?: string): Detection['category'] =>
  (({ Conductors: 'Wire', Conduit: 'Conduit & Fittings', Fittings: 'Conduit & Fittings', Grounding: 'Grounding', Devices: 'Devices', Lighting: 'Devices', Breakers: 'Equipment', Panels: 'Equipment', Equipment: 'Equipment' } as Record<string, Detection['category']>)[cat ?? ''] ?? 'Other');

/** Quantity of a manual measurement: marks for a count, feet plus waste for a length (null if a page has no scale). */
export function measureQty(m: Measure, scales: Record<number, number>): number | null {
  if (m.kind === 'count') return m.marks.reduce((a, k) => a + k.points.length, 0);
  let ft = 0;
  for (const k of m.marks) {
    // Building view runs carry their true 3D length; sheet runs need the page's scale.
    if (typeof k.lenFt === 'number') { ft += k.lenFt; continue; }
    const s = scales[k.page];
    if (!s) return null;
    for (let i = 1; i < k.points.length; i++) ft += Math.hypot(k.points[i][0] - k.points[i - 1][0], k.points[i][1] - k.points[i - 1][1]) / s;
  }
  ft += (m.dropFt ?? 0) * m.marks.length;
  return Math.ceil(ft * (1 + m.wastePct / 100));
}

/* ------------------------------------------------------------------ estimates */
export const estimates = {
  list: () => read((db) => db.estimates),
  get: (id: string) => read((db) => find(db.estimates, id, 'Estimate')),
  create: (data: Pick<Estimate, 'projectId' | 'title'>) => write((db) => {
    const p = find(db.projects, data.projectId, 'Project');
    const client = db.clients.find((c) => c.id === p.clientId);
    const n = next(db, 'estimate');
    const e: Estimate = {
      id: uid('e-'), number: `EST-${n}`, takeoffId: null, status: 'Draft', lines: [], createdAt: today(), ...data,
      laborRate: client?.laborRate ?? db.account!.company.defaultLaborRate, markupPct: db.account!.company.defaultMarkupPct, taxPct: db.account!.company.defaultTaxPct,
    };
    db.estimates.unshift(e);
    log(db, `Created ${e.number}`, { type: 'estimate', id: e.id });
    return e;
  }),
  update: (id: string, patch: Partial<Estimate>) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if (e.jobId && (patch.lines || patch.adjustments !== undefined)) throw new ApiError('This estimate is on a job. Use a change order for new scope.');
    const { versions: _v, history: _h, ...p } = patch;
    const notes: string[] = [];
    try {
      if (p.lines) { const r = applyLineOverrides(e.lines, p.lines, actor(db)); p.lines = r.lines; notes.push(...r.notes); }
      if (p.adjustments !== undefined) { const a = cleanAdjustments(p.adjustments); notes.push(...adjustmentNotes(e.adjustments, a)); p.adjustments = a; }
    } catch (err) { throw new ApiError(err instanceof Error ? err.message : 'Bad estimate'); }
    Object.assign(e, p);
    if (notes.length) e.history = [...(e.history ?? []), ...notes.map((text) => ({ at: new Date().toISOString(), by: actor(db), text }))].slice(-500);
    return e;
  }),
  /** Save a copy of the estimate as it stands, to compare or go back to later. */
  saveVersion: (id: string, label: string) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if ((e.versions?.length ?? 0) >= 100) throw new ApiError('This estimate already has 100 saved versions');
    e.versions = [...(e.versions ?? []), versionOf(e, label, actor(db), uid('v-'))];
    e.history = [...(e.history ?? []), { at: new Date().toISOString(), by: actor(db), text: `Saved version ${e.versions.length}: ${e.versions[e.versions.length - 1].label}` }];
    return e;
  }),
  /** Go back to a saved version. What's there now is saved as a version first. */
  restoreVersion: (id: string, versionId: string) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if (e.jobId) throw new ApiError('This estimate is on a job. Use a change order for new scope.');
    const v = e.versions?.find((x) => x.id === versionId);
    if (!v) throw new ApiError('Version not found');
    e.versions = [...(e.versions ?? []), versionOf(e, `Before going back to version ${v.no}`, actor(db), uid('v-'))];
    Object.assign(e, { lines: structuredClone(v.lines), laborRate: v.laborRate, markupPct: v.markupPct, taxPct: v.taxPct, adjustments: v.adjustments ?? {} });
    e.history = [...(e.history ?? []), { at: new Date().toISOString(), by: actor(db), text: `Went back to version ${v.no} (${v.label})` }];
    return e;
  }),
  setStatus: (id: string, status: Estimate['status']) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if (status === 'Sent' && e.status !== 'Sent') e.versions = [...(e.versions ?? []), versionOf(e, 'Sent to the client', actor(db), uid('v-'))];
    e.status = status;
    if (status === 'Sent') e.sentAt = today();
    if (status === 'Draft') e.outcome = undefined;
    log(db, `${e.number} marked ${status.toLowerCase()}`, { type: 'estimate', id });
    return e;
  }),
  /** Record the bid result. Won approves the estimate; lost keeps the reason for win/loss reporting. */
  setOutcome: (id: string, won: boolean, reason?: LostReason, note?: string) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if (!won && !reason) throw new ApiError('Pick a reason so win/loss reports stay useful', 'reason');
    if (won) e.versions = [...(e.versions ?? []), versionOf(e, 'Approved by the client', actor(db), uid('v-'))];
    e.status = won ? 'Approved' : 'Declined';
    e.outcome = { at: today(), reason: won ? undefined : reason, note };
    log(db, won ? `Won ${e.number}` : `Lost ${e.number} (${reason})`, { type: 'estimate', id });
    return e;
  }),
  duplicate: (id: string) => write((db) => {
    const src = find(db.estimates, id, 'Estimate');
    const n = next(db, 'estimate');
    const e: Estimate = { ...structuredClone(src), id: uid('e-'), number: `EST-${n}`, status: 'Draft', createdAt: today(), jobId: undefined, sentAt: undefined, outcome: undefined, versions: [], history: [], title: src.title + ' (copy)' };
    db.estimates.unshift(e);
    return e;
  }),
  remove: (id: string) => write((db) => {
    const e = find(db.estimates, id, 'Estimate');
    if (e.jobId) throw new ApiError('This estimate is on a job and cannot be deleted');
    db.estimates = db.estimates.filter((x) => x.id !== id);
    db.takeoffs.forEach((t) => { if (t.estimateId === id) t.estimateId = undefined; });
    return true;
  }),
};

/* ------------------------------------------------------------------ jobs & tasks */
export const jobs = {
  list: () => read((db) => db.jobs),
  get: (id: string) => read((db) => find(db.jobs, id, 'Job')),
  create: (data: Omit<Job, 'id' | 'number' | 'createdAt' | 'status' | 'geofence'>) => write((db) => {
    if (data.endDate < data.startDate) throw new ApiError('End date must be after the start date', 'endDate');
    const n = next(db, 'job');
    const j: Job = { ...data, id: uid('j-'), number: `JOB-${String(n).padStart(3, '0')}`, status: 'Scheduled', createdAt: today(), geofence: { lat: 39.96, lng: -82.99, radiusFt: 500 } };
    db.jobs.unshift(j);
    for (const eid of data.estimateIds) {
      const e = db.estimates.find((x) => x.id === eid);
      if (e) { e.jobId = j.id; e.status = 'Approved'; }
    }
    const p = db.projects.find((x) => x.id === data.projectId);
    if (p && p.status === 'Bidding') p.status = 'Active';
    log(db, `Created job ${j.number} ${j.name}`, { type: 'job', id: j.id });
    return j;
  }),
  update: (id: string, patch: Partial<Job>) => write((db) => {
    const j = find(db.jobs, id, 'Job');
    const before = j.status;
    const prevMemberIds = j.memberIds;
    Object.assign(j, patch);
    if (j.endDate < j.startDate) throw new ApiError('End date must be after the start date', 'endDate');
    if (patch.status && patch.status !== before) log(db, `${j.number} moved to ${patch.status}`, { type: 'job', id });
    // Someone taken off the crew keeps their history, but open tasks still pointing at them move to
    // whoever's left so the job doesn't quietly keep depending on someone no longer on it.
    if (patch.memberIds) {
      const removed = prevMemberIds.filter((m) => !patch.memberIds!.includes(m));
      if (removed.length) {
        const crew = db.members.filter((m) => patch.memberIds!.includes(m.id));
        const newForeman = crew.find((m) => m.role === 'Foreman')?.id ?? null;
        const fallback = newForeman ?? patch.memberIds[0] ?? null;
        const openTasks = db.tasks.filter((t) => t.jobId === id && t.status !== 'Done' && (removed.includes(t.assigneeId ?? '') || removed.includes(t.foremanId ?? '')));
        for (const t of openTasks) {
          if (t.assigneeId && removed.includes(t.assigneeId)) t.assigneeId = fallback;
          if (t.foremanId && removed.includes(t.foremanId)) t.foremanId = newForeman;
        }
        if (openTasks.length) log(db, `${j.number}: moved ${openTasks.length} open task${openTasks.length === 1 ? '' : 's'} off the crew change`, { type: 'job', id });
      }
    }
    return j;
  }),
  /** Switch a job to AIA progress billing. With no lines given, the SOV is built from the job's estimates. */
  setupSOV: (id: string, retainagePct: number, lines?: Omit<SOVLine, 'id'>[]) => write((db) => {
    const j = find(db.jobs, id, 'Job');
    if (db.payApps.some((p) => p.jobId === id && p.status !== 'Draft')) {
      if (lines) throw new ApiError('A pay application was already submitted. The schedule of values is locked; use change orders.');
    }
    if (retainagePct < 0 || retainagePct > 20) throw new ApiError('Retainage is usually 0–10%, and no more than 20%', 'retainagePct');
    const ests = db.estimates.filter((e) => j.estimateIds.includes(e.id));
    const rows = lines ?? (j.sov?.length ? j.sov : sovFromEstimates(ests));
    j.billing = 'payapp';
    j.retainagePct = retainagePct;
    j.sov = rows.map((l, i) => ({ ...l, id: 'id' in l ? (l as SOVLine).id : uid('sov-'), item: l.item || String(i + 1), scheduledValue: round2(l.scheduledValue) }));
    log(db, `Set up the schedule of values on ${j.number} (${j.sov.length} lines, ${retainagePct}% retainage)`, { type: 'job', id });
    return j;
  }),
};

export const tasks = {
  list: () => read((db) => db.tasks),
  create: (data: Omit<Task, 'id' | 'createdAt'>) => write((db) => {
    const t: Task = { ...data, id: uid('tk-'), createdAt: today() };
    db.tasks.push(t);
    const who = db.members.find((m) => m.id === t.assigneeId);
    const job = db.jobs.find((j) => j.id === t.jobId);
    log(db, `Assigned "${t.title}" to ${who?.name ?? 'nobody'} on ${job?.name}`, { type: 'task', id: t.id });
    return t;
  }),
  update: (id: string, patch: Partial<Task>) => write((db) => {
    const t = find(db.tasks, id, 'Task');
    const before = t.status;
    const was = { startDate: t.startDate, dueDate: t.dueDate, assigneeId: t.assigneeId, foremanId: t.foremanId };
    Object.assign(t, patch);
    // Schedule history: every date and crew change on a task is recorded.
    const moves = scheduleChanges(was, t, db.members);
    if (moves.length) log(db, `"${t.title}" ${moves.join('; ')}`, { type: 'task', id });
    if (patch.status && patch.status !== before) {
      log(db, `"${t.title}" moved to ${patch.status}`, { type: 'task', id });
      const job = db.jobs.find((j) => j.id === t.jobId);
      if (job && job.status === 'Scheduled' && patch.status !== 'To do') job.status = 'In Progress';
    }
    return t;
  }),
  remove: (id: string) => write((db) => {
    if (db.timeEntries.some((t) => t.taskId === id)) throw new ApiError('This task has logged time and cannot be deleted');
    db.tasks = db.tasks.filter((t) => t.id !== id);
    return true;
  }),
};

/* ------------------------------------------------------------------ change orders */
export const changeOrders = {
  list: () => read((db) => db.changeOrders),
  get: (id: string) => read((db) => find(db.changeOrders, id, 'Change order')),
  create: (data: Omit<ChangeOrder, 'id' | 'number' | 'createdAt' | 'history' | 'status'>, submit: boolean) => write((db) => {
    const n = next(db, 'co');
    const co: ChangeOrder = { ...data, id: uid('co-'), number: `CO-${String(n).padStart(3, '0')}`, status: submit ? 'Submitted' : 'Draft', createdAt: today(), history: [hist(db, 'Change order created')] };
    if (submit) co.history.unshift(hist(db, 'Submitted for client approval'));
    db.changeOrders.unshift(co);
    log(db, `${submit ? 'Submitted' : 'Drafted'} ${co.number}: ${co.title}`, { type: 'co', id: co.id });
    return co;
  }),
  update: (id: string, patch: Partial<ChangeOrder>) => write((db) => {
    const co = find(db.changeOrders, id, 'Change order');
    if (co.status === 'Approved') throw new ApiError('Approved change orders are locked');
    Object.assign(co, patch);
    co.history.unshift(hist(db, 'Change order edited'));
    return co;
  }),
  setStatus: (id: string, status: ChangeOrder['status'], note?: string) => write((db) => {
    const co = find(db.changeOrders, id, 'Change order');
    const verb = { Draft: 'Returned to draft', Submitted: 'Submitted for client approval', Approved: 'Approved', Rejected: 'Rejected' }[status];
    co.status = status;
    co.history.unshift(hist(db, note ? `${verb}: ${note}` : verb));
    log(db, `${verb} ${co.number}`, { type: 'co', id });
    return co;
  }),
};

/* ------------------------------------------------------------------ time */
const checkTime = (db: Database, e: Pick<TimeEntry, 'memberId' | 'date' | 'start' | 'end' | 'breakMin'> & { id?: string }) => {
  try { checkEntry(e); assertNoOverlap(db.timeEntries, e); } catch (err) { if (err instanceof TimeRuleError) throw new ApiError(err.message); throw err; }
};
const waitingOn = (db: Database, t: TimeEntry) => {
  const job = db.jobs.find((j) => j.id === t.jobId);
  const who = job ? approversFor(job, db.members, t.memberId) : { members: [], office: true };
  return `${who.members.map((m) => m.name).join(', ') || 'the office'}${who.office ? ' (no foreman on this job)' : ''}`;
};
export const time = {
  list: () => read((db) => db.timeEntries),
  get: (id: string) => read((db) => find(db.timeEntries, id, 'Time entry')),
  create: (data: Omit<TimeEntry, 'id' | 'number' | 'history'>) => write((db) => {
    checkTime(db, { ...data, breakMin: data.breakMin ?? 0 });
    const n = next(db, 'time');
    const t: TimeEntry = { ...data, id: uid('te-'), number: n, history: [hist(db, data.source === 'Web' ? 'Time entry logged' : 'Time entry logged from the Field App')] };
    if (t.status === 'Submitted') t.history.unshift(hist(db, 'Submitted for approval'));
    db.timeEntries.unshift(t);
    const m = db.members.find((x) => x.id === t.memberId);
    log(db, `Time logged for ${m?.name} on ${db.jobs.find((j) => j.id === t.jobId)?.name}`, { type: 'time', id: t.id });
    if (t.status === 'Submitted') log(db, `Time entry #${t.number} submitted, waiting on ${waitingOn(db, t)}`, { type: 'time', id: t.id });
    return t;
  }),
  update: (id: string, patch: Partial<TimeEntry>) => write((db) => {
    const t = find(db.timeEntries, id, 'Time entry');
    if (t.status === 'Approved') throw new ApiError('Approved time is locked');
    const { changeRequest: _cr, history: _h, number: _n, id: _i, ...p } = patch;
    checkTime(db, { ...t, ...p, id: t.id });
    const was = `${t.date} ${t.start}–${t.end}, ${t.breakMin} min break`;
    const wasStatus = t.status;
    Object.assign(t, p);
    const now = `${t.date} ${t.start}–${t.end}, ${t.breakMin} min break`;
    t.history.unshift(hist(db, now !== was ? `Time entry edited: was ${was}, now ${now}` : 'Time entry edited'));
    if (t.status === 'Submitted' && wasStatus !== 'Submitted') log(db, `Time entry #${t.number} submitted, waiting on ${waitingOn(db, t)}`, { type: 'time', id: t.id });
    return t;
  }),
  /** A worker asks to change time that's already submitted or approved. The original stays until someone decides. */
  requestChange: (id: string, body: { start?: string; end?: string; breakMin?: number; jobId?: string; reason: string }) => write((db) => {
    const t = find(db.timeEntries, id, 'Time entry');
    if (t.status === 'Draft' || t.status === 'Rejected') throw new ApiError('This time can still be edited directly');
    let req;
    try { req = cleanChangeRequest(body, t, actor(db)); } catch (err) { if (err instanceof TimeRuleError) throw new ApiError(err.message); throw err; }
    find(db.jobs, req.jobId, 'Job');
    checkTime(db, { id: t.id, memberId: t.memberId, date: t.date, start: req.start, end: req.end, breakMin: req.breakMin });
    t.changeRequest = req;
    t.history.unshift(hist(db, `Asked to change to ${req.start}–${req.end}, ${req.breakMin} min break: ${req.reason}`));
    log(db, `${actor(db)} asked to change time entry #${t.number}: ${req.reason}. Waiting on ${waitingOn(db, t)}`, { type: 'time', id: t.id });
    return t;
  }),
  /** Approve or turn down a change request. Approving applies it and keeps the old times in the history. */
  decideChange: (id: string, approve: boolean, note?: string) => write((db) => {
    const t = find(db.timeEntries, id, 'Time entry');
    const req = t.changeRequest;
    if (!req) throw new ApiError('There is no change request on this entry');
    const n = note ? `: ${String(note).slice(0, 500)}` : '';
    if (approve) {
      checkTime(db, { id: t.id, memberId: t.memberId, date: t.date, start: req.start, end: req.end, breakMin: req.breakMin });
      t.history.unshift(hist(db, `Change approved (asked by ${req.by}: ${req.reason}). Was ${t.start}–${t.end}, ${t.breakMin} min break${req.jobId !== t.jobId ? ', on another job' : ''}; now ${req.start}–${req.end}, ${req.breakMin} min break${n}`));
      Object.assign(t, { start: req.start, end: req.end, breakMin: req.breakMin, jobId: req.jobId });
    } else t.history.unshift(hist(db, `Change turned down${n}`));
    t.changeRequest = null;
    log(db, `${approve ? 'Approved' : 'Turned down'} the change to time entry #${t.number}${n}`, { type: 'time', id: t.id });
    return t;
  }),
  /** Approved time for payroll: regular and overtime hours per person per week, by job, with a CSV. */
  payroll: (from: string, to: string) => read((db) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '') || from > to) throw new ApiError('Pick a date range');
    const r = payrollOf(db.timeEntries, db.members, from, to);
    return { rows: r.rows, notReady: r.notReady.map((e) => ({ id: e.id, number: e.number, memberId: e.memberId, date: e.date, status: e.status })), overlaps: r.overlaps.map((e) => e.id), csv: payrollCsv(r.rows, db.jobs) };
  }),
  setStatus: (ids: string[], status: TimeEntry['status'], note?: string) => write((db) => {
    for (const id of ids) {
      const t = find(db.timeEntries, id, 'Time entry');
      t.status = status;
      t.history.unshift(hist(db, `${status === 'Submitted' ? 'Submitted for approval' : status}${note ? `: ${note}` : ''}`));
    }
    log(db, `${status} ${ids.length} time entr${ids.length === 1 ? 'y' : 'ies'}`);
    return true;
  }),
  remove: (id: string) => write((db) => {
    const t = find(db.timeEntries, id, 'Time entry');
    if (t.status === 'Approved') throw new ApiError('Approved time cannot be deleted');
    db.timeEntries = db.timeEntries.filter((x) => x.id !== id);
    return true;
  }),
};

/* ------------------------------------------------------------------ clock-ins (who is on site right now) */
export type ClockInStart = {
  memberId?: string; jobId: string; taskId?: string | null; at?: string; location?: { lat: number; lng: number; accuracyFt?: number | null } | null;
  /** 'Auto' when the phone checked them in on arriving inside the fence. */
  source?: ClockSource;
  /** Why they came here, when they switched from another job. */
  reason?: string | null;
};
export type ClockInEnd = { memberId?: string; at?: string; source?: ClockSource; reason?: string | null; nextJobId?: string | null };
const cleanReason = (r: unknown) => (typeof r === 'string' && r.trim() ? r.trim().slice(0, 200) : null);
const addAlert = (db: Database, memberId: string, d: AlertDraft | null, at: string) => {
  if (!d) return;
  db.crewAlerts = [{ id: uid('ca-'), at, memberId, ...d }, ...(db.crewAlerts ?? [])].slice(0, 300);
};
/** Close any check-in this person left open, and tell the office if it was a switch or automatic. */
const closeOpen = (db: Database, member: Member, at: string, how: { source: ClockSource; reason: string | null; nextJobId: string | null }, alert = true) => {
  const open = db.clockIns.filter((c) => c.memberId === member.id && !c.endedAt);
  for (const c of open) {
    c.endedAt = at < c.at ? c.at : at;
    c.endSource = how.source;
    c.endReason = how.reason;
    c.nextJobId = how.nextJobId && how.nextJobId !== c.jobId ? how.nextJobId : null;
    if (alert) addAlert(db, member.id, alertOnEnd(db, member, c), c.endedAt);
  }
  return open;
};
export const clockIns = {
  list: () => read((db) => db.clockIns),
  /** The Field App checked someone in. Any check-in they left open is closed first (a switch, if it was another job). */
  start: (data: ClockInStart) => write((db) => {
    const memberId = data.memberId ?? currentMember(db)?.id;
    const member = db.members.find((m) => m.id === memberId);
    if (!member) throw new ApiError('Who is checking in?');
    const job = find(db.jobs, data.jobId, 'Job');
    const at = phoneTime(data.at);
    const source: ClockSource = data.source === 'Auto' ? 'Auto' : 'Manual';
    const reason = cleanReason(data.reason);
    const before = todaysJob(db, member.id, at);
    // Checking in somewhere else closes the open check-in; the arrival alert below covers the move.
    closeOpen(db, member, at, { source, reason, nextJobId: job.id }, false);
    const loc = data.location;
    const dist = loc ? distanceFt(loc, job.geofence) : null;
    const c: ClockIn = { id: uid('ci-'), memberId: member.id, jobId: job.id, taskId: data.taskId ?? null, at, endedAt: null, source, reason, endSource: null, endReason: null, nextJobId: null,
      location: loc && dist !== null ? { lat: loc.lat, lng: loc.lng, accuracyFt: loc.accuracyFt ?? null, distanceFt: dist, inside: dist <= job.geofence.radiusFt } : null };
    db.clockIns.unshift(c);
    addAlert(db, member.id, alertOnStart(db, member, c, before), at);
    log(db, `${member.name} checked in at ${job.name}${source === 'Auto' ? ' (automatic)' : ''}${c.location && !c.location.inside ? ' (outside the fence)' : ''}`, { type: 'job', id: job.id });
    return c;
  }),
  /** Checked out, from the Field App (by hand or on leaving the fence), or closed by the office when someone forgot. */
  end: (data: ClockInEnd = {}) => write((db) => {
    const me = currentMember(db);
    const memberId = data.memberId ?? me?.id;
    const member = db.members.find((m) => m.id === memberId);
    if (!member) return 0;
    // The Field App always says how it checked out; a call without that, for someone else, is the office closing it.
    const office = !data.source && !!me && me.id !== member.id;
    const open = closeOpen(db, member, phoneTime(data.at), { source: office ? 'Office' : data.source === 'Auto' ? 'Auto' : 'Manual', reason: cleanReason(data.reason), nextJobId: data.nextJobId ?? null });
    const why = cleanReason(data.reason);
    if (office || why === SIGNED_OUT_REASON) for (const c of open) {
      const h = checkInHours(c.at, c.endedAt!);
      if (!h || overlapping(db.timeEntries, { memberId: member.id, ...h }).length) continue;
      const by = office ? `Checked out by ${actor(db)}` : SIGNED_OUT_REASON;
      db.timeEntries.unshift({ id: uid('te-'), number: next(db, 'time'), memberId: member.id, jobId: c.jobId, taskId: c.taskId ?? null, date: h.date, start: h.start, end: h.end, breakMin: 0, billable: true,
        description: [db.tasks.find((t) => t.id === c.taskId)?.title ?? db.jobs.find((j) => j.id === c.jobId)?.name ?? 'Field work', by, h.note].filter(Boolean).join(' · '),
        source: c.source === 'Auto' ? 'Mobile app (auto)' : 'Mobile app (geofenced)', status: h.draft ? 'Draft' : 'Submitted', history: [hist(db, `Time entry made from the check-in: ${by}`)] });
    }
    if (open.length) log(db, `${member.name} checked out${office ? ` by ${actor(db)}` : data.source === 'Auto' ? ' (left the site)' : ''}`, { type: 'job', id: open[0].jobId });
    return open.length;
  }),
};

/** The job this person last worked today before `at`, if any. */
function todaysJob(db: Database, memberId: string, at: string) {
  const dayStart = new Date(at); dayStart.setHours(0, 0, 0, 0);
  const prior = db.clockIns.filter((c) => c.memberId === memberId && Date.parse(c.endedAt ?? at) >= dayStart.getTime() && c.at <= at).sort((a, b) => b.at.localeCompare(a.at));
  return prior[0]?.jobId ?? null;
}

/** What managers are told about the crew: switches between jobs, automatic check-outs, check-ins off the schedule. */
export const crewAlerts = {
  list: () => read((db) => db.crewAlerts ?? []),
};
/** Phone notifications for the Admin app. Sample data has nowhere to send them, so this just accepts the phone. */
export const pushTokens = {
  register: (_d: { token: string; platform: string }) => write(() => true),
};

/* ------------------------------------------------------------------ online payments */
/** The company's own Stripe account, which clients pay invoices into. `connected`: it can take payments now. */
/** available: clients can pay invoices online. cards: Breeze plans are paid on Stripe's page. */
export interface OnlinePayStatus { available: boolean; cards: boolean; started: boolean; connected: boolean; payouts: boolean; connectedAt: string | null }
export const onlinePay = {
  status: () => read((): OnlinePayStatus => ({ available: false, cards: false, started: false, connected: false, payouts: false, connectedAt: null })),
  start: () => write((): { url: string } => { throw new ApiError('Online payments are available once Breeze runs on a server'); }),
  stop: () => write(() => true),
};

/* ------------------------------------------------------------------ invoices */
export const invoices = {
  list: () => read((db) => db.invoices),
  get: (id: string) => read((db) => find(db.invoices, id, 'Invoice')),
  create: (data: Omit<Invoice, 'id' | 'number'>, coIds: string[] = []) => write((db) => {
    if (!data.lines.length) throw new ApiError('Add at least one line');
    const n = next(db, 'invoice');
    const inv: Invoice = { ...data, id: uid('i-'), number: `INV-${n}` };
    db.invoices.unshift(inv);
    coIds.forEach((id) => { const co = db.changeOrders.find((c) => c.id === id); if (co) co.invoiceId = inv.id; });
    log(db, `${data.status === 'Sent' ? 'Sent' : 'Drafted'} ${inv.number} to ${db.clients.find((c) => c.id === inv.clientId)?.name}`, { type: 'invoice', id: inv.id });
    return inv;
  }),
  /** Records money received. A part payment leaves a balance; the payment that clears it marks the invoice paid. */
  addPayment: (id: string, p: PaymentInput) => write((db) => {
    const inv = find(db.invoices, id, 'Invoice');
    if (inv.status !== 'Sent') throw new ApiError(inv.status === 'Paid' ? 'This invoice is already paid' : 'Send the invoice before recording a payment');
    const amount = Math.round(Number(p.amount) * 100) / 100;
    const balance = Math.round((invoiceTotals(inv).total - (inv.amountPaid ?? 0)) * 100) / 100;
    if (!(amount > 0)) throw new ApiError('Enter the amount received', 'amount');
    if (amount > balance + 0.005) throw new ApiError(`That is more than the ${balance.toFixed(2)} still owed`, 'amount');
    const pay = { id: uid('pay-'), amount, method: p.method ?? 'Check', reference: p.reference ?? '', receivedAt: p.receivedAt ?? today() };
    inv.payments = [pay, ...(inv.payments ?? [])];
    inv.amountPaid = Math.round(((inv.amountPaid ?? 0) + amount) * 100) / 100;
    if (balance - amount < 0.005) { inv.status = 'Paid'; inv.paidAt = pay.receivedAt; }
    log(db, `Payment of $${amount.toFixed(2)} received on ${inv.number}`, { type: 'invoice', id });
    return inv;
  }),
  payments: (id: string) => read((db) => find(db.invoices, id, 'Invoice').payments ?? []),
  /** Online payment needs the server: there is no link in the browser demo. */
  payLink: (_id: string) => read((): { url: string | null } => ({ url: null })),
  setStatus: (id: string, status: Invoice['status']) => write((db) => {
    const inv = find(db.invoices, id, 'Invoice');
    inv.status = status;
    if (status === 'Paid') { inv.paidAt = today(); inv.amountPaid = invoiceTotals(inv).total; }
    if (status === 'Sent') { inv.amountPaid = 0; inv.payments = []; }
    if (status === 'Void') releaseServiceCalls(db, inv.id, inv.number);
    log(db, `${inv.number} marked ${status.toLowerCase()}`, { type: 'invoice', id });
    return inv;
  }),
  /** Emails the invoice to the client and marks it sent. This preview has no email, so it only marks it sent. */
  send: (id: string, to?: string, _message?: string): Promise<Invoice & SendResult> => write((db) => {
    const inv = find(db.invoices, id, 'Invoice');
    if (inv.status === 'Void') throw new ApiError('This invoice is void');
    const email = (to ?? db.clients.find((c) => c.id === inv.clientId)?.email ?? '').trim();
    if (!email.includes('@')) throw new ApiError('Add an email for this client first', 'to');
    if (inv.status === 'Draft') inv.status = 'Sent';
    log(db, `${inv.number} marked sent to ${email}`, { type: 'invoice', id });
    return { ...inv, emailed: false, to: email, link: null };
  }),
};

/** What sending a document to the client did. `emailed` is false when email isn't set up yet: send `link` by hand. */
export interface SendResult { emailed: boolean; to: string; link: string | null }


/* ------------------------------------------------------------------ assemblies */
export const assemblies = collection<Assembly>('assemblies', 'Assembly', {
  prefix: 'as-', describe: (a) => a.name,
  beforeDelete: (db, a) => { if (db.estimates.some((e) => !e.jobId && e.lines.some((l) => l.assemblyId === a.id))) throw new ApiError(`${a.name} is used on an open estimate. Remove those lines first.`); },
});

/* ------------------------------------------------------------------ pay applications (AIA G702/G703) */
const sovIds = (db: Database, jobId: string) => new Set(jobSOV(db, find(db.jobs, jobId, 'Job')).map((l) => l.id));
function checkPayApp(db: Database, p: PayApp) {
  const job = find(db.jobs, p.jobId, 'Job');
  const m = payAppMath(db, job, p);
  const over = m.rows.find((r) => r.completed > r.line.scheduledValue + 0.005);
  if (over) throw new ApiError(`${over.line.description} would be billed past 100% of its scheduled value`);
  if (m.rows.some((r) => r.thisPeriod < -0.005 && r.completed < -0.005)) throw new ApiError('A line cannot go below zero completed');
}
export const payApps = {
  list: () => read((db) => db.payApps),
  get: (id: string) => read((db) => find(db.payApps, id, 'Pay application')),
  create: (jobId: string) => write((db) => {
    const job = find(db.jobs, jobId, 'Job');
    if (job.billing !== 'payapp' || !job.sov?.length) throw new ApiError('Set up the schedule of values first');
    if (db.payApps.some((p) => p.jobId === jobId && p.status === 'Draft')) throw new ApiError('This job already has a draft pay application. Finish that one first.');
    const project = find(db.projects, job.projectId, 'Project');
    const prev = db.payApps.filter((p) => p.jobId === jobId).sort((a, b) => b.appNo - a.appNo)[0];
    const appNo = (prev?.appNo ?? 0) + 1;
    next(db, 'payapp');
    const t = today();
    const end = new Date(); end.setMonth(end.getMonth() + 1, 0);
    const p: PayApp = {
      id: uid('pa-'), number: `PA-${job.number.replace('JOB-', '')}-${String(appNo).padStart(2, '0')}`, appNo, jobId, clientId: project.clientId,
      periodTo: `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`,
      issueDate: t, dueDate: addDays(t, 30), status: 'Draft', lines: [], retainagePct: job.retainagePct ?? 10, releaseRetainage: false, notes: '',
      history: [hist(db, 'Draft started')],
    };
    db.payApps.push(p);
    log(db, `Started pay application ${p.number}`, { type: 'payapp', id: p.id });
    return p;
  }),
  update: (id: string, patch: Partial<Pick<PayApp, 'lines' | 'periodTo' | 'issueDate' | 'dueDate' | 'notes' | 'retainagePct' | 'releaseRetainage'>>) => write((db) => {
    const p = find(db.payApps, id, 'Pay application');
    if (p.status !== 'Draft') throw new ApiError('Submitted pay applications are locked');
    if (patch.lines) {
      const ids = sovIds(db, p.jobId);
      patch.lines = patch.lines.filter((l) => ids.has(l.sovId) && Math.abs(l.thisPeriod) > 0.004).map((l) => ({ ...l, thisPeriod: round2(l.thisPeriod) }));
    }
    Object.assign(p, patch);
    checkPayApp(db, p);
    return p;
  }),
  setStatus: (id: string, status: 'Submitted' | 'Paid' | 'Draft') => write((db) => {
    const p = find(db.payApps, id, 'Pay application');
    const job = find(db.jobs, p.jobId, 'Job');
    if (status === 'Submitted') {
      if (p.status !== 'Draft') throw new ApiError('Only a draft can be submitted');
      if (!p.lines.length && !p.releaseRetainage) throw new ApiError('Enter work completed this period before submitting');
      checkPayApp(db, p);
    }
    if (status === 'Draft' && p.status === 'Paid') throw new ApiError('A paid application cannot be reopened');
    if (status === 'Draft' && db.payApps.some((x) => x.jobId === p.jobId && x.appNo > p.appNo)) throw new ApiError('A later application exists. Only the latest one can be reopened.');
    p.status = status;
    const due = payAppMath(db, job, p).currentDue;
    if (status === 'Paid') p.paidAt = today();
    const verb = { Submitted: `Submitted to the client, ${fmtMoney(due)} due`, Paid: `Payment received (${fmtMoney(due)})`, Draft: 'Reopened as a draft' }[status];
    p.history.unshift(hist(db, verb));
    log(db, `${p.number}: ${verb}`, { type: 'payapp', id });
    return p;
  }),
  /** Submits a draft and emails the G702/G703 to the client. This preview has no email, so it only submits it. */
  send: async (id: string, to?: string, _message?: string): Promise<PayApp & SendResult> => {
    const db = loadDb();
    const p0 = find(db.payApps, id, 'Pay application');
    const email = (to ?? db.clients.find((c) => c.id === p0.clientId)?.email ?? '').trim();
    if (!email.includes('@')) throw new ApiError('Add an email for this client first', 'to');
    if (p0.status === 'Draft') await payApps.setStatus(id, 'Submitted');
    const p = await write((d) => { const x = find(d.payApps, id, 'Pay application'); x.history.unshift(hist(d, `Marked sent to ${email}`)); return x; });
    return { ...p, emailed: false, to: email, link: null };
  },
  remove: (id: string) => write((db) => {
    const p = find(db.payApps, id, 'Pay application');
    if (p.status !== 'Draft') throw new ApiError('Only drafts can be deleted');
    db.payApps = db.payApps.filter((x) => x.id !== id);
    return true;
  }),
};
const fmtMoney = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* ------------------------------------------------------------------ purchasing */
export const purchaseOrders = {
  list: () => read((db) => db.purchaseOrders),
  get: (id: string) => read((db) => find(db.purchaseOrders, id, 'Purchase order')),
  create: (data: Omit<PurchaseOrder, 'id' | 'number' | 'history' | 'status'>, send: boolean) => write((db) => {
    if (!data.supplier.trim()) throw new ApiError('Enter a supplier', 'supplier');
    if (!data.lines.length) throw new ApiError('Add at least one line');
    const n = next(db, 'po');
    const po: PurchaseOrder = { ...data, id: uid('po-'), number: `PO-${n}`, status: send ? 'Sent' : 'Draft', history: [hist(db, send ? `Sent to ${data.supplier}` : 'Draft created')] };
    db.purchaseOrders.unshift(po);
    log(db, `${send ? 'Sent' : 'Drafted'} ${po.number} to ${po.supplier}`, { type: 'po', id: po.id });
    return po;
  }),
  update: (id: string, patch: Partial<PurchaseOrder>) => write((db) => {
    const po = find(db.purchaseOrders, id, 'Purchase order');
    if (po.status !== 'Draft' && patch.lines) throw new ApiError('Sent purchase orders are locked. Issue a new PO for more material.');
    Object.assign(po, patch);
    return po;
  }),
  send: (id: string) => write((db) => {
    const po = find(db.purchaseOrders, id, 'Purchase order');
    po.status = 'Sent';
    po.orderDate = today();
    po.history.unshift(hist(db, `Sent to ${po.supplier}`));
    log(db, `Sent ${po.number} to ${po.supplier}`, { type: 'po', id });
    return po;
  }),
  /** Record a delivery. qty is keyed by PO line id and adds to what was already received. */
  receive: (id: string, qty: Record<string, number>) => write((db) => {
    const po = find(db.purchaseOrders, id, 'Purchase order');
    if (po.status === 'Draft') throw new ApiError('Send the purchase order before receiving against it');
    let any = false;
    for (const l of po.lines) {
      const q = qty[l.id] ?? 0;
      if (q < 0 || l.received + q > l.qty) throw new ApiError(`${l.description}: can't receive more than ordered`);
      if (q) { l.received += q; any = true; }
    }
    if (!any) throw new ApiError('Enter a quantity received');
    po.status = po.lines.every((l) => l.received >= l.qty) ? 'Received' : 'Partially received';
    po.history.unshift(hist(db, po.status === 'Received' ? 'Delivery received, PO complete' : 'Partial delivery received'));
    log(db, `Received material on ${po.number}`, { type: 'po', id });
    return po;
  }),
  remove: (id: string) => write((db) => {
    const po = find(db.purchaseOrders, id, 'Purchase order');
    if (po.status !== 'Draft') throw new ApiError('Only draft purchase orders can be deleted');
    db.purchaseOrders = db.purchaseOrders.filter((x) => x.id !== id);
    return true;
  }),
};

export const bills = {
  list: () => read((db) => db.bills),
  create: (data: Omit<SupplierBill, 'id' | 'status'>) => write((db) => {
    if (!data.invoiceNo.trim()) throw new ApiError('Enter the supplier invoice number', 'invoiceNo');
    if (!(data.amount > 0)) throw new ApiError('Enter the bill amount', 'amount');
    if (db.bills.some((b) => b.supplier === data.supplier && b.invoiceNo === data.invoiceNo)) throw new ApiError(`${data.supplier} invoice ${data.invoiceNo} is already entered`, 'invoiceNo');
    const b: SupplierBill = { ...data, id: uid('b-'), status: 'Open' };
    db.bills.unshift(b);
    log(db, `Entered ${b.supplier} bill ${b.invoiceNo} (${fmtMoney(b.amount)})`, b.poId ? { type: 'po', id: b.poId } : { type: 'job', id: b.jobId });
    return b;
  }),
  setStatus: (id: string, status: SupplierBill['status']) => write((db) => {
    const b = find(db.bills, id, 'Bill');
    b.status = status;
    b.paidAt = status === 'Paid' ? today() : undefined;
    return b;
  }),
  remove: (id: string) => write((db) => { db.bills = db.bills.filter((b) => b.id !== id); return true; }),
};

/* ------------------------------------------------------------------ field: daily reports, T&M tickets, permits */
export const dailyReports = {
  list: () => read((db) => db.dailyReports),
  create: (data: Omit<DailyReport, 'id' | 'createdAt'>) => write((db) => {
    if (!data.workDone.trim()) throw new ApiError('Describe the work done today', 'workDone');
    if (db.dailyReports.some((d) => d.jobId === data.jobId && d.date === data.date && d.authorId === data.authorId)) throw new ApiError('You already filed a report for this job today. Edit that one instead.');
    const d: DailyReport = { ...data, id: uid('dr-'), createdAt: new Date().toISOString() };
    db.dailyReports.unshift(d);
    log(db, `Daily report filed for ${db.jobs.find((j) => j.id === d.jobId)?.name}`, { type: 'daily', id: d.id });
    return d;
  }),
  update: (id: string, patch: Partial<DailyReport>) => write((db) => { const d = find(db.dailyReports, id, 'Daily report'); Object.assign(d, patch); return d; }),
  remove: (id: string) => write((db) => { db.dailyReports = db.dailyReports.filter((d) => d.id !== id); return true; }),
};

export const tmTickets = {
  list: () => read((db) => db.tmTickets),
  get: (id: string) => read((db) => find(db.tmTickets, id, 'T&M ticket')),
  create: (data: Omit<TMTicket, 'id' | 'number' | 'status' | 'createdBy'>) => write((db) => {
    if (!data.description.trim()) throw new ApiError('Describe the extra work', 'description');
    const n = next(db, 'tm');
    const tm: TMTicket = { ...data, id: uid('tm-'), number: `TM-${String(n).padStart(3, '0')}`, status: 'Draft', createdBy: actor(db) };
    db.tmTickets.unshift(tm);
    log(db, `Started ${tm.number} on ${db.jobs.find((j) => j.id === tm.jobId)?.name}`, { type: 'tm', id: tm.id });
    return tm;
  }),
  update: (id: string, patch: Partial<TMTicket>) => write((db) => {
    const tm = find(db.tmTickets, id, 'T&M ticket');
    if (tm.status !== 'Draft') throw new ApiError('Signed tickets are locked');
    Object.assign(tm, patch);
    return tm;
  }),
  sign: (id: string, signature: Omit<NonNullable<TMTicket['signature']>, 'at'>) => write((db) => {
    const tm = find(db.tmTickets, id, 'T&M ticket');
    if (tm.status !== 'Draft') throw new ApiError('This ticket is already signed');
    if (!signature.name.trim()) throw new ApiError('Enter the name of the person signing', 'name');
    if (!signature.dataUrl) throw new ApiError('A signature is required', 'signature');
    if (!tm.labor.length && !tm.materials.length) throw new ApiError('Add labor or material before getting a signature');
    tm.signature = { ...signature, at: new Date().toISOString() };
    tm.status = 'Signed';
    log(db, `${signature.name} signed ${tm.number}`, { type: 'tm', id }, signature.name);
    return tm;
  }),
  /** Price a signed ticket as a change order: crew hours at the job's labor rate, materials at cost, standard markup. */
  convert: (id: string) => write((db) => {
    const tm = find(db.tmTickets, id, 'T&M ticket');
    if (tm.status !== 'Signed') throw new ApiError(tm.status === 'Converted' ? 'Already converted to a change order' : 'Get the ticket signed first');
    const job = find(db.jobs, tm.jobId, 'Job');
    const est = db.estimates.find((e) => job.estimateIds.includes(e.id));
    const n = next(db, 'co');
    const hours = tm.labor.reduce((a, l) => a + l.hours, 0);
    const co: ChangeOrder = {
      id: uid('co-'), number: `CO-${String(n).padStart(3, '0')}`, jobId: tm.jobId, title: tm.description.split(/[.\n]/)[0].slice(0, 80),
      reason: `From signed ${tm.number} (${tm.signature?.name}, ${tm.signature?.title}). ${tm.description}`,
      materials: tm.materials.map((m) => ({ ...m, id: uid('cm-') })), laborHours: hours, laborRate: est?.laborRate ?? db.account!.company.defaultLaborRate,
      markupPct: 15, status: 'Submitted', requestedBy: tm.createdBy, createdAt: today(),
      history: [hist(db, 'Submitted for client approval'), hist(db, `Created from ${tm.number}`)],
    };
    db.changeOrders.unshift(co);
    tm.status = 'Converted';
    tm.coId = co.id;
    log(db, `Converted ${tm.number} into ${co.number} (${fmtMoney(coTotals(co).sell)})`, { type: 'co', id: co.id });
    return co;
  }),
  remove: (id: string) => write((db) => {
    const tm = find(db.tmTickets, id, 'T&M ticket');
    if (tm.status !== 'Draft') throw new ApiError('Signed tickets cannot be deleted');
    db.tmTickets = db.tmTickets.filter((x) => x.id !== id);
    return true;
  }),
};

export const permits = {
  list: () => read((db) => db.permits),
  create: (data: Omit<Permit, 'id' | 'inspections'> & { kinds: Inspection['kind'][] }) => write((db) => {
    const { kinds, ...rest } = data;
    const p: Permit = { ...rest, id: uid('pm-'), inspections: kinds.map((kind) => ({ id: uid('in-'), kind, date: null, result: 'Not scheduled', inspector: '', notes: '' })) };
    db.permits.push(p);
    log(db, `Added permit ${p.number} on ${db.jobs.find((j) => j.id === p.jobId)?.name}`, { type: 'permit', id: p.id });
    return p;
  }),
  update: (id: string, patch: Partial<Omit<Permit, 'inspections'>>) => write((db) => { const p = find(db.permits, id, 'Permit'); Object.assign(p, patch); return p; }),
  updateInspection: (id: string, inspectionId: string, patch: Partial<Inspection>) => write((db) => {
    const p = find(db.permits, id, 'Permit');
    const i = find(p.inspections, inspectionId, 'Inspection');
    if (patch.result === 'Scheduled' && !(patch.date ?? i.date)) throw new ApiError('Pick the inspection date', 'date');
    const before = i.result;
    Object.assign(i, patch);
    if (patch.result && patch.result !== before) log(db, `${i.kind} inspection ${patch.result.toLowerCase()} on ${db.jobs.find((j) => j.id === p.jobId)?.name}`, { type: 'permit', id });
    return p;
  }),
  addInspection: (id: string, kind: Inspection['kind']) => write((db) => {
    const p = find(db.permits, id, 'Permit');
    p.inspections.push({ id: uid('in-'), kind, date: null, result: 'Not scheduled', inspector: '', notes: '' });
    return p;
  }),
  remove: (id: string) => write((db) => { db.permits = db.permits.filter((p) => p.id !== id); return true; }),
};

/* ------------------------------------------------------------------ tools & activity */
export const calcs = {
  list: () => read((db) => db.calcs),
  save: (c: Omit<SavedCalc, 'id' | 'createdAt'>) => write((db) => {
    const x: SavedCalc = { ...c, id: uid('calc-'), createdAt: new Date().toISOString() };
    db.calcs.unshift(x);
    return x;
  }),
  remove: (id: string) => write((db) => { db.calcs = db.calcs.filter((c) => c.id !== id); return true; }),
};

export const activity = { list: () => read((db) => db.activity) };

/** The notification center: the activity feed per person, with read state and preferences kept in this browser. */
const notifyEmail = (db: Database) => db.account?.user.email ?? '';
const withNotify = <T,>(fn: (db: Database, s: NotificationState) => { state?: NotificationState; out: T }) => read((db) => {
  const email = notifyEmail(db);
  const r = fn(db, loadNotificationState(email));
  if (r.state && email) saveNotificationState(email, r.state);
  return r.out;
});
const feedOf = (db: Database, s: NotificationState) => buildFeed(db.activity, s, actor(db));
export const notifications = {
  feed: (): Promise<NotificationFeed> => withNotify((db, s) => ({ out: feedOf(db, s) })),
  markRead: (ids: string[]): Promise<NotificationFeed> => withNotify((db, s) => {
    const state = markRead(s, db.activity, ids);
    return { state, out: feedOf(db, state) };
  }),
  markAllRead: (): Promise<NotificationFeed> => withNotify((db, s) => {
    const state = markAllRead(s, db.activity, new Date().toISOString());
    return { state, out: feedOf(db, state) };
  }),
  setPreferences: (prefs: NotificationPrefs): Promise<NotificationFeed> => withNotify((db, s) => {
    const state = { ...s, prefs: cleanPrefs(prefs) };
    return { state, out: feedOf(db, state) };
  }),
};

/** Read-only snapshot for screens that combine many collections (dashboard, job overview, reports). */
export const snapshot = () => read((db) => db);

/** Breezy's live answers. Only the Node API can call the AI model; the browser demo stays in guide mode. */
export type AssistantAnswer = { available: true; text: string; guide?: string } | { available: false; reason: string };
export type AssistantQuestion = { question: string; page: string; context: string; guides?: { id: string; label: string }[] };
export const assistant = {
  ask: (_q: AssistantQuestion): Promise<AssistantAnswer> => delay({ available: false, reason: 'demo' }),
};

/* ------------------------------------------------------------------ service calls */
const rule = <T,>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof ServiceRuleError) throw new ApiError(e.message); throw e; } };
const releaseServiceCalls = (db: Database, invoiceId: string, number: string) => {
  for (const c of db.serviceCalls.filter((x) => x.invoiceId === invoiceId)) { c.status = 'Approved'; c.invoiceId = null; c.history.unshift(hist(db, `${number} was voided, so this can be billed again`)); }
};
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const techList = (db: Database, ids: unknown) => {
  if (!Array.isArray(ids)) return [];
  for (const id of ids) if (!db.members.some((m) => m.id === id && m.status === 'Active')) throw new ApiError('Pick active team members as techs', 'techIds');
  return [...new Set(ids as string[])];
};
export const serviceSites = {
  list: () => read((db) => db.serviceSites),
  create: (data: Partial<ServiceSite>) => write((db) => {
    const d = rule(() => cleanSite(data));
    const client = find(db.clients, d.clientId, 'Client');
    rule(() => assertUniqueStore(db.serviceSites, d));
    const s: ServiceSite = { ...d, id: uid('ss-'), createdAt: today() };
    db.serviceSites.push(s);
    log(db, `Added site ${s.name}${s.storeNumber ? ` (store ${s.storeNumber})` : ''} for ${client.name}`);
    return s;
  }),
  update: (id: string, patch: Partial<ServiceSite>) => write((db) => {
    const s = find(db.serviceSites, id, 'Site');
    const d = rule(() => cleanSite({ ...s, ...patch, clientId: s.clientId }));
    rule(() => assertUniqueStore(db.serviceSites, { ...d, id }));
    Object.assign(s, d);
    return s;
  }),
  remove: (id: string) => write((db) => {
    const s = find(db.serviceSites, id, 'Site');
    if (db.serviceCalls.some((c) => c.siteId === id)) throw new ApiError(`${s.name} has service calls. Mark the site inactive instead.`);
    db.serviceSites = db.serviceSites.filter((x) => x.id !== id);
    log(db, `Removed site ${s.name}`);
    return true;
  }),
};
export const serviceTemplates = {
  list: () => read((db) => db.serviceTemplates),
  create: (data: Partial<ServiceTemplate>) => write((db) => {
    const t: ServiceTemplate = { ...rule(() => cleanTemplate(data)), id: uid('st-') };
    db.serviceTemplates.push(t);
    log(db, `Added service template ${t.name}`);
    return t;
  }),
  update: (id: string, patch: Partial<ServiceTemplate>) => write((db) => {
    const t = find(db.serviceTemplates, id, 'Service template');
    Object.assign(t, rule(() => cleanTemplate({ ...t, ...patch })));
    return t;
  }),
  remove: (id: string) => write((db) => {
    const t = find(db.serviceTemplates, id, 'Service template');
    db.serviceTemplates = db.serviceTemplates.filter((x) => x.id !== id);
    log(db, `Removed service template ${t.name}`);
    return true;
  }),
};
export type NewServiceCall = { siteId: string; templateId?: string | null; callbackOf?: string | null; title?: string; description?: string; priority?: ServiceCall['priority']; techIds?: string[]; scheduledFor?: string | null; customerRef?: string };
export type ServiceCallPatch = Partial<Pick<ServiceCall, 'siteId' | 'title' | 'description' | 'priority' | 'techIds' | 'scheduledFor' | 'customerRef' | 'checklist' | 'notes' | 'materials' | 'photos'>>;
export const serviceCalls = {
  list: () => read((db) => db.serviceCalls),
  get: (id: string) => read((db) => find(db.serviceCalls, id, 'Service call')),
  create: (raw: NewServiceCall) => write((db) => {
    const site = find(db.serviceSites, raw.siteId, 'Site');
    if (!site.active) throw new ApiError(`${site.name} is marked inactive`);
    const tpl = raw.templateId ? find(db.serviceTemplates, raw.templateId, 'Service template') : null;
    const prev = raw.callbackOf ? find(db.serviceCalls, raw.callbackOf, 'Service call') : null;
    if (prev && prev.siteId !== site.id) throw new ApiError('A return visit is at the same site as the call it follows up');
    const base = tpl ? fromTemplate(tpl) : { title: '', description: '', priority: 'Routine' as const, checklist: [], materials: [] };
    const title = (raw.title ?? '').trim().slice(0, 200) || base.title || (prev ? `Return visit: ${prev.title}` : '');
    if (!title) throw new ApiError('Say what the call is for', 'title');
    const priority = raw.priority && SERVICE_PRIORITIES.includes(raw.priority) ? raw.priority : prev ? 'Urgent' : base.priority;
    const techIds = techList(db, raw.techIds);
    const scheduledFor = isDate(raw.scheduledFor) ? raw.scheduledFor : null;
    const n = next(db, 'service');
    const c: ServiceCall = {
      id: uid('sc-'), number: `SC-${String(n).padStart(4, '0')}`, clientId: site.clientId, siteId: site.id, templateId: tpl?.id ?? null, callbackOf: prev?.id ?? null,
      title, description: (raw.description ?? '').trim().slice(0, 4000) || base.description, priority, status: techIds.length && scheduledFor ? 'Scheduled' : 'Open',
      techIds, scheduledFor, checklist: base.checklist, visits: [], materials: base.materials, notes: '', photos: [], review: null, invoiceId: null,
      customerRef: (raw.customerRef ?? '').trim().slice(0, 60), createdAt: new Date().toISOString(),
      history: [hist(db, `Call opened${tpl ? ` from template ${tpl.name}` : ''}${prev ? `, a return visit for ${prev.number}` : ''}`)],
    };
    if (prev) prev.history.unshift(hist(db, `Return visit opened: ${c.number}`));
    db.serviceCalls.unshift(c);
    log(db, `Opened ${c.number} at ${site.name}${site.storeNumber ? ` (store ${site.storeNumber})` : ''}: ${title}`, { type: 'service', id: c.id });
    return c;
  }),
  update: (id: string, raw: ServiceCallPatch) => write((db) => {
    const c = find(db.serviceCalls, id, 'Service call');
    if (c.status === 'Approved' || c.status === 'Invoiced') throw new ApiError('Approved work is locked. Open a return visit for anything more.');
    if (raw.siteId && raw.siteId !== c.siteId) {
      const s = find(db.serviceSites, raw.siteId, 'Site');
      if (s.clientId !== c.clientId) throw new ApiError('Move the call to a site of the same customer');
      c.siteId = s.id;
    }
    if (typeof raw.title === 'string') { if (!raw.title.trim()) throw new ApiError('Say what the call is for', 'title'); c.title = raw.title.trim().slice(0, 200); }
    if (typeof raw.description === 'string') c.description = raw.description.slice(0, 4000);
    if (typeof raw.customerRef === 'string') c.customerRef = raw.customerRef.trim().slice(0, 60);
    if (raw.priority && SERVICE_PRIORITIES.includes(raw.priority)) c.priority = raw.priority;
    if ('techIds' in raw) c.techIds = techList(db, raw.techIds);
    if ('scheduledFor' in raw) c.scheduledFor = isDate(raw.scheduledFor) ? raw.scheduledFor : null;
    if (c.status === 'Scheduled' && (!c.techIds.length || !c.scheduledFor)) c.status = 'Open';
    else if (c.status === 'Open' && c.techIds.length && c.scheduledFor) c.status = 'Scheduled';
    if (Array.isArray(raw.checklist)) c.checklist = raw.checklist.slice(0, 50).map((i) => ({ text: String(i?.text ?? '').trim().slice(0, 200), done: !!i?.done })).filter((i) => i.text);
    if (typeof raw.notes === 'string') c.notes = raw.notes.slice(0, 8000);
    if ('materials' in raw) c.materials = rule(() => cleanServiceMaterials(raw.materials));
    if (Array.isArray(raw.photos)) c.photos = raw.photos;
    if (c.status === 'Done') { c.status = 'In Progress'; c.history.unshift(hist(db, 'Changed after it was marked done, so it needs marking done again')); }
    return c;
  }),
  addVisit: (id: string, data: Partial<ServiceVisit>) => write((db) => {
    const c = find(db.serviceCalls, id, 'Service call');
    if (!['Open', 'Scheduled', 'In Progress', 'Done'].includes(c.status)) throw new ApiError(`A ${c.status.toLowerCase()} call can't take more visits`);
    const v = rule(() => cleanVisit(data, c.techIds));
    const clash = c.visits.find((x) => x.techId === v.techId && x.date === v.date && x.start < (v.end > v.start ? v.end : '24:00') && v.start < (x.end > x.start ? x.end : '24:00'));
    if (clash) throw new ApiError(`This overlaps another visit by the same tech on ${clash.date} (${clash.start}–${clash.end})`);
    c.visits.push({ id: uid('v-'), ...v });
    if (c.status !== 'In Progress') c.status = 'In Progress';
    c.history.unshift(hist(db, `Visit recorded: ${db.members.find((m) => m.id === v.techId)?.name}, ${v.date} ${v.start}–${v.end}${v.breakMin ? `, ${v.breakMin} min break` : ''}`));
    return c;
  }),
  removeVisit: (id: string, visitId: string) => write((db) => {
    const c = find(db.serviceCalls, id, 'Service call');
    if (c.status === 'Approved' || c.status === 'Invoiced') throw new ApiError('Approved work is locked');
    const v = find(c.visits, visitId, 'Visit');
    c.visits = c.visits.filter((x) => x.id !== visitId);
    c.history.unshift(hist(db, `Visit removed: ${v.date} ${v.start}–${v.end}`));
    return c;
  }),
  setStatus: (id: string, to: ServiceCall['status'], note?: string) => write((db) => {
    const c = find(db.serviceCalls, id, 'Service call');
    if (to === 'Approved' || to === 'Invoiced') throw new ApiError(to === 'Approved' ? 'Approve finished work with a review' : 'Invoice approved work from the billing step');
    rule(() => assertCanMove(c, to));
    if ((to === 'Cancelled' || (c.status === 'Done' && to === 'In Progress')) && !(note ?? '').trim()) throw new ApiError('Say why');
    c.status = to;
    const n = note ? `: ${note.slice(0, 500)}` : '';
    c.history.unshift(hist(db, `${to === 'Done' ? 'Marked done, waiting for review' : `Marked ${to.toLowerCase()}`}${n}`));
    log(db, `${c.number} ${to === 'Done' ? 'finished, waiting for review' : `marked ${to.toLowerCase()}`}${n}`, { type: 'service', id: c.id });
    return c;
  }),
  review: (id: string, approve: boolean, note?: string) => write((db) => {
    const c = find(db.serviceCalls, id, 'Service call');
    if (c.status !== 'Done') throw new ApiError('Only finished calls are reviewed');
    const n = (note ?? '').trim().slice(0, 1000);
    if (!approve && n.length < 3) throw new ApiError('Say what needs doing');
    c.review = { by: actor(db), at: new Date().toISOString(), approved: approve, note: n };
    c.status = approve ? 'Approved' : 'In Progress';
    c.history.unshift(hist(db, approve ? `Work approved for billing${n ? `: ${n}` : ''}` : `Sent back: ${n}`));
    log(db, `${approve ? 'Approved the work on' : 'Sent back'} ${c.number}${n ? `: ${n}` : ''}`, { type: 'service', id: c.id });
    return c;
  }),
  invoice: (ids: string[]) => write((db) => {
    if (!ids.length) throw new ApiError('Pick approved calls');
    const calls = [...new Set(ids)].map((id) => find(db.serviceCalls, id, 'Service call'));
    const notReady = calls.filter((c) => c.status !== 'Approved');
    if (notReady.length) throw new ApiError(`Only approved work is billed: ${notReady.map((c) => `${c.number} is ${c.status.toLowerCase()}`).join(', ')}`);
    if (new Set(calls.map((c) => c.clientId)).size > 1) throw new ApiError('Pick calls for one customer at a time');
    const client = find(db.clients, calls[0].clientId, 'Client');
    const rate = client.laborRate > 0 ? client.laborRate : db.account?.company.defaultLaborRate ?? 0;
    const lines = serviceInvoiceLines(calls, db.serviceSites, rate);
    if (!lines.length) throw new ApiError('These calls have no labor or material to bill');
    const inv: Invoice = { id: uid('i-'), number: `INV-${next(db, 'invoice')}`, clientId: client.id, jobId: null, lines, taxPct: 0, issueDate: today(), dueDate: addDays(today(), 30), status: 'Draft', notes: `Service work: ${calls.map((c) => c.number).join(', ')}` };
    db.invoices.unshift(inv);
    for (const c of calls) { c.status = 'Invoiced'; c.invoiceId = inv.id; c.history.unshift(hist(db, `Billed on ${inv.number} ($${serviceTotals(c, rate).total.toFixed(2)})`)); }
    log(db, `Drafted ${inv.number} to ${client.name} for ${calls.length} service call${calls.length === 1 ? '' : 's'}`, { type: 'invoice', id: inv.id });
    return inv;
  }),
};

/* ------------------------------------------------------------------ field questions (RFIs) */
export const fieldQuestions = {
  list: () => read((db) => db.fieldQuestions),
  get: (id: string) => read((db) => find(db.fieldQuestions, id, 'Question')),
  create: (raw: unknown) => write((db) => {
    const d = ruleQ(() => cleanQuestion(raw));
    find(db.jobs, d.jobId, 'Job');
    if (d.taskId) find(db.tasks, d.taskId, 'Task');
    const me = currentMember(db);
    const q: FieldQuestion = {
      ...d, id: uid('q-'), number: `RFI-${String(next(db, 'rfi')).padStart(4, '0')}`, askedById: me?.id ?? db.members[0]?.id ?? '',
      photos: Array.isArray((raw as { photos?: Photo[] }).photos) ? (raw as { photos: Photo[] }).photos.slice(0, 20) : [],
      status: 'Open', answer: '', answeredBy: '', answeredAt: null, createdAt: new Date().toISOString(), history: [hist(db, 'Asked')],
    };
    db.fieldQuestions.unshift(q);
    const job = db.jobs.find((j) => j.id === q.jobId);
    log(db, `Asked question ${q.number} on ${job?.number} ${job?.name}${q.blocking ? ' (crew held up)' : ''}`, { type: 'rfi', id: q.id });
    return q;
  }),
  update: (id: string, patch: unknown) => write((db) => {
    const q = find(db.fieldQuestions, id, 'Question');
    if (q.status === 'Closed') throw new ApiError('This question is closed');
    Object.assign(q, ruleQ(() => cleanQuestion({ ...q, ...(patch as object), jobId: q.jobId })));
    q.history.unshift(hist(db, 'Question edited'));
    return q;
  }),
  answer: (id: string, answer: string) => write((db) => {
    const q = find(db.fieldQuestions, id, 'Question');
    ruleQ(() => assertCanAnswer(q));
    const text = ruleQ(() => cleanAnswer(answer));
    const again = !!q.answer.trim();
    Object.assign(q, { answer: text, answeredBy: actor(db), answeredAt: new Date().toISOString(), status: 'Answered' as const });
    q.history.unshift(hist(db, again ? 'Answer changed' : 'Answered'));
    log(db, `${again ? 'Changed the answer to' : 'Answered'} ${q.number}`, { type: 'rfi', id }, actor(db));
    return q;
  }),
  close: (id: string, reopen = false) => write((db) => {
    const q = find(db.fieldQuestions, id, 'Question');
    if (reopen) {
      if (q.status !== 'Closed') throw new ApiError('This question is already open');
      q.status = q.answer.trim() ? 'Answered' : 'Open';
      q.history.unshift(hist(db, 'Reopened'));
    } else {
      ruleQ(() => assertCanClose(q));
      q.status = 'Closed';
      q.history.unshift(hist(db, 'Closed'));
    }
    log(db, `${reopen ? 'Reopened' : 'Closed'} question ${q.number}`, { type: 'rfi', id });
    return q;
  }),
  remove: (id: string) => write((db) => {
    const q = find(db.fieldQuestions, id, 'Question');
    if (q.answer.trim()) throw new ApiError('An answered question is part of the job record and cannot be deleted');
    db.fieldQuestions = db.fieldQuestions.filter((x) => x.id !== id);
    return true;
  }),
};

/* ------------------------------------------------------------------ drawings issued to the field */
export const fieldPlans = {
  list: () => read((db) => db.fieldPlans),
  /** Office only: issue a document (a version of it) or a takeoff's drawing to the crew on a job. */
  issue: (raw: unknown) => write((db) => {
    const d = ruleQ(() => cleanIssue(raw));
    const job = find(db.jobs, d.jobId, 'Job');
    let fileName = '';
    if (d.takeoffId) {
      const t = find(db.takeoffs, d.takeoffId, 'Takeoff');
      if (!t.hasFile) throw new ApiError('That takeoff has no drawing file');
      fileName = t.fileName;
    } else fileName = (raw as { fileName?: string }).fileName?.slice(0, 200) || d.title;
    const now = new Date().toISOString();
    const p: FieldPlan = {
      ...d, id: uid('pl-'), source: d.takeoffId ? 'takeoff' : 'document', fileName, status: 'Current', issuedBy: actor(db), issuedAt: now,
      supersededBy: null, reviews: [], notes: [], history: [hist(db, `Issued${d.revision ? ` revision ${d.revision}` : ''}`)],
    };
    for (const old of supersedes(db.fieldPlans, d)) { old.status = 'Superseded'; old.supersededBy = p.id; old.history.unshift(hist(db, `Replaced by ${p.revision || 'a newer issue'}`)); }
    db.fieldPlans.unshift(p);
    log(db, `Issued ${p.title}${p.revision ? ` rev ${p.revision}` : ''} to the crew on ${job.number} ${job.name}`, { type: 'job', id: job.id });
    return p;
  }),
  withdraw: (id: string) => write((db) => {
    const p = find(db.fieldPlans, id, 'Plan');
    if (p.status !== 'Current') throw new ApiError('Only the current drawing can be withdrawn');
    p.status = 'Withdrawn';
    p.history.unshift(hist(db, 'Withdrawn from the field'));
    return p;
  }),
  /** The crew member confirms they've looked at this issue. */
  review: (id: string) => write((db) => {
    const p = find(db.fieldPlans, id, 'Plan');
    const me = currentMember(db);
    p.reviews = ruleQ(() => addReview(p, { memberId: me?.id ?? '', name: me?.name ?? actor(db), at: new Date().toISOString() }));
    return p;
  }),
  addNote: (id: string, raw: unknown) => write((db) => {
    const p = find(db.fieldPlans, id, 'Plan');
    const d = ruleQ(() => cleanNote(raw));
    const me = currentMember(db);
    const photos = Array.isArray((raw as { photos?: Photo[] })?.photos) ? (raw as { photos: Photo[] }).photos.slice(0, 10) : [];
    p.notes.unshift({ ...d, id: uid('pn-'), photos, by: me?.name ?? actor(db), byId: me?.id ?? '', at: new Date().toISOString(), done: false });
    log(db, `Note on ${p.title}${d.page ? ` p${d.page}` : ''}: ${d.text.slice(0, 80)}`, { type: 'job', id: p.jobId });
    return p;
  }),
  /** Office only: mark a crew note dealt with (or open it again). */
  noteDone: (id: string, noteId: string, done = true) => write((db) => {
    const p = find(db.fieldPlans, id, 'Plan');
    const n = p.notes.find((x) => x.id === noteId);
    if (!n) throw new ApiError('Note not found');
    Object.assign(n, done ? { done: true, doneBy: actor(db), doneAt: new Date().toISOString() } : { done: false, doneBy: undefined, doneAt: undefined });
    return p;
  }),
};

/* ------------------------------------------------------------------ failures and what they touched */
// In the browser demo nothing fails on a server, so the list starts empty; reports from the preview phone land here.
const demoFailures: Failure[] = [];
export const failures = {
  list: () => read((db) => {
    const named = demoFailures.map((f) => ({ ...f, records: f.records.map((r) => ({ ...r, label: r.label ?? (r.type === 'job' ? db.jobs.find((j) => j.id === r.id)?.name : r.type === 'task' ? db.tasks.find((t) => t.id === r.id)?.title : r.type === 'member' ? db.members.find((m) => m.id === r.id)?.name : undefined) })) }));
    return { failures: named, groups: groupFailures(named.filter((f) => !f.resolvedAt)) };
  }),
  report: (raw: unknown) => write((db) => {
    const list = ruleF(() => cleanPhoneReport(raw));
    for (const f of list) demoFailures.unshift({ id: `phone:${uid('fl-')}`, source: 'phone', title: f.label, error: f.error, at: f.at, by: actor(db), records: f.records });
    return { ok: true, saved: list.length };
  }),
  resolve: (ids: string[], done = true) => write((db) => {
    for (const f of demoFailures) if (ids.includes(f.id)) Object.assign(f, done ? { resolvedAt: new Date().toISOString(), resolvedBy: actor(db) } : { resolvedAt: null, resolvedBy: null });
    return { ok: true };
  }),
};
const ruleF = <T,>(fn: () => T) => { try { return fn(); } catch (e) { if (e instanceof FailureRuleError) throw new ApiError(e.message); throw e; } };

const local = {
  auth, account, members, teams, commodities, assemblies, clients, projects, takeoffs, estimates, jobs, tasks, changeOrders, time, clockIns, crewAlerts, pushTokens, onlinePay, invoices,
  payApps, purchaseOrders, bills, dailyReports, tmTickets, permits, calcs, activity, notifications, snapshot, assistant,
  serviceSites, serviceTemplates, serviceCalls, fieldQuestions, fieldPlans, failures,
};
export type Api = typeof local;

/** Browser storage by default; the Node API (server/) when the app is built with VITE_API_URL. Same functions, same shapes. */
const base: Api = useServer ? createRemoteApi() : local;
// The Sunbury Elementary demo takeoff sits in front of the real ones in every workspace.
export const api: Api = { ...base, takeoffs: withDemoTakeoff(base.takeoffs, measureQty) };
export default api;
