// What Breezy says and offers on each page. Guide mode: everything here is written in advance,
// so it works without any AI calls. Selectors point at shared layout pieces (page header,
// primary action, stat tiles, sidebar links) so tours keep working as pages change.

export type Chip =
  | { kind: 'say'; label: string; say: string; keywords?: string }
  | { kind: 'show'; label: string; target: string; say: string; keywords?: string }
  | { kind: 'go'; label: string; to: string; say: string; keywords?: string }
  | { kind: 'tour'; label: string; steps: { target: string; say: string }[]; keywords?: string };

export interface GuidePage {
  key: string;
  name: string;
  match: (path: string) => boolean;
  intro: string;
  fieldIntro?: string;
  chips: Chip[];
  /** Chips hidden from field roles (pricing, billing). */
  officeOnly?: boolean;
}

export const T = {
  action: '.page-head .actions .btn-primary',
  title: '.page-head h1',
  firstCard: '.page .card',
  stat: '.page .stat',
  search: '.topbar .search',
  newMenu: '.topbar .btn-primary',
  nav: (to: string) => `.sidebar a.nav-link[href="${to}"]`,
};

const group = (label: string) => `.sidebar .nav-group[data-group="${label}"]`;

const tourBasics = (what: string): Chip => ({
  kind: 'tour', label: 'Walk me through this page', keywords: 'tour help how start',
  steps: [
    { target: T.title, say: `This is ${what}.` },
    { target: T.action, say: 'The main thing you do here starts with this button.' },
    { target: T.search, say: 'Press Ctrl K (Cmd K on a Mac) anywhere to jump straight to a job, client or estimate.' },
  ],
});

const at = (p: string) => (path: string) => path === p || path.startsWith(p + '/');

