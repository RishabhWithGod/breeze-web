// Pure business calculations. Kept separate so a backend can reuse the same rules.
import type { Assembly, ChangeOrder, Commodity, Database, Estimate, EstimateAdjustments, EstimateLine, Invoice, Job, LaborFactorKey, PayApp, PermissionOverrides, PlanKey, BillingCycle, SOVLine, Task, TimeEntry } from './types';
import { workedMinutes } from '@/lib/format';

export const PLANS: Record<PlanKey, { name: string; price: number; tagline: string; features: string[] }> = {
  basic: {
    name: 'Breeze Basic',
    price: 150,
    tagline: 'Field documentation, time tracking and crew mobile access.',
    features: ['GPS time tracking', 'Crew mobile app', 'Job photos & daily logs', 'Task management', 'Email support'],
  },
  growth: {
    name: 'Breeze Growth',
    price: 300,
    tagline: 'Everything in Basic, plus scheduling, quoting and PM tools.',
    features: ['Everything in Basic', 'Job & crew scheduling', 'Estimates & change orders', 'Reporting dashboard', 'Priority support'],
  },
  platinum: {
    name: 'Breeze Platinum',
    price: 500,
    tagline: 'The full AI estimating engine and drawing viewer.',
    features: ['Everything in Growth', 'AI drawing takeoff', 'PDF/CAD drawing viewer', 'Custom integrations', 'Dedicated success manager'],
  },
};

export const ANNUAL_DISCOUNT = 0; // demo pricing is the same per-month rate, billed annually

export const subscriptionTotal = (plan: PlanKey, seats: number, cycle: BillingCycle) =>
  seats * PLANS[plan].price * (cycle === 'annual' ? 12 : 1) * (1 - (cycle === 'annual' ? ANNUAL_DISCOUNT : 0));

export type PlanSeats = Partial<Record<PlanKey, number>>;

/** Mix-and-match signup: seats split across tiers in one purchase. */
export const subscriptionTotalMix = (planSeats: PlanSeats, cycle: BillingCycle) =>
  (Object.keys(planSeats) as PlanKey[]).reduce((sum, k) => sum + subscriptionTotal(k, planSeats[k] ?? 0, cycle), 0);

export const totalSeats = (planSeats: PlanSeats) => (Object.values(planSeats) as number[]).reduce((a, b) => a + b, 0);

/** The highest tier with any seats, for display where only one plan name fits (e.g. "Current plan"). */
export const dominantPlan = (planSeats: PlanSeats): PlanKey =>
  (['platinum', 'growth', 'basic'] as PlanKey[]).find((k) => (planSeats[k] ?? 0) > 0) ?? 'growth';

/** Signup promo codes: a flat amount off the first charge. Case-insensitive; checked again server-side before
 *  anything is charged, so the amount the client shows is never just trusted. */
export const PROMO_CODES: Record<string, number> = { ALLPHASE200: 2000 };
export const applyPromo = (amount: number, code?: string) => {
  const discount = code ? (PROMO_CODES[code.trim().toUpperCase()] ?? 0) : 0;
  return Math.max(0, amount - discount);
};

export interface EstimateTotals {
  material: number;
  laborHours: number;
  labor: number;
  /** Added on top: material escalation, labor burden, direct cost (material + labor + both), overhead, general conditions and allowances. */
  materialAdj: number;
  burden: number;
  direct: number;
  overhead: number;
  generalConditions: number;
  allowances: number;
  cost: number;
  markup: number;
  tax: number;
  total: number;
}
/** Labor adjustments for conditions that slow installation, as a % on top of the price-list labor units. */
export const LABOR_FACTORS: Record<LaborFactorKey, { label: string; pct: number }> = {
  standard: { label: 'Standard', pct: 0 },
  ceiling12: { label: 'Ceiling 12–16 ft', pct: 15 },
  ceiling16: { label: 'Ceiling over 16 ft', pct: 30 },
  remodel: { label: 'Remodel / occupied', pct: 20 },
  hardlid: { label: 'Hard-lid ceiling', pct: 10 },
  underground: { label: 'Underground / slab', pct: 25 },
  afterhours: { label: 'After hours', pct: 15 },
};
export const lineLaborHours = (l: Pick<EstimateLine, 'qty' | 'laborHours' | 'factor'>) => l.qty * l.laborHours * (1 + LABOR_FACTORS[l.factor ?? 'standard'].pct / 100);

