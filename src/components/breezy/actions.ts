// Breezy's smarts that don't need AI: job warnings from the numbers the portal already has, drafts it can make
// for you (always after you confirm, never sent), and quick field calcs answered right in the bubble.
import { invoiceTotals, jobFinancials } from '@/api/calc';
import type { ChangeOrder, Database, Estimate, Invoice, Job, Takeoff } from '@/api/types';
import { money, today } from '@/lib/format';

export type Warning = { page: string; text: string; to: string; label: string; say: string };

/** Jobs burning labor faster than they progress, and draft estimates priced well under the usual markup. */
export function jobWarnings(db: Database): Warning[] {
  const out: Warning[] = [];
  for (const job of db.jobs.filter((j) => j.status === 'In Progress')) {
    const f = jobFinancials(db, job);
    if (f.laborBudget <= 0) continue;
    const used = (f.actualLaborCost / f.laborBudget) * 100;
    if (f.value > 0 && f.progress >= 10 && f.projectedCost > f.value) {
      out.push({ page: 'jobs', to: `/jobs/${job.id}`, label: `See job ${job.number} costs`,
        text: `Job ${job.number} is projected to cost ${money(f.projectedCost, 0)} against a ${money(f.value, 0)} contract.`,
        say: `Here’s ${job.name}. The cost code table shows which codes are running over; extra scope there is a change order.` });
    }
    if (used >= 20 && used > f.progress + 15) {
      out.push({ page: 'jobs', to: `/jobs/${job.id}`, label: `Check job ${job.number}`,
        text: `Job ${job.number} has used ${Math.round(used)}% of its labor budget but is only ${Math.round(f.progress)}% complete.`,
        say: `Here’s ${job.name}. Look at the cost codes: if the extra hours are out-of-scope work, that’s a change order.` });
    }
  }
  const approved = db.estimates.filter((e) => e.status === 'Approved');
  if (approved.length >= 2) {
    const avg = approved.reduce((a, e) => a + e.markupPct, 0) / approved.length;
    for (const e of db.estimates.filter((x) => x.status === 'Draft' && x.markupPct < avg - 5)) {
      out.push({ page: 'estimates', to: `/estimates/${e.id}`, label: `Open ${e.number}`,
        text: `${e.number} has ${e.markupPct}% markup. Your approved estimates average ${Math.round(avg)}%.`,
        say: 'Here it is. If the low markup is on purpose, ignore me; otherwise bump it before you send.' });
    }
  }
  return out;
}

/** A polite past-due reminder the user can paste into an email. Nothing is sent. */
export function reminderText(db: Database, inv: Invoice): string {
  const client = db.clients.find((c) => c.id === inv.clientId);
  const company = db.account?.company.name ?? 'our team';
  const days = Math.max(1, Math.round((Date.parse(today()) - Date.parse(inv.dueDate)) / 86_400_000));
  return `Hi ${client?.contactName?.split(' ')[0] || 'there'}, a friendly reminder that invoice #${inv.number} for ${money(invoiceTotals(inv).total)} was due ${inv.dueDate} (${days} day${days === 1 ? '' : 's'} ago). `
    + `If it’s already on its way, thank you. If anything is holding it up, just reply and we’ll sort it out. Thanks, ${company}`;
}

/** "draft a change order for job 1042: add 4 receptacles, 6 hours" → the job, a title and labor hours. */
export function parseChangeOrder(text: string, db: Database, currentJobId: string | null) {
  if (!/\b(change order|co)\b/i.test(text) || !/\b(draft|create|new|make|start|write)\b/i.test(text)) return null;
  const num = text.match(/\bjob\s*#?\s*([\w-]+)/i)?.[1];
  const job: Job | undefined = (num && db.jobs.find((j) => j.number.toLowerCase() === num.toLowerCase() || j.number.endsWith(num)))
    || db.jobs.find((j) => j.id === currentJobId)
    || db.jobs.find((j) => j.status === 'In Progress');
  if (!job) return null;
  const hours = Number(text.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/i)?.[1] ?? 0);
  const after = text.split(/[:\-–]\s*/).slice(1).join(' - ').replace(/,?\s*\d+(\.\d+)?\s*(hours?|hrs?|h)\b/i, '').trim();
  const title = after ? after[0].toUpperCase() + after.slice(1) : 'Added scope';
  const project = db.projects.find((p) => p.id === job.projectId);
  const client = db.clients.find((c) => c.id === project?.clientId);
  return {
    job,
    data: {
      jobId: job.id, title, reason: 'Drafted by Breezy. Add why the scope changed.', requestedBy: '', materials: [],
      laborHours: hours, laborRate: client?.laborRate ?? db.account?.company.defaultLaborRate ?? 50, markupPct: db.account?.company.defaultMarkupPct ?? 15,
    },
  };
}