export const PAGES: GuidePage[] = [
  {
    key: 'dashboard', name: 'Dashboard', match: (p) => p === '/',
    intro: 'This is your day at a glance. I’ll flag anything that needs you, like takeoffs to review or invoices running late.',
    fieldIntro: 'This is your day. Clock in, log your hours and start T&M tickets from here.',
    chips: [
      // The first tour: one stop per menu section, top to bottom. Each page has its own detailed tour.
      { kind: 'tour', label: 'Take me on a tour of Breeze', keywords: 'tour help start overview app sections menu',
        steps: [
          { target: group('Dashboard'), say: 'Welcome to Breeze! This is the Dashboard: your day at a glance, with anything that needs you and the latest activity.' },
          { target: group('Preconstruction'), say: 'Preconstruction is where work is won: your clients, projects and bids, AI takeoffs from the drawings, and estimates and proposals.' },
          { target: group('Field operations'), say: 'Field operations runs the work: jobs, tasks, the crew schedule, who is on site, change orders and time.' },
          { target: group('Finance'), say: 'Finance is billing and buying: invoices and progress pay apps, and purchase orders.' },
          { target: group('Resources'), say: 'Resources holds your documents, your price list and handy electrical calculators.' },
          { target: group('Company'), say: 'Company is your team, roles and settings, including light or dark mode.' },
          { target: T.search, say: 'That’s the tour! Search finds anything fast. I’ll wait down in the corner. On any page, tap me and pick “Walk me through this page” for the details.' },
        ] },
      { kind: 'tour', label: 'Walk me through the dashboard', keywords: 'tour help dashboard',
        steps: [
          { target: T.stat, say: 'Your headline numbers. Click one to see what’s behind it.' },
          { target: T.newMenu, say: 'New starts anything: a takeoff, estimate, job, invoice and more.' },
          { target: T.search, say: 'Search finds any job, client or estimate. Ctrl K works from any page.' },
        ] },
      { kind: 'go', label: 'Start an AI takeoff', to: '/takeoffs?new=1', say: 'Opening the upload. Drop in the whole drawing set and I’ll find the electrical sheets.', keywords: 'takeoff upload drawings pdf plans' },
    ],
  },
  {
    key: 'clients', name: 'Clients', match: at('/clients'), officeOnly: true,
    intro: 'Add a client once and every project, estimate and invoice pulls their contacts and billing terms from here.',
    chips: [
      { kind: 'show', label: 'How do I add a client?', target: T.action, say: 'Start here. A company name and one contact is enough to get going.', keywords: 'add client new customer gc contractor' },
      tourBasics('your client list: general contractors, owners and homeowners'),
    ],
  },
  {
    key: 'projects', name: 'Projects', match: at('/projects'), officeOnly: true,
    intro: 'Projects are the bids you’re chasing. Keep the drawings, addenda and bid date together here.',
    chips: [
      { kind: 'say', label: 'Project vs job?', say: 'A project is a bid you’re chasing. When you win it, it becomes a job and the estimate becomes the job’s budget.', keywords: 'project job difference bid win' },
      { kind: 'show', label: 'Start a new project', target: T.action, say: 'Here. Add the bid due date so I can remind you.', keywords: 'new project bid' },
    ],
  },
  {
    key: 'takeoffs', name: 'AI Takeoff', match: at('/takeoffs'), officeOnly: true,
    intro: 'Upload a drawing set and I’ll read the electrical sheets and count devices, fixtures and panels. You approve every line.',
    chips: [
      { kind: 'show', label: 'Where do I upload drawings?', target: T.action, say: 'Right here. Drop the whole set, architectural sheets and all. I’ll find the electrical pages myself.', keywords: 'upload drawings pdf plans set takeoff' },
      { kind: 'say', label: 'Why are some items amber?', say: 'Amber means the AI is under 80% sure. It’s usually a symbol that isn’t in the legend, a clouded addendum change, or a count split across two sheets. Check those first.', keywords: 'amber confidence low yellow flagged' },
      { kind: 'say', label: 'How long does a takeoff take?', say: 'Most sets take a few minutes. Big sets with 50+ sheets can take 10 to 15. You can leave the page; the menu badge shows when it’s ready.', keywords: 'how long time minutes wait' },
    ],
  },
  {
    key: 'estimates', name: 'Estimates', match: at('/estimates'), officeOnly: true,
    intro: 'Estimates price out a takeoff with your labor units, material prices and markup, then turn into a proposal.',
    chips: [
      { kind: 'show', label: 'Start an estimate', target: T.action, say: 'Here. You can start from a signed-off takeoff so the counts come across automatically.', keywords: 'new estimate price bid' },
      { kind: 'say', label: 'Where do material prices come from?', say: 'From your Price list. Update a price there and you can reprice any open estimate.', keywords: 'material price cost commodities' },
      { kind: 'go', label: 'Open the price list', to: '/commodities', say: 'Here’s your price list.', keywords: 'price list commodities' },
    ],
  },
  {
    key: 'jobs', name: 'Jobs', match: at('/jobs'),
    intro: 'Jobs are work you’ve won. Each one tracks budget vs actual, the field crew’s progress and billing.',
    fieldIntro: 'These are the jobs you’re on. Open one for drawings, tasks and the daily report.',
    chips: [
      { kind: 'show', label: 'Create a job', target: T.action, say: 'Here. If it came from an estimate, start from the estimate so the budget comes across.', keywords: 'new job create' },
      tourBasics('your job list'),
    ],
  },
  {
    key: 'tasks', name: 'Tasks', match: at('/tasks'),
    intro: 'Tasks keep track of who’s doing what, by when. Overdue ones show up on your dashboard.',
    chips: [{ kind: 'show', label: 'Add a task', target: T.action, say: 'Here. Assign it to someone and give it a due date.', keywords: 'new task assign todo' }],
  },
  {
    key: 'schedule', name: 'Schedule', match: at('/schedule'),
    intro: 'The schedule shows which crew is on which job each day. I’ll point out double-booked crews.',
    chips: [tourBasics('the crew schedule')],
  },
  {
    key: 'field', name: 'Field App', match: (p) => at('/field')(p) || at('/tm')(p),
    intro: 'This is what your crew sees on their phones: clock in, daily reports, photos and T&M tickets.',
    fieldIntro: 'Pick a quick action, or ask me a code or calc question.',
    chips: [
      { kind: 'go', label: 'Start a T&M ticket', to: '/tm/new', say: 'Opening a new T&M ticket. Add what the GC asked for and get the super to sign.', keywords: 'tm t&m time material ticket extra work' },
      { kind: 'go', label: 'Voltage drop calc', to: '/tools/voltage', say: 'Opening the voltage drop calculator. Rule of thumb: keep a branch circuit under 3%.', keywords: 'voltage drop vd wire size distance' },
      { kind: 'go', label: 'Conduit fill calc', to: '/tools/conduit', say: 'Opening conduit fill. Over 40% for three or more wires is a no-go per Chapter 9, Table 1.', keywords: 'conduit fill pipe emt raceway' },
    ],
  },
  {
    key: 'changeorders', name: 'Change orders', match: at('/change-orders'), officeOnly: true,
    intro: 'Price extra work here and send it for approval. Attach the RFI or photos; GCs approve faster with backup.',
    chips: [
      { kind: 'show', label: 'Write a change order', target: T.action, say: 'Here. Start from a T&M ticket if the crew already logged the work.', keywords: 'new change order co extra' },
    ],
  },
  {
    key: 'time', name: 'Time', match: at('/time'),
    intro: 'Timecards from the field land here for approval. Approved hours feed job cost.',
    fieldIntro: 'Log your hours here. Pick the job and what you worked on.',
    chips: [{ kind: 'show', label: 'Log time', target: T.action, say: 'Here. Pick the job, the hours and what you worked on.', keywords: 'log hours time clock timecard' }],
  },
  {
    key: 'billing', name: 'Billing', match: at('/billing'), officeOnly: true,
    intro: 'Invoices and pay applications live here, including retainage. I’ll flag anything running late.',
    chips: [
      { kind: 'show', label: 'Create an invoice', target: T.action, say: 'Here. For progress billing on a contract job, use a pay application instead.', keywords: 'new invoice bill' },
      { kind: 'say', label: 'What is retainage?', say: 'The share of each payment the GC holds back, usually 5 to 10%, until the job is done. Breeze tracks what’s held on every pay app so it doesn’t get forgotten.', keywords: 'retainage retention held' },
    ],
  },
  {
    key: 'purchasing', name: 'Purchasing', match: at('/purchasing'), officeOnly: true,
    intro: 'Purchase orders for material and gear. Watch long-lead items like switchgear closely.',
    chips: [{ kind: 'show', label: 'Create a PO', target: T.action, say: 'Here. You can pull lines straight from an estimate.', keywords: 'purchase order po buy order material' }],
  },
  {
    key: 'commodities', name: 'Price list', match: at('/commodities'), officeOnly: true,
    intro: 'Your material prices. Estimates pull from here, so keep copper and conduit current.',
    chips: [{ kind: 'say', label: 'How often should I update prices?', say: 'Copper moves weekly. Update wire before any big bid, and the rest monthly.', keywords: 'update price copper wire' }],
  },
  {
    key: 'tools', name: 'Electrical tools', match: at('/tools'),
    intro: 'Quick calcs with the NEC reference: voltage drop, conduit fill, circuits and measuring.',
    chips: [
      { kind: 'go', label: 'Voltage drop', to: '/tools/voltage', say: 'Opening voltage drop.', keywords: 'voltage drop vd' },
      { kind: 'go', label: 'Conduit fill', to: '/tools/conduit', say: 'Opening conduit fill.', keywords: 'conduit fill' },
      { kind: 'say', label: 'Box fill for six #12 and a device?', say: 'Six #12 at 2.25 cu in is 13.5, the device counts as two (4.5), all grounds count as one (2.25). That’s 20.25 cu in, so a 4" square, 1-1/2" deep box (21.0) works. NEC 314.16.', keywords: 'box fill cubic inch 314' },
    ],
  },
  {
    key: 'team', name: 'Team', match: at('/team'), officeOnly: true,
    intro: 'Invite your office and field team. A person’s role decides what they see. Field roles never see pricing.',
    chips: [{ kind: 'show', label: 'Invite someone', target: T.action, say: 'Here. Pick their role first.', keywords: 'invite add user member employee' }],
  },
  {
    key: 'settings', name: 'Settings', match: at('/settings'), officeOnly: true,
    intro: 'Company details, labor rates, your plan and QuickBooks. You can turn my tips down here too.',
    chips: [tourBasics('settings')],
  },
];

export function pageFor(path: string): GuidePage {
  return PAGES.find((p) => p.match(path)) ?? PAGES[0];
}
