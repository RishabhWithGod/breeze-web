// Guided walkthroughs: "how do I…" answers that happen on the page itself. Breezy flies to each
// menu link, tab or button in turn and says what to do in a callout beside it; the user does the
// clicking, so they learn the way and need him less next time.
//
// A target is a CSS selector, optionally followed by `::text` to pick the match whose text
// contains that text (case-insensitive). A list means "the first one found".

export type WalkStep = {
  /** Where the step happens. Exact path, or ending in `/*` for any page under it. */
  at: string;
  target: string | string[];
  say: string;
  /** 'click' (default) moves on when the user clicks the target; 'next' waits for the Next button. */
  advance?: 'click' | 'next';
};

export type Walk = {
  id: string;
  label: string;
  /** Short "where it lives" line for repeat visits, e.g. "Billing → New invoice". */
  route: string;
  keywords: string;
  /** Shown after the last step. */
  done: string;
  steps: WalkStep[];
  officeOnly?: boolean;
  /** Menu group, for the "everything I can show you" list. */
  area: string;
};

const ACTION = '.page-head .actions .btn-primary';
const tab = (label: string) => `[role="tab"]::${label}`;

export const WALKS: Walk[] = [
  // Preconstruction
  { id: 'add-client', area: 'Preconstruction', officeOnly: true, label: 'Add a client', route: 'Clients → Add client',
    keywords: 'add new client customer gc general contractor owner homeowner company contact',
    steps: [{ at: '/clients', target: ACTION, say: 'Click Add client.' }],
    done: 'A company name and one contact is enough. Their billing terms follow every estimate and invoice.' },
  { id: 'add-project', area: 'Preconstruction', officeOnly: true, label: 'Start a project or bid', route: 'Projects → Add project',
    keywords: 'add new project bid opportunity due date addenda',
    steps: [{ at: '/projects', target: ACTION, say: 'Click Add project.' }],
    done: 'Add the bid due date and I’ll remind you before it’s due.' },
  { id: 'takeoff', area: 'Preconstruction', officeOnly: true, label: 'Run an AI takeoff', route: 'AI Takeoff → drop the PDF set',
    keywords: 'takeoff ai upload drawings plans pdf set count devices fixtures sheets',
    steps: [{ at: '/takeoffs', target: ['.hero-drop', ACTION], say: 'Drop the whole PDF set here, or click to pick it. I’ll find the electrical sheets.' }],
    done: 'Most sets take a few minutes. You approve every line, starting with the amber ones.' },
  { id: 'new-estimate', area: 'Preconstruction', officeOnly: true, label: 'Price an estimate', route: 'Estimates → New estimate',
    keywords: 'new estimate price bid quote proposal markup',
    steps: [{ at: '/estimates', target: ACTION, say: 'Click New estimate.' }],
    done: 'Start from a signed-off takeoff and the counts come across on their own.' },

  // Field operations
  { id: 'create-job', area: 'Field operations', officeOnly: true, label: 'Create a job', route: 'Jobs → Create job',
    keywords: 'create new job won contract start work',
    steps: [{ at: '/jobs', target: ACTION, say: 'Click Create job.' }],
    done: 'Pick the approved estimate and its budget comes across.' },
  { id: 'add-task', area: 'Field operations', label: 'Assign a task', route: 'Tasks → Add task',
    keywords: 'add new task assign todo to-do due',
    steps: [{ at: '/tasks', target: ACTION, say: 'Click Add task.' }],
    done: 'Give it an owner and a due date. Overdue ones show up on the dashboard.' },
  { id: 'change-order', area: 'Field operations', officeOnly: true, label: 'Write a change order', route: 'Change orders → New change order',
    keywords: 'change order co extra work scope added gc approval',
    steps: [{ at: '/change-orders', target: ACTION, say: 'Click New change order.' }],
    done: 'Attach the RFI or photos. GCs approve faster with backup.' },
  { id: 'log-time', area: 'Field operations', label: 'Log hours', route: 'Time → Log time',
    keywords: 'log time hours timecard timesheet clock',
    steps: [{ at: '/time', target: ACTION, say: 'Click Log time.' }],
    done: 'Pick the job, the hours and what you worked on.' },
  { id: 'approve-time', area: 'Field operations', officeOnly: true, label: 'Approve timecards', route: 'Time → To approve',
    keywords: 'approve timecards time hours crew submitted',
    steps: [{ at: '/time', target: tab('To approve'), say: 'Click To approve to see what the crew sent in.' }],
    done: 'Check the hours and approve them. Approved hours feed job cost.' },

  // Finance
  { id: 'new-invoice', area: 'Finance', officeOnly: true, label: 'Send an invoice', route: 'Billing → New invoice',
    keywords: 'create new invoice bill client send',
    steps: [{ at: '/billing', target: ACTION, say: 'Click New invoice.' }],
    done: 'Pick the job or change order. For progress billing on a contract, use a pay application instead.' },
  { id: 'overdue', area: 'Finance', officeOnly: true, label: 'Find late invoices', route: 'Billing → Overdue',
    keywords: 'overdue late unpaid invoices past due collect',
    steps: [{ at: '/billing', target: tab('Overdue'), say: 'Click Overdue.' }],
    done: 'Open one to send a reminder. A friendly nudge usually does it.' },
  { id: 'pay-app', area: 'Finance', officeOnly: true, label: 'Bill a pay application', route: 'Jobs → the job → Billing → New pay application',
    keywords: 'pay app application aia g702 g703 progress billing retainage schedule values',
    steps: [
      { at: '/jobs', target: '.page tbody tr.click', say: 'Pay apps live on the job. Click the job you’re billing.' },
      { at: '/jobs/*', target: tab('Billing'), say: 'Click the Billing tab.' },
      { at: '/jobs/*', target: ['.card-head .btn-primary::pay application', '.card-head .btn-primary::Open', '.btn-primary::progress billing'], say: 'Click here to start this period’s pay application.' },
    ],
    done: 'Enter the work completed on each line. Retainage is worked out for you.' },
  { id: 'new-po', area: 'Finance', officeOnly: true, label: 'Order material (PO)', route: 'Purchasing → New purchase order',
    keywords: 'purchase order po buy order material supplier gear',
    steps: [{ at: '/purchasing', target: ACTION, say: 'Click New purchase order.' }],
    done: 'You can pull the lines straight from the job’s estimate.' },

  // Resources
  { id: 'price-list', area: 'Resources', officeOnly: true, label: 'Update material prices', route: 'Price list → Add item or Import CSV',
    keywords: 'update material price list prices copper wire commodities cost import csv',
    steps: [
      { at: '/commodities', target: '.page-head .actions .btn-secondary::Import', say: 'Got a supplier price sheet? Import CSV reads it in.', advance: 'next' },
      { at: '/commodities', target: ACTION, say: 'Or click Add item for a single price.' },
    ],
    done: 'Copper moves weekly. Update wire before any big bid.' },
  { id: 'voltage-drop', area: 'Resources', label: 'Voltage drop calc', route: 'Electrical tools → Voltage drop',
    keywords: 'voltage drop vd calculator wire size distance',
    steps: [{ at: '/tools', target: 'a[href="/tools/voltage"]', say: 'Click Voltage drop.' }],
    done: 'Keep branch circuits under 3%. You can also just ask me, like “voltage drop 20A 150ft #12”.' },
  { id: 'conduit-fill', area: 'Resources', label: 'Conduit fill calc', route: 'Electrical tools → Conduit fill',
    keywords: 'conduit fill pipe emt raceway calculator',
    steps: [{ at: '/tools', target: 'a[href="/tools/conduit"]', say: 'Click Conduit fill.' }],
    done: 'Over 40% for three or more wires is a no-go per Chapter 9, Table 1.' },

  // Company
  { id: 'invite', area: 'Company', officeOnly: true, label: 'Invite a team member', route: 'Team → Invite member',
    keywords: 'invite add user member employee crew foreman office login',
    steps: [{ at: '/team', target: ACTION, say: 'Click Invite member.' }],
    done: 'Pick their role first. Field roles never see pricing.' },
  { id: 'labor-rate', area: 'Company', officeOnly: true, label: 'Set your labor rate', route: 'Settings → Company → Default labor rate',
    keywords: 'labor rate hourly default markup overhead settings',
    steps: [
      { at: '/settings', target: tab('Company'), say: 'Labor rates are under Settings, on the Company tab.' },
      { at: '/settings', target: '.field::Default labor rate', say: 'Here’s your default labor rate. A client’s own rate wins over it.', advance: 'next' },
    ],
    done: 'New estimates and change orders use it from now on.' },
  { id: 'quickbooks', area: 'Company', officeOnly: true, label: 'Connect QuickBooks', route: 'Settings → Integrations',
    keywords: 'quickbooks qbo accounting export sync integration xero',
    steps: [
      { at: '/settings', target: tab('Integrations'), say: 'Click Integrations.' },
      { at: '/settings', target: '.card::QuickBooks', say: 'QuickBooks lives here. You can export in its import format today.', advance: 'next' },
    ],
    done: 'Export, then in QuickBooks use Settings (gear) → Import data.' },
  { id: 'plan', area: 'Company', officeOnly: true, label: 'Change plan or seats', route: 'Settings → Plan & billing',
    keywords: 'plan subscription seats upgrade billing payment card',
    steps: [{ at: '/settings', target: tab('Plan'), say: 'Click Plan & billing.' }],
    done: 'Your plan, seats and card are all here.' },
  { id: 'search', area: 'Getting around', label: 'Find anything fast', route: 'Search, or Ctrl K',
    keywords: 'search find look up jump go to job client estimate ctrl k',
    steps: [{ at: '*', target: '.topbar .search', say: 'Search finds any job, client or estimate. Ctrl K (Cmd K on a Mac) opens it from any page.', advance: 'next' }],
    done: 'Try typing a job number.' },
];