/** CSI Division 26 style cost codes, one per estimate section, so budget, POs and actuals line up. */
export const COST_CODES: { code: string; name: string; section: string }[] = [
  { code: '26-100', name: 'Conduit & fittings', section: 'Conduit & Fittings' },
  { code: '26-200', name: 'Wire & cable', section: 'Wire' },
  { code: '26-300', name: 'Wiring devices', section: 'Devices' },
  { code: '26-400', name: 'Lighting', section: 'Lighting' },
  { code: '26-500', name: 'Distribution equipment', section: 'Equipment' },
  { code: '26-600', name: 'Grounding', section: 'Grounding' },
  { code: '26-900', name: 'General conditions & other', section: 'Other' },
];
export const costCodeFor = (section: string) => COST_CODES.find((c) => c.section === section)?.code ?? '26-900';
export const costCodeName = (code: string) => COST_CODES.find((c) => c.code === code)?.name ?? code;

export const assemblyCost = (a: Assembly, commodities: Commodity[]) => a.parts.reduce((acc, p) => {
  const c = commodities.find((x) => x.id === p.commodityId);
  return c ? { material: acc.material + c.unitCost * p.qty, laborHours: acc.laborHours + c.laborHours * p.qty } : acc;
}, { material: 0, laborHours: 0 });

/** Bill of materials: assembly lines exploded into their parts, merged by item. */
export const explodeLines = (lines: EstimateLine[], assemblies: Assembly[], commodities: Commodity[]) => {
  const out = new Map<string, { commodityId: string | null; description: string; unit: string; unitCost: number; qty: number; section: string }>();
  const add = (key: string, row: { commodityId: string | null; description: string; unit: string; unitCost: number; qty: number; section: string }) => {
    const ex = out.get(key);
    if (ex) ex.qty += row.qty; else out.set(key, { ...row });
  };
  for (const l of lines) {
    const a = l.assemblyId ? assemblies.find((x) => x.id === l.assemblyId) : null;
    if (!a) { add(l.commodityId ?? `x:${l.description}`, { commodityId: l.commodityId, description: l.description, unit: l.unit, unitCost: l.unitCost, qty: l.qty, section: l.section }); continue; }
    for (const p of a.parts) {
      const c = commodities.find((x) => x.id === p.commodityId);
      if (c) add(c.id, { commodityId: c.id, description: c.name, unit: c.unit, unitCost: c.unitCost, qty: p.qty * l.qty, section: l.section });
    }
  }
  return [...out.values()];
};

/**
 * An estimate's totals. Direct cost is material (plus any escalation) and labor (plus burden). Overhead is a percent of
 * direct cost; general conditions and allowances are added as amounts. Markup is on all of that, and tax on the sum.
 * With no adjustments this is material + labor, markup, tax, as before.
 */
export const estimateTotals = (e: Pick<Estimate, 'lines' | 'laborRate' | 'markupPct' | 'taxPct'> & { adjustments?: EstimateAdjustments }): EstimateTotals => {
  const a = e.adjustments ?? {};
  const material = e.lines.reduce((s, l) => s + l.qty * l.unitCost, 0);
  const laborHours = e.lines.reduce((s, l) => s + lineLaborHours(l), 0);
  const labor = laborHours * e.laborRate;
  const materialAdj = material * ((a.materialAdjustPct ?? 0) / 100);
  const burden = labor * ((a.burdenPct ?? 0) / 100);
  const direct = material + materialAdj + labor + burden;
  const overhead = direct * ((a.overheadPct ?? 0) / 100);
  const generalConditions = a.generalConditions ?? 0;
  const allowances = (a.allowances ?? []).reduce((s, x) => s + x.amount, 0);
  const cost = direct + overhead + generalConditions + allowances;
  const markup = cost * (e.markupPct / 100);
  const tax = (cost + markup) * (e.taxPct / 100);
  return { material, laborHours, labor, materialAdj, burden, direct, overhead, generalConditions, allowances, cost, markup, tax, total: cost + markup + tax };
};

export const coTotals = (co: Pick<ChangeOrder, 'materials' | 'laborHours' | 'laborRate' | 'markupPct'>) => {
  const material = co.materials.reduce((a, m) => a + m.qty * m.unitCost, 0);
  const labor = co.laborHours * co.laborRate;
  const cost = material + labor;
  const sell = cost * (1 + co.markupPct / 100);
  return { material, labor, cost, sell, markup: sell - cost };
};