/* ------------------------------------------------------------------ field calcs */

// Circular mils, copper and aluminum K (ohm-cmil/ft at 75°C), NEC Chapter 9 Table 8.
const CM: Record<string, number> = { '14': 4110, '12': 6530, '10': 10380, '8': 16510, '6': 26240, '4': 41740, '3': 52620, '2': 66360, '1': 83690, '1/0': 105600, '2/0': 133100, '3/0': 167800, '4/0': 211600 };
// NEC 314.16(B): cubic inches per conductor.
const BOX: Record<string, number> = { '18': 1.5, '16': 1.75, '14': 2.0, '12': 2.25, '10': 2.5, '8': 3.0, '6': 5.0 };

const awg = (t: string) => t.match(/#\s*(\d\/0|\d+)|(\d\/0|\d+)\s*(?:awg|ga)\b/i)?.slice(1).find(Boolean);

/** Voltage drop and box fill, answered in the bubble. Null when the question isn't a calc. */
export function calcAnswer(text: string): string | null {
  const t = text.toLowerCase();
  if (/voltage drop|\bvd\b|volt drop/.test(t)) {
    const amps = Number(t.match(/(\d+(?:\.\d+)?)\s*(?:a|amps?)\b/)?.[1]);
    const feet = Number(t.match(/(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')/)?.[1]);
    const volts = Number(t.match(/(\d+)\s*(?:v|volts?)\b/)?.[1] ?? 120);
    const size = awg(t);
    if (!amps || !feet || !size || !CM[size]) return 'Give me amps, one-way length and wire size, like: voltage drop 20A 150 ft #12 120V. I assume copper, single phase unless you say aluminum or 3 phase.';
    const k = /alum|\bal\b/.test(t) ? 21.2 : 12.9;
    const three = /3\s*(?:ph|phase)|three phase/.test(t);
    const vd = ((three ? Math.sqrt(3) : 2) * k * amps * feet) / CM[size];
    const pct = (vd / volts) * 100;
    const order = ['14', '12', '10', '8', '6', '4', '3', '2', '1', '1/0', '2/0', '3/0', '4/0'];
    const fix = order.slice(order.indexOf(size) + 1).find((z) => (((three ? Math.sqrt(3) : 2) * k * amps * feet) / CM[z] / volts) * 100 <= 3);
    const fixPct = fix ? (((three ? Math.sqrt(3) : 2) * k * amps * feet) / CM[fix] / volts) * 100 : 0;
    const up = fix ? ` Going to ${fix.includes('/') ? '' : '#'}${fix} brings it to ${fixPct.toFixed(1)}%.` : ' Even 4/0 won’t get it under 3%; look at a higher voltage or a shorter run.';
    const verdict = pct <= 3 ? 'That’s within the 3% recommendation.' : (pct <= 5 ? 'Over 3% for a branch circuit; fine only if the feeder drop keeps the total under 5%.' : 'Too much.') + up;
    return `${size.includes('/') ? '' : '#'}${size} ${k > 13 ? 'aluminum' : 'copper'}, ${amps} A over ${feet} ft at ${volts} V${three ? ' three phase' : ''}: about ${vd.toFixed(1)} V drop (${pct.toFixed(1)}%). ${verdict}`;
  }
  if (/box fill/.test(t)) {
    const size = awg(t) ?? '12';
    const per = BOX[size];
    const n = Number(t.match(/(\d+)\s*(?:#?\s*\d+\s*)?(?:wires?|conductors?)/)?.[1] ?? t.match(/(\d+)\s*#\s*\d+/)?.[1]);
    if (!per || !n) return 'Tell me the conductors and wire size, plus devices, clamps and grounds, like: box fill 6 #12 wires, 2 devices, clamps, grounds.';
    const devices = Number(t.match(/(\d+)\s*(?:devices?|receptacles?|switch(?:es)?)/)?.[1] ?? 0);
    const clamps = /clamp/.test(t) ? 1 : 0;
    const grounds = /ground/.test(t) ? 1 : 0;
    const vol = (n + devices * 2 + clamps + grounds) * per;
    return `${n} #${size} conductors${devices ? `, ${devices} device${devices > 1 ? 's' : ''} (2 each)` : ''}${clamps ? ', internal clamps (1)' : ''}${grounds ? ', grounds (1 total)' : ''} at ${per} cu in each: you need ${vol.toFixed(2)} cu in (NEC 314.16). A 4" square 1-1/2" deep box is 21 cu in; 2-1/8" deep is 30.3.`;
  }
  if (/conduit fill|fill.*\bemt\b|\bemt\b.*fill|how many.*(?:in|fit).*\b(?:emt|conduit|pipe)\b/.test(t)) return conduitFill(t);
  if (/\bbreaker\b|load calc|\bkw\b|\bkva\b|\bwatts?\b|\d\s*w\b|what size (?:wire|breaker)/.test(t)) return loadCalc(t);
  return null;
}

// NEC Chapter 9 Table 5: THHN/THWN-2 conductor area, sq in.
const THHN: Record<string, number> = { '14': 0.0097, '12': 0.0133, '10': 0.0211, '8': 0.0366, '6': 0.0507, '4': 0.0824, '3': 0.0973, '2': 0.1158, '1': 0.1562, '1/0': 0.1855, '2/0': 0.2223, '3/0': 0.2679, '4/0': 0.3237 };
// NEC Chapter 9 Table 4: EMT total internal area, sq in.
const EMT: [string, number][] = [['1/2', 0.304], ['3/4', 0.533], ['1', 0.864], ['1-1/4', 1.496], ['1-1/2', 2.036], ['2', 3.356], ['2-1/2', 5.858], ['3', 8.846], ['3-1/2', 11.545], ['4', 14.753]];

function conduitFill(t: string): string {
  const groups = [...t.matchAll(/(\d+)\s*(?:x\s*)?#\s*(\d\/0|\d+)/g)].map((m) => ({ n: +m[1], size: m[2] })).filter((g) => THHN[g.size]);
  if (!groups.length) return 'Tell me the wires and the pipe, like: conduit fill 9 #12 and 3 #10 THHN in 3/4 EMT. I use NEC Chapter 9 tables for THHN in EMT.';
  const count = groups.reduce((a, g) => a + g.n, 0);
  const area = groups.reduce((a, g) => a + g.n * THHN[g.size], 0);
  const limit = count === 1 ? 0.53 : count === 2 ? 0.31 : 0.4;
  const pipe = t.match(/(\d-\d\/\d|\d\/\d|\d(?:\.\d)?)\s*(?:"|in(?:ch)?\b|inch)?\s*(?:emt|conduit|pipe)/)?.[1]?.replace('.5', '-1/2');
  const smallest = EMT.find(([, a]) => a * limit >= area);
  const what = `${groups.map((g) => `${g.n} #${g.size}`).join(' + ')} THHN is ${area.toFixed(4)} sq in`;
  const rule = `(${Math.round(limit * 100)}% fill for ${count === 1 ? 'one wire' : count === 2 ? 'two wires' : 'three or more'}, NEC Chapter 9 Table 1)`;
  const best = smallest ? `Smallest EMT that works: ${smallest[0]}".` : 'That’s more than 4" EMT allows; split it into two runs.';
  const given = pipe && EMT.find(([s]) => s === pipe);
  if (given) {
    const pct = (area / given[1]) * 100;
    return `${what}, ${pct.toFixed(0)}% of ${given[0]}" EMT. ${pct <= limit * 100 ? 'That fits' : 'That’s over the limit'} ${rule}. ${best}`;
  }
  return `${what} ${rule}. ${best}`;
}

const BREAKERS = [15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100, 110, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500, 600];
// NEC 310.16, copper THHN at 75°C, with the 240.4(D) small-conductor limits on #14 to #10.
const WIRE: [string, number][] = [['14', 15], ['12', 20], ['10', 30], ['8', 50], ['6', 65], ['4', 85], ['3', 100], ['2', 115], ['1', 130], ['1/0', 150], ['2/0', 175], ['3/0', 200], ['4/0', 230], ['250 kcmil', 255], ['300 kcmil', 285], ['350 kcmil', 310], ['500 kcmil', 380]];

function loadCalc(t: string): string {
  const kw = t.match(/(\d+(?:\.\d+)?)\s*(kw|kva)\b/);
  const w = t.match(/(\d+(?:\.\d+)?)\s*(?:w|watts?|va)\b/);
  const a = t.match(/(\d+(?:\.\d+)?)\s*(?:a|amps?)\b/);
  const volts = Number(t.match(/(\d+)\s*(?:v|volts?)\b/)?.[1] ?? 240);
  const three = /3\s*(?:ph|phase)|three phase/.test(t);
  const watts = kw ? +kw[1] * 1000 : w ? +w[1] : 0;
  const amps = watts ? watts / (volts * (three ? Math.sqrt(3) : 1)) : a ? +a[1] : 0;
  if (!amps) return 'Give me the load and voltage, like: breaker for 9.6 kW at 240V, or load calc 45 kVA 208V 3 phase. Say continuous if it runs 3 hours or more.';
  const continuous = /continuous|heater|heat|ev\b|charger|lighting/.test(t);
  const need = amps * (continuous ? 1.25 : 1);
  const breaker = BREAKERS.find((b) => b >= need - 0.01) ?? 0;
  const wire = WIRE.find(([, cap]) => cap >= breaker);
  return `${watts ? `${(watts / 1000).toFixed(watts % 1000 ? 1 : 0)} ${kw?.[2] === 'kva' ? 'kVA' : 'kW'} at ${volts} V${three ? ' three phase' : ''} draws ${amps.toFixed(1)} A. ` : ''}`
    + `${continuous ? `As a continuous load that’s ${need.toFixed(1)} A at 125% (210.20). ` : ''}`
    + (breaker ? `Use a ${breaker} A breaker${wire ? ` with #${wire[0]} copper THHN at 75°C (310.16)` : ''}.` : 'That’s over 600 A; it needs an engineered service.')
    + `${continuous ? '' : ' If it runs 3 hours or more, say continuous and I’ll size it at 125%.'} Check the equipment nameplate; it wins over this.`;
}

/* ------------------------------------------------------------------ more checks */

/** Draft estimate lines priced differently from today's price list (more than 5% either way). */
export function stalePrices(db: Database): { est: Estimate; lines: Estimate['lines']; changed: number }[] {
  return db.estimates.filter((e) => e.status === 'Draft' && !e.jobId).map((est) => {
    let changed = 0;
    const lines = est.lines.map((l) => {
      const c = l.commodityId ? db.commodities.find((x) => x.id === l.commodityId) : null;
      if (!c || !l.unitCost || Math.abs(c.unitCost - l.unitCost) / l.unitCost <= 0.05) return l;
      changed++;
      return { ...l, unitCost: c.unitCost };
    });
    return { est, lines, changed };
  }).filter((x) => x.changed > 0);
}

/** Change orders sitting with the client for a week or more. */
export function staleChangeOrders(db: Database): { co: ChangeOrder; days: number }[] {
  const now = Date.parse(today());
  return db.changeOrders.filter((c) => c.status === 'Submitted').map((co) => {
    const sent = co.history.find((h) => /submit/i.test(h.text))?.at ?? co.createdAt;
    return { co, days: Math.floor((now - Date.parse(sent.slice(0, 10))) / 86_400_000) };
  }).filter((x) => x.days >= 7).sort((a, b) => b.days - a.days);
}

export function coFollowUp(db: Database, co: ChangeOrder, days: number): string {
  const job = db.jobs.find((j) => j.id === co.jobId);
  const project = db.projects.find((p) => p.id === job?.projectId);
  const client = db.clients.find((c) => c.id === project?.clientId);
  return `Hi ${client?.contactName?.split(' ')[0] || 'there'}, following up on ${co.number}, “${co.title}”${job ? ` on ${job.name}` : ''}, sent ${days} days ago. `
    + `The crew is ready to go once it’s approved. If you need backup, I can send the RFI, photos or a breakdown today. Thanks, ${db.account?.company.name ?? 'our team'}`;
}

/** Crew on jobs in progress with no time logged for the last workday. Quiet when nobody logs time yet. */
export function missingTime(db: Database): { day: string; names: string[] } | null {
  const d = new Date(today() + 'T12:00:00');
  do d.setDate(d.getDate() - 1); while (d.getDay() === 0 || d.getDay() === 6);
  const day = d.toISOString().slice(0, 10);
  const recent = db.timeEntries.filter((t) => t.date >= new Date(d.getTime() - 14 * 86_400_000).toISOString().slice(0, 10));
  if (!recent.length) return null;
  const crew = new Set(db.jobs.filter((j) => j.status === 'In Progress').flatMap((j) => j.memberIds));
  const logged = new Set(db.timeEntries.filter((t) => t.date === day).map((t) => t.memberId));
  const active = new Set(recent.map((t) => t.memberId));
  const names = db.members.filter((m) => crew.has(m.id) && active.has(m.id) && !logged.has(m.id)).map((m) => m.name);
  return names.length ? { day: d.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' }), names } : null;
}

/** The least certain AI lines on a takeoff, with the likely reason for each. */
export function amberItems(t: Takeoff): string {
  const items = t.detections.filter((d) => d.status === 'pending' && d.confidence < 0.8).sort((a, b) => a.confidence - b.confidence);
  if (!items.length) return 'Nothing amber here. Every line is above 80% confidence, so a quick scan and Approve is enough.';
  const why = (d: Takeoff['detections'][number]) =>
    d.qty !== d.aiQty ? 'you already changed the count, so confirm it against the sheet'
      : !d.commodityId ? 'it didn’t match anything in your price list, so it won’t price until you map it'
        : d.pages.length > 1 ? `the count is split across ${d.pages.length} sheets, so check for doubles at match lines`
          : d.confidence < 0.5 ? 'the symbol likely isn’t in the legend, so the AI matched it by shape only'
            : 'it looks close to another symbol, so spot-check a few';
  const top = items.slice(0, 3).map((d) => `${d.name} (${Math.round(d.confidence * 100)}%): ${why(d)}`).join('. ');
  return `${items.length} item${items.length === 1 ? '' : 's'} need a look, least certain first. ${top}.`;
}