export const MENU: Record<string, { label: string; group: string }> = {
  '/': { label: 'Dashboard', group: '' }, '/clients': { label: 'Clients', group: 'Preconstruction' }, '/projects': { label: 'Projects', group: 'Preconstruction' },
  '/takeoffs': { label: 'AI Takeoff', group: 'Preconstruction' }, '/estimates': { label: 'Estimates', group: 'Preconstruction' },
  '/jobs': { label: 'Jobs', group: 'Field operations' }, '/tasks': { label: 'Tasks', group: 'Field operations' }, '/schedule': { label: 'Schedule', group: 'Field operations' },
  '/field': { label: 'Field App', group: 'Field operations' }, '/change-orders': { label: 'Change orders', group: 'Field operations' }, '/time': { label: 'Time', group: 'Field operations' },
  '/billing': { label: 'Billing', group: 'Finance' }, '/purchasing': { label: 'Purchasing', group: 'Finance' },
  '/commodities': { label: 'Price list', group: 'Resources' }, '/tools': { label: 'Electrical tools', group: 'Resources' },
  '/team': { label: 'Team', group: 'Company' }, '/settings': { label: 'Settings', group: 'Company' },
};

/** Does the current path satisfy a step's `at`? */
export function onStepPage(at: string, path: string) {
  if (at === '*') return true;
  if (at.endsWith('/*')) return path.startsWith(at.slice(0, -1)) && path.length > at.length - 1;
  return path === at;
}