export const invoiceTotals = (inv: Pick<Invoice, 'lines' | 'taxPct'>) => {
  const subtotal = inv.lines.reduce((a, l) => a + l.qty * l.unitPrice, 0);
  const tax = subtotal * (inv.taxPct / 100);
  return { subtotal, tax, total: subtotal + tax };
};

export const timeSplit = (t: Pick<TimeEntry, 'start' | 'end' | 'breakMin'>) => {
  const total = workedMinutes(t.start, t.end, t.breakMin);
  const regular = Math.min(total, 480);
  return { total, regular, overtime: total - regular };
};

/** Regular hours a day before overtime starts. */
export const DAILY_REGULAR_MIN = 480;

/**
 * Regular and overtime for each entry, counted over the person's whole day rather than entry by entry. A day split
 * across jobs (4 h at one site, 6 h at another) still has 2 h of overtime, and it lands on the later entries.
 * Rejected entries don't count toward the day.
 */
export function daySplits(entries: Pick<TimeEntry, 'id' | 'memberId' | 'date' | 'start' | 'end' | 'breakMin' | 'status'>[]) {
  const out = new Map<string, { total: number; regular: number; overtime: number }>();
  const days = new Map<string, typeof entries>();
  for (const e of entries) {
    if (e.status === 'Rejected') { const total = timeSplit(e).total; out.set(e.id, { total, regular: Math.min(total, DAILY_REGULAR_MIN), overtime: Math.max(0, total - DAILY_REGULAR_MIN) }); continue; }
    const k = `${e.memberId}|${e.date}`;
    days.set(k, [...(days.get(k) ?? []), e]);
  }
  for (const list of days.values()) {
    let used = 0;
    for (const e of [...list].sort((a, b) => a.start.localeCompare(b.start))) {
      const total = timeSplit(e).total;
      const regular = Math.max(0, Math.min(total, DAILY_REGULAR_MIN - used));
      used += total;
      out.set(e.id, { total, regular, overtime: total - regular });
    }
  }
  return out;
}

export const taskProgress = (tasks: Task[]) => {
  if (!tasks.length) return 0;
  const weight = tasks.reduce((a, t) => a + (t.plannedHours || 1), 0);
  const done = tasks.reduce((a, t) => {
    const w = t.plannedHours || 1;
    if (t.status === 'Done') return a + w;
    if (t.status === 'In progress') {
      const items = t.checklist.length;
      const frac = items ? t.checklist.filter((c) => c.done).length / items : 0.25;
      return a + w * Math.max(0.1, Math.min(frac, 0.9));
    }
    return a;
  }, 0);
  return Math.round((done / weight) * 100);
};

/** Sell price of one estimate section (material + labor, marked up), used to split the contract into SOV lines. */
const sectionSell = (e: Estimate) => {
  const t = estimateTotals(e);
  // Spread the whole sell price (added costs, markup and tax too) over the sections by their line cost.
  const base = t.material + t.labor;
  const factor = base ? t.total / base : 1;
  const by = new Map<string, number>();
  for (const l of e.lines) by.set(l.section, (by.get(l.section) ?? 0) + (l.qty * l.unitCost + lineLaborHours(l) * e.laborRate) * factor);
  return by;
};

/** Default schedule of values: one line per cost code, plus mobilization (5%) and closeout (3%) carved out of the total. */
export const sovFromEstimates = (ests: Estimate[]): Omit<SOVLine, 'id'>[] => {
  const by = new Map<string, number>();
  for (const e of ests) for (const [k, v] of sectionSell(e)) by.set(k, (by.get(k) ?? 0) + v);
  const total = round2([...by.values()].reduce((a, v) => a + v, 0));
  if (!total) return [];
  const mob = round2(total * 0.05), close = round2(total * 0.03);
  const scale = (total - mob - close) / total;
  const body = COST_CODES.filter((c) => by.get(c.section)).map((c) => ({ description: c.name, costCode: c.code, scheduledValue: round2((by.get(c.section) ?? 0) * scale) }));
  const rows = [{ description: 'Mobilization, permits & submittals', costCode: '26-900', scheduledValue: mob }, ...body, { description: 'Closeout: as-builts, O&M manuals, punch list', costCode: '26-900', scheduledValue: close }];
  const diff = round2(total - rows.reduce((a, r) => a + r.scheduledValue, 0));
  rows[rows.length - 2].scheduledValue = round2(rows[rows.length - 2].scheduledValue + diff);
  return rows.map((r, i) => ({ ...r, item: String(i + 1) }));
};

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** The job's SOV with approved change orders added as their own lines, the way a G703 continuation sheet lists them. */
export const jobSOV = (db: Pick<Database, 'changeOrders'>, job: Job): SOVLine[] => [
  ...(job.sov ?? []),
  ...db.changeOrders.filter((c) => c.jobId === job.id && c.status === 'Approved')
    .map((c) => ({ id: `co:${c.id}`, item: c.number, description: `${c.number}: ${c.title}`, scheduledValue: round2(coTotals(c).sell), costCode: 'CO' })),
];

export interface PayAppRow { line: SOVLine; previous: number; thisPeriod: number; completed: number; pct: number; balance: number; retainage: number }
export interface PayAppMath {
  rows: PayAppRow[];
  original: number; changeOrders: number; contractSum: number; completed: number; retainage: number;
  earnedLessRetainage: number; previousCertificates: number; currentDue: number; balanceToFinish: number;
}
/** AIA G702/G703 arithmetic. Previous work comes from every earlier application on the job. */
export const payAppMath = (db: Pick<Database, 'changeOrders' | 'payApps'>, job: Job, app: PayApp): PayAppMath => {
  const earlier = db.payApps.filter((p) => p.jobId === job.id && p.appNo < app.appNo);
  const sov = jobSOV(db, job);
  const rows = sov.map((line) => {
    const previous = earlier.reduce((a, p) => a + (p.lines.find((x) => x.sovId === line.id)?.thisPeriod ?? 0), 0);
    const thisPeriod = app.lines.find((x) => x.sovId === line.id)?.thisPeriod ?? 0;
    const completed = previous + thisPeriod;
    return { line, previous, thisPeriod, completed, pct: line.scheduledValue ? (completed / line.scheduledValue) * 100 : 0, balance: line.scheduledValue - completed, retainage: app.releaseRetainage ? 0 : round2(completed * app.retainagePct / 100) };
  });
  const original = (job.sov ?? []).reduce((a, l) => a + l.scheduledValue, 0);
  const contractSum = sov.reduce((a, l) => a + l.scheduledValue, 0);
  const completed = rows.reduce((a, r) => a + r.completed, 0);
  const retainage = app.releaseRetainage ? 0 : round2(completed * app.retainagePct / 100);
  const earnedLessRetainage = completed - retainage;
  const prev = earlier.sort((a, b) => b.appNo - a.appNo)[0];
  const previousCertificates = prev ? payAppMath(db, job, prev).earnedLessRetainage : 0;
  return {
    rows, original, changeOrders: contractSum - original, contractSum, completed, retainage, earnedLessRetainage,
    previousCertificates, currentDue: round2(earnedLessRetainage - previousCertificates), balanceToFinish: contractSum - earnedLessRetainage,
  };
};