/** Find a target on the page: visible, and not inside Breezy himself. */
export function findTarget(target: string | string[]): HTMLElement | null {
  for (const t of Array.isArray(target) ? target : [target]) {
    const [sel, text] = t.split('::');
    const all = [...document.querySelectorAll<HTMLElement>(sel)].filter((el) => visible(el) && !el.closest('.breezy, .breezy-callout'));
    const hit = text ? all.find((el) => el.textContent?.toLowerCase().includes(text.toLowerCase())) : all[0];
    if (hit) return hit;
  }
  return null;
}

export function visible(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth;
}

/** Best walkthrough for a question, by keyword overlap. */
export function matchWalk(words: string[], walks: Walk[]): { walk: Walk; score: number } | null {
  let best: { walk: Walk; score: number } | null = null;
  for (const w of walks) {
    const hay = `${w.label} ${w.keywords}`.toLowerCase();
    const score = words.reduce((n, x) => n + (hay.includes(x) ? (x.length > 4 ? 1.2 : 1) : 0), 0);
    if (score > 0 && (!best || score > best.score)) best = { walk: w, score };
  }
  return best;
}

/** "How do I…", "where is…", "show me…": questions answered by going there, not by talking. */
export const HOW_TO = /^(how (do|can|would|should|to)|how'?s|where('?s| is| are| do| can| would| to)|show me|take me|walk me|guide me|teach me|help me|i (want|need) to|can you show|can i|find)\b/;