export interface CostCodeRow { code: string; name: string; budgetMaterial: number; budgetLabor: number; committed: number; actualMaterial: number; actualLabor: number; projected: number }
export interface JobFinancials {
  contractValue: number;
  approvedCOs: number;
  value: number;
  estimatedCost: number;
  actualLaborCost: number;
  billed: number;
  paid: number;
  retainageHeld: number;
  margin: number;
  marginPct: number;
  approvedHours: number;
  plannedHours: number;
  progress: number;
  materialBudget: number;
  laborBudget: number;
  committed: number;
  actualMaterial: number;
  actualCost: number;
  projectedCost: number;
  projectedMargin: number;
  projectedMarginPct: number;
  costCodes: CostCodeRow[];
}
export const jobFinancials = (db: Database, job: Job): JobFinancials => {
  const ests = db.estimates.filter((e) => job.estimateIds.includes(e.id));
  const contractValue = ests.reduce((a, e) => a + estimateTotals(e).total, 0);
  const estCost = ests.reduce((a, e) => a + estimateTotals(e).cost, 0);
  const cos = db.changeOrders.filter((c) => c.jobId === job.id && c.status === 'Approved');
  const approvedCOs = cos.reduce((a, c) => a + coTotals(c).sell, 0);
  const coCost = cos.reduce((a, c) => a + coTotals(c).cost, 0);
  const entries = db.timeEntries.filter((t) => t.jobId === job.id && t.status === 'Approved');
  const approvedMin = entries.reduce((a, t) => a + timeSplit(t).total, 0);
  const tasks = db.tasks.filter((t) => t.jobId === job.id);
  // Overtime is counted over each person's whole day, so a day split between jobs is costed right.
  const days = new Set(entries.map((t) => `${t.memberId}|${t.date}`));
  const splits = daySplits(db.timeEntries.filter((t) => t.status === 'Approved' && days.has(`${t.memberId}|${t.date}`)));
  const entryCost = (t: TimeEntry) => {
    const m = db.members.find((x) => x.id === t.memberId);
    const s = splits.get(t.id) ?? timeSplit(t);
    return ((s.regular + s.overtime * 1.5) / 60) * (m?.hourlyCost ?? 35);
  };
  const actualLaborCost = entries.reduce((a, t) => a + entryCost(t), 0);

  const invs = db.invoices.filter((i) => i.jobId === job.id && i.status !== 'Void' && i.status !== 'Draft');
  const apps = (db.payApps ?? []).filter((p) => p.jobId === job.id && p.status !== 'Draft');
  const appDue = (p: PayApp) => payAppMath(db, job, p).currentDue;
  const billed = invs.reduce((a, i) => a + invoiceTotals(i).total, 0) + apps.reduce((a, p) => a + appDue(p), 0);
  const paid = invs.filter((i) => i.status === 'Paid').reduce((a, i) => a + invoiceTotals(i).total, 0) + apps.filter((p) => p.status === 'Paid').reduce((a, p) => a + appDue(p), 0);
  const lastApp = apps.sort((a, b) => b.appNo - a.appNo)[0];
  const retainageHeld = lastApp ? payAppMath(db, job, lastApp).retainage : 0;

  // Cost codes: budget from the estimate sections, commitments from POs, actuals from supplier bills and approved time.
  const rows = new Map<string, CostCodeRow>(COST_CODES.map((c) => [c.code, { code: c.code, name: c.name, budgetMaterial: 0, budgetLabor: 0, committed: 0, actualMaterial: 0, actualLabor: 0, projected: 0 }]));
  const row = (code: string) => rows.get(code) ?? rows.get('26-900')!;
  for (const e of ests) for (const l of e.lines) {
    const r = row(costCodeFor(l.section));
    r.budgetMaterial += l.qty * l.unitCost;
    r.budgetLabor += lineLaborHours(l) * e.laborRate;
  }
  for (const c of cos) { const r = row('26-900'); r.budgetMaterial += coTotals(c).material; r.budgetLabor += coTotals(c).labor; }
  const pos = (db.purchaseOrders ?? []).filter((p) => p.jobId === job.id && p.status !== 'Draft');
  for (const p of pos) row(p.costCode).committed += p.lines.reduce((a, l) => a + l.qty * l.unitCost, 0);
  const bills = (db.bills ?? []).filter((b) => b.jobId === job.id);
  for (const b of bills) row(b.costCode).actualMaterial += b.amount;
  // Labor actuals follow the task's cost code when the task names a section; otherwise they spread by labor budget.
  const laborBudget = [...rows.values()].reduce((a, r) => a + r.budgetLabor, 0);
  for (const r of rows.values()) r.actualLabor = laborBudget ? actualLaborCost * (r.budgetLabor / laborBudget) : 0;
  const progress = job.status === 'Completed' ? 100 : taskProgress(tasks);
  for (const r of rows.values()) {
    const mat = Math.max(r.committed, r.actualMaterial, r.budgetMaterial);
    const lab = progress > 5 ? Math.max(r.budgetLabor, r.actualLabor / (progress / 100)) : r.budgetLabor;
    r.projected = mat + lab;
  }
  const costCodes = [...rows.values()].filter((r) => r.budgetMaterial || r.budgetLabor || r.committed || r.actualMaterial);
  const materialBudget = costCodes.reduce((a, r) => a + r.budgetMaterial, 0);
  const actualMaterial = bills.reduce((a, b) => a + b.amount, 0);
  const committed = costCodes.reduce((a, r) => a + r.committed, 0);
  const value = contractValue + approvedCOs;
  const estimatedCost = estCost + coCost;
  const margin = value - estimatedCost;
  const projectedCost = costCodes.reduce((a, r) => a + r.projected, 0);
  return {
    contractValue, approvedCOs, value, estimatedCost, actualLaborCost, billed, paid, retainageHeld, margin,
    marginPct: value ? (margin / value) * 100 : 0,
    approvedHours: approvedMin / 60,
    plannedHours: tasks.reduce((a, t) => a + t.plannedHours, 0),
    progress, materialBudget, laborBudget, committed, actualMaterial,
    actualCost: actualMaterial + actualLaborCost,
    projectedCost, projectedMargin: value - projectedCost, projectedMarginPct: value ? ((value - projectedCost) / value) * 100 : 0,
    costCodes,
  };
};

export const isOverdue = (inv: Invoice, todayISO: string) => inv.status === 'Sent' && inv.dueDate < todayISO;

/** Field roles see their own tasks, time and reports; money stays with the office. */
export const FIELD_ROLES = ['Foreman', 'Journeyman', 'Apprentice'] as const;
export const isFieldRole = (r: string) => (FIELD_ROLES as readonly string[]).includes(r);
export type FieldRole = (typeof FIELD_ROLES)[number];

/** What each Field App role can do by default. Nobody in the field sees prices, costs, margins or billing.
 *  An owner or admin can turn any of these on or off per field role (Team > Roles & permissions); see `can`. */
export const FIELD_ACCESS = {
  seeCrew: { label: 'See the whole crew’s tasks and time on their jobs', roles: ['Foreman'] },
  manageTasks: { label: 'Add, edit and remove tasks', roles: ['Foreman'] },
  completeTask: { label: 'Mark a task complete', roles: ['Foreman', 'Journeyman'] },
  approveTime: { label: 'Approve or reject the crew’s time', roles: ['Foreman'] },
  dailyReport: { label: 'File the daily report', roles: ['Foreman'] },
  writeTM: { label: 'Write a T&M ticket', roles: ['Foreman', 'Journeyman'] },
  signTM: { label: 'Collect the GC’s signature on a T&M ticket', roles: ['Foreman'] },
  inspections: { label: 'Record inspection results', roles: ['Foreman'] },
  receiveMaterial: { label: 'Receive material against a purchase order', roles: ['Foreman'] },
  setFence: { label: 'Set a job’s check-in fence where they’re standing', roles: ['Foreman'] },
} satisfies Record<string, { label: string; roles: FieldRole[] }>;
export type FieldPermission = keyof typeof FIELD_ACCESS;
export const FIELD_PERMISSIONS = Object.keys(FIELD_ACCESS) as FieldPermission[];
/** Every field role can check in and out, tick steps, log and see its own time, and view its jobs, schedule and tools. */
export const FIELD_BASICS = ['Check in and out on site', 'Tick off task steps', 'Log and see their own time', 'See their jobs, schedule, inspections and electrical tools'];

/** The role default for one permission, ignoring any company changes. */
export const roleDefault = (role: string, p: FieldPermission) => !isFieldRole(role) || (FIELD_ACCESS[p].roles as string[]).includes(role);
/** Office roles can do everything; field roles get FIELD_ACCESS, changed by the company's overrides where an admin set one. */
export const can = (role: string, p: FieldPermission, overrides?: PermissionOverrides | null) => {
  if (!isFieldRole(role)) return true;
  const o = overrides?.[role as FieldRole]?.[p];
  return typeof o === 'boolean' ? o : roleDefault(role, p);
};

/** Keep only real field roles and permissions, store only the cells that differ from the default, and drop everything else. */
export function cleanOverrides(input: unknown): PermissionOverrides {
  const out: PermissionOverrides = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const role of FIELD_ROLES) {
    const row = (input as Record<string, unknown>)[role];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const p of FIELD_PERMISSIONS) {
      const v = (row as Record<string, unknown>)[p];
      if (typeof v === 'boolean' && v !== roleDefault(role, p)) (out[role] ??= {})[p] = v;
    }
  }
  return out;
}
/** How many cells an admin has changed from the defaults. */
export const overrideCount = (o?: PermissionOverrides | null) => Object.values(o ?? {}).reduce((n, row) => n + Object.keys(row ?? {}).length, 0);

export const TRIAL_DAYS = 14;

/** Feet between two points (haversine). */
export function distanceFt(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 20_902_231; // earth radius in feet
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

/** A check-in that has been open this long almost certainly means someone forgot to check out. */
export const STALE_CLOCK_IN_HOURS = 14;

/**
 * The time a phone says something happened, kept only if it is believable: not ahead of now, and not older than a
 * phone could sit offline (a week at a remote site). Older than that, the phone's clock is wrong and now is used.
 */
export const PHONE_QUEUE_DAYS = 7;
export function phoneTime(at: unknown, now = Date.now()): string {
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t <= now + 5 * 60_000 && t >= now - PHONE_QUEUE_DAYS * 24 * 3_600_000 ? new Date(Math.min(t, now)).toISOString() : new Date(now).toISOString();
}

/** Timecards a one-tap "approve all" may approve: submitted, with no change request still waiting for a decision. */
export const quickApprovable = (time: TimeEntry[]) => time.filter((t) => t.status === 'Submitted' && !t.changeRequest);
