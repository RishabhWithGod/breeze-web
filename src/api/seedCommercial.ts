// Commercial workflow sample data: assemblies, bid board, schedule of values and pay apps, purchasing,
// daily reports, T&M tickets and permits. Applied to fresh sample workspaces and to v4 sample data on upgrade.
import type { Assembly, Commodity, Database, Estimate, PayApp, Permit, Photo, POLine, PurchaseOrder, SupplierBill, TMTicket, DailyReport } from './types';
import { assemblyCost, round2, sovFromEstimates } from './calc';
import { addDays, today, uid } from '@/lib/format';

export const EXTRA_COMMODITIES: Commodity[] = [
  { id: 'c-ring', category: 'Boxes', name: '4" Square Mud Ring, 1-Gang', unit: 'EA', unitCost: 1.1, laborHours: 0.05 },
  { id: 'c-whip', category: 'Lighting', name: 'Fixture Whip, 6 ft, 3/8" MC', unit: 'EA', unitCost: 7.5, laborHours: 0.15 },
  { id: 'c-wire-sup', category: 'Fittings', name: 'Ceiling Support Wire Kit', unit: 'EA', unitCost: 1.35, laborHours: 0.1 },
];

export const SEED_ASSEMBLIES: Assembly[] = [
  { id: 'as-rcp20', name: '20A duplex receptacle, complete', section: 'Devices', unit: 'EA', notes: 'Box, ring, device, plate, 25 ft MC home run share, connectors.',
    parts: [{ commodityId: 'c-4sq', qty: 1 }, { commodityId: 'c-ring', qty: 1 }, { commodityId: 'c-rcp20', qty: 1 }, { commodityId: 'c-plate', qty: 1 }, { commodityId: 'c-mc12', qty: 25 }, { commodityId: 'c-sctl', qty: 3 }] },
  { id: 'as-gfci20', name: '20A GFCI receptacle, complete', section: 'Devices', unit: 'EA', notes: 'Wet-location areas and counters.',
    parts: [{ commodityId: 'c-4sq', qty: 1 }, { commodityId: 'c-ring', qty: 1 }, { commodityId: 'c-gfci20', qty: 1 }, { commodityId: 'c-plate', qty: 1 }, { commodityId: 'c-mc12', qty: 25 }, { commodityId: 'c-sctl', qty: 3 }] },
  { id: 'as-sw', name: 'Single pole switch, complete', section: 'Devices', unit: 'EA', notes: '',
    parts: [{ commodityId: 'c-4sq', qty: 1 }, { commodityId: 'c-ring', qty: 1 }, { commodityId: 'c-sw', qty: 1 }, { commodityId: 'c-plate', qty: 1 }, { commodityId: 'c-mc14', qty: 20 }, { commodityId: 'c-sctl', qty: 2 }] },
  { id: 'as-troffer', name: '2x4 LED troffer with whip, complete', section: 'Lighting', unit: 'EA', notes: 'Lay-in grid. Add the hard-lid factor for drywall ceilings.',
    parts: [{ commodityId: 'c-led24', qty: 1 }, { commodityId: 'c-whip', qty: 1 }, { commodityId: 'c-wire-sup', qty: 2 }, { commodityId: 'c-sctl', qty: 3 }] },
];

/** Placeholder site photos: small drawn images so the demo has something to show without bundling JPEGs. */
const samplePhoto = (name: string, hue: number, label: string): Photo => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220" viewBox="0 0 320 220"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},28%,58%)"/><stop offset="1" stop-color="hsl(${hue},30%,32%)"/></linearGradient></defs><rect width="320" height="220" fill="url(#g)"/><rect x="40" y="40" width="70" height="120" fill="hsl(${hue},10%,82%)" stroke="#333" stroke-width="3"/><g stroke="#222" stroke-width="2">${Array.from({ length: 8 }, (_, i) => `<line x1="48" y1="${56 + i * 13}" x2="102" y2="${56 + i * 13}"/>`).join('')}</g><path d="M110 70 H260 M110 100 H230 M110 130 H280" stroke="#ddd" stroke-width="6" fill="none"/><text x="16" y="204" font-family="sans-serif" font-size="14" fill="#fff">${label}</text></svg>`;
  return { id: uid('ph-'), name, dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) };
};

/** Adds the commercial workflow sample data. Safe to call twice: each block checks before adding. */
export function applyCommercialDemo(db: Database) {
  const t = today();
  db.assemblies ??= [];
  db.payApps ??= [];
  db.purchaseOrders ??= [];
  db.bills ??= [];
  db.dailyReports ??= [];
  db.tmTickets ??= [];
  db.permits ??= [];
  for (const c of EXTRA_COMMODITIES) if (!db.commodities.some((x) => x.id === c.id)) db.commodities.push({ ...c });
  for (const a of SEED_ASSEMBLIES) if (!db.assemblies.some((x) => x.id === a.id)) db.assemblies.push(structuredClone(a));

  const job = db.jobs.find((j) => j.id === 'j-39');
  const est = db.estimates.find((e) => e.id === 'e-1001');
  if (!job || !est || db.account?.company.id !== 'co-abc') return db;

  /* --- bid board */
  est.sentAt ??= addDays(t, -25);
  est.outcome ??= { at: addDays(t, -23) };
  const north = db.estimates.find((e) => e.id === 'e-1000');
  if (north && !north.proposal) {
    north.dueDate = addDays(t, 5);
    north.sentAt = addDays(t, -4);
    north.lines.forEach((l) => { l.factor = 'remodel'; l.area = l.section === 'Equipment' ? 'Electrical room' : '2nd floor exam rooms'; });
    const rcp = north.lines.find((l) => l.commodityId === 'c-rcp20');
    if (rcp) Object.assign(rcp, { description: '20A duplex receptacle, complete', assemblyId: 'as-rcp20', commodityId: null, unitCost: 13.17, laborHours: 0.95 });
    north.proposal = {
      scope: 'Electrical renovation of the second floor exam rooms at 400 N High St per the owner\'s budget walkthrough. Work is in an occupied clinic and is priced after hours.',
      inclusions: ['Lighting: 80 lay-in LED troffers with whips', 'Power: receptacles at each exam room per the walkthrough', 'Two new 208Y/120V panels, feeders from the existing switchboard', 'Permit and inspections', 'After-hours labor (6 PM to 2 AM)'],
      exclusions: ['Fire alarm and low voltage (data, nurse call)', 'Patching and painting', 'Utility company charges', 'Work required by unforeseen code violations in existing areas'],
      clarifications: ['Budget pricing from the walkthrough; final price follows drawings', 'Assumes ceiling grid is removable without abatement', 'Owner to provide a clear work area each night'],
      alternates: [
        { id: uid('alt-'), description: 'Add occupancy sensors in each exam room (12)', amount: 2860, status: 'Proposed' },
        { id: uid('alt-'), description: 'Deduct: owner-furnished light fixtures', amount: -7120, status: 'Proposed' },
      ],
      validDays: 30,
    };
  }
  if (!db.clients.some((c) => c.id === 'cl-buck')) {
    db.clients.push({ id: 'cl-buck', name: 'Buckeye Logistics', contactName: 'Dana Ruiz', email: 'druiz@buckeyelogistics.com', phone: '(614) 555-0311', address: '2200 Alum Creek Dr, Columbus, OH', laborRate: 52, notes: 'GC: Ruscilli Construction.', createdAt: addDays(t, -45) });
    db.projects.push(
      { id: 'p-river', clientId: 'cl-buck', name: 'Riverside Warehouse Lighting', address: '2200 Alum Creek Dr, Columbus, OH', startDate: addDays(t, -10), endDate: addDays(t, 20), memberIds: ['m-sarah'], status: 'On Hold', description: 'High-bay LED and controls for a 120,000 sq ft warehouse.', createdAt: addDays(t, -40) },
      { id: 'p-polaris', clientId: 'cl-buck', name: 'Polaris Office TI', address: '8800 Lyra Dr, Columbus, OH', startDate: addDays(t, 40), endDate: addDays(t, 90), memberIds: ['m-sarah', 'm-john'], status: 'Bidding', description: 'Tenant improvement, 18,000 sq ft office.', createdAt: addDays(t, -3) },
    );
    const ln = (section: string, description: string, qty: number, unit: string, unitCost: number, laborHours: number, area: string, extra: Partial<Estimate['lines'][number]> = {}) =>
      ({ id: uid('l-'), section, description, commodityId: null, qty, unit, unitCost, laborHours, area, ...extra });
    const lost: Estimate = {
      id: 'e-0996', number: 'EST-0996', projectId: 'p-river', takeoffId: null, title: 'Warehouse high-bay LED base bid', status: 'Declined', laborRate: 52, markupPct: 20, taxPct: 0, createdAt: addDays(t, -38),
      dueDate: addDays(t, -30), sentAt: addDays(t, -31), outcome: { at: addDays(t, -21), reason: 'Price', note: 'Awarded to a competitor about 6% lower. Our lift and controls pricing was high.' },
      lines: [
        ln('Lighting', 'High-bay LED fixture, 200W', 180, 'EA', 228, 1.6, 'Warehouse floor', { factor: 'ceiling16' }),
        ln('Devices', 'Occupancy sensor, high-bay', 60, 'EA', 64, 0.5, 'Warehouse floor', { factor: 'ceiling16' }),
        ln('Other', 'Scissor lift rental (6 weeks)', 1, 'LS', 5200, 0, 'General'),
      ],
    };
    const preparing: Estimate = {
      id: 'e-1003', number: 'EST-1003', projectId: 'p-polaris', takeoffId: null, title: 'Office TI base bid', status: 'Draft', laborRate: 52, markupPct: 22, taxPct: 0, createdAt: addDays(t, -2), dueDate: addDays(t, 9),
      lines: [
        ln('Devices', '20A duplex receptacle, complete', 210, 'EA', 13.17, 0.95, 'Open office', { assemblyId: 'as-rcp20', factor: 'hardlid' }),
        ln('Devices', 'Single pole switch, complete', 64, 'EA', 11.47, 0.81, 'Private offices', { assemblyId: 'as-sw' }),
        ln('Lighting', '2x4 LED troffer with whip, complete', 240, 'EA', 100.42, 1.4, 'Open office', { assemblyId: 'as-troffer' }),
      ],
    };
    db.estimates.push(lost, preparing);
    db.counters.estimate = Math.max(db.counters.estimate ?? 0, 1003);
  }
  for (const e of db.estimates) if (!e.jobId) for (const l of e.lines) {
    const a = l.assemblyId && db.assemblies.find((x) => x.id === l.assemblyId);
    if (a) { const c = assemblyCost(a, db.commodities); l.unitCost = round2(c.material); l.laborHours = Math.round(c.laborHours * 1000) / 1000; }
  }

  /* --- schedule of values and pay apps on Tower View */
  // The contract allowance for scope not on the drawings is split by system so the SOV and job cost read properly.
  est.lines.forEach((l) => { if (l.commodityId === 'c-led24' || l.commodityId === 'c-exit') l.section = 'Lighting'; });
  const allowance = est.lines.findIndex((l) => l.description.startsWith('Feeders, distribution and branch wiring'));
  if (allowance >= 0) {
    const a = est.lines[allowance];
    const wire = round2(a.unitCost * 0.45), gear = round2(a.unitCost * 0.3);
    est.lines.splice(allowance, 1,
      { ...a, id: uid('l-'), section: 'Wire', description: 'Feeders and branch wiring not on drawings (allowance)', unitCost: wire },
      { ...a, id: uid('l-'), section: 'Equipment', description: 'Distribution not on drawings (allowance)', unitCost: gear },
      { ...a, id: uid('l-'), section: 'Devices', description: 'Device and lighting rough-in not on drawings (allowance)', unitCost: round2(a.unitCost - wire - gear) },
    );
  }
  if (!job.sov) {
    job.billing = 'payapp';
    job.retainagePct = 10;
    job.sov = sovFromEstimates([est]).map((l) => ({ ...l, id: uid('sov-') }));
    const sov = job.sov;
    // App #1 was the $30,800 progress bill (net of 10% retainage): mobilization done, then feeders, gear and conduit started.
    const by = (d: string) => sov.find((l) => l.description === d)!;
    const target = round2(30800 / 0.9);
    const mob = by('Mobilization, permits & submittals');
    const started = ['Conduit & fittings', 'Wire & cable', 'Distribution equipment'].map(by);
    const rest = target - mob.scheduledValue;
    const base = started.reduce((a, l) => a + l.scheduledValue, 0);
    const lines1 = [{ sovId: mob.id, thisPeriod: mob.scheduledValue }, ...started.map((l) => ({ sovId: l.id, thisPeriod: round2(l.scheduledValue * rest / base) }))];
    lines1[lines1.length - 1].thisPeriod = round2(lines1[lines1.length - 1].thisPeriod + target - lines1.reduce((a, l) => a + l.thisPeriod, 0));
    const app1: PayApp = {
      id: 'pa-39-1', number: 'PA-039-01', appNo: 1, jobId: job.id, clientId: 'cl-abc', periodTo: addDays(t, -12), issueDate: addDays(t, -10), dueDate: addDays(t, -2),
      status: 'Paid', lines: lines1, retainagePct: 10, releaseRetainage: false, paidAt: addDays(t, -5), notes: 'Mobilization and feeders.',
      history: [{ at: new Date(Date.now() - 5 * 864e5).toISOString(), by: 'Laura Chen', text: 'Payment received ($30,800.00)' }, { at: new Date(Date.now() - 10 * 864e5).toISOString(), by: 'John Smith', text: 'Submitted to ABC Client' }],
    };
    const app2: PayApp = {
      id: 'pa-39-2', number: 'PA-039-02', appNo: 2, jobId: job.id, clientId: 'cl-abc', periodTo: addDays(t, 18), issueDate: t, dueDate: addDays(t, 30), status: 'Draft',
      lines: [
        { sovId: by('Distribution equipment').id, thisPeriod: round2(by('Distribution equipment').scheduledValue * 0.4) },
        { sovId: by('Wire & cable').id, thisPeriod: round2(by('Wire & cable').scheduledValue * 0.25) },
        { sovId: by('Conduit & fittings').id, thisPeriod: round2(by('Conduit & fittings').scheduledValue * 0.2) },
      ],
      retainagePct: 10, releaseRetainage: false, notes: 'Panel L1BA3 set and made up.', history: [{ at: new Date().toISOString(), by: 'John Smith', text: 'Draft started' }],
    };
    db.payApps.push(app1, app2);
    db.counters.payapp = 2;
    db.invoices = db.invoices.filter((i) => i.id !== 'i-1001');
    db.activity.forEach((a) => { if (a.entity?.id === 'i-1001') { a.text = 'Paid pay application PA-039-01 ($30,800.00)'; a.entity = { type: 'payapp', id: 'pa-39-1' }; } });
  }

  /* --- purchasing on Tower View */
  if (!db.purchaseOrders.length) {
    const cm = (id: string) => db.commodities.find((c) => c.id === id)!;
    const pl = (id: string, qty: number, received = qty): POLine => ({ id: uid('pl-'), commodityId: id, description: cm(id).name, qty, unit: cm(id).unit, unitCost: cm(id).unitCost, received });
    const sum = (ls: POLine[], f: (l: POLine) => number = (l) => l.qty) => round2(ls.reduce((a, l) => a + f(l) * l.unitCost, 0));
    const h = (text: string, days: number) => ({ at: new Date(Date.now() - days * 864e5).toISOString(), by: 'John Smith', text });
    const po = (n: number, supplier: string, costCode: string, lines: POLine[], status: PurchaseOrder['status'], ago: number, needBy: number): PurchaseOrder =>
      ({ id: `po-${n}`, number: `PO-${n}`, jobId: job.id, supplier, costCode, orderDate: addDays(t, -ago), needBy: addDays(t, needBy), status, lines, notes: '', history: [h(`Sent to ${supplier}`, ago)] });
    const pos = [
      po(2001, 'Graybar', '26-500', [pl('c-pnl', 1), pl('c-bk20', 26), pl('c-bk15', 1), pl('c-bk20g', 1), pl('c-bk60', 1)], 'Received', 16, -9),
      po(2002, 'CED Columbus', '26-200', [pl('c-w4', 600), pl('c-w10', 1400), pl('c-w12', 3000), pl('c-mc12', 2600), pl('c-mc10', 600)], 'Received', 14, -8),
      po(2003, 'Crescent Electric', '26-100', [pl('c-emt114', 150, 80), pl('c-con114', 12), pl('c-cpl114', 15), pl('c-bsh114', 12), pl('c-clp114', 18, 0)], 'Partially received', 9, -2),
      po(2004, 'Graybar', '26-400', [pl('c-led24', 42, 0), pl('c-exit', 4, 0), pl('c-whip', 42, 0)], 'Sent', 2, 4),
    ];
    db.purchaseOrders.push(...pos);
    const bill = (po: PurchaseOrder, invoiceNo: string, ago: number, status: SupplierBill['status'], amount = sum(po.lines, (l) => l.received)): SupplierBill =>
      ({ id: uid('b-'), jobId: job.id, poId: po.id, supplier: po.supplier, invoiceNo, costCode: po.costCode, date: addDays(t, -ago), dueDate: addDays(t, 30 - ago), amount, status, paidAt: status === 'Paid' ? addDays(t, -2) : undefined });
    db.bills.push(bill(pos[0], 'GB-558120', 12, 'Paid'), bill(pos[1], 'CED-90417', 8, 'Open'), bill(pos[2], 'CR-33018', 2, 'Open'));
    db.counters.po = 2004;
  }

  /* --- field: daily reports, T&M, permits */
  if (!db.dailyReports.length) {
    const dr = (ago: number, workDone: string, issues: string, weather: string, photos: Photo[]): DailyReport =>
      ({ id: uid('dr-'), jobId: job.id, date: addDays(t, -ago), authorId: 'm-matt', crewIds: ['m-matt', 'm-adam'], weather, workDone, issues, photos, createdAt: new Date(Date.now() - ago * 864e5 + 9 * 36e5).toISOString() });
    db.dailyReports.push(
      dr(1, 'Panel L1BA3 made up. Circuit directory typed and posted. Started layout for break room boxes.', 'Waiting on the drywall crew to close the break room soffit before rough-in inspection.', 'Clear, 54°F', [samplePhoto('panel-l1ba3.jpg', 210, 'Panel L1BA3 made up')]),
      dr(2, 'Torqued and labeled branch circuits 1–26. Landed GFCI breaker for the break room.', '', 'Overcast, 49°F', [samplePhoto('torque-log.jpg', 30, 'Breakers torqued and labeled')]),
      dr(3, 'Landed #4 THHN feeders at L1BA3. Megger tested feeders, all over 200 MΩ.', 'Graybar shorted us 2 beam clamps; picked up at the counter.', 'Rain in the morning, 46°F', []),
    );
  }
  if (!db.tmTickets.length) {
    const sig = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="70"><path d="M8 52 C 30 10, 40 64, 62 30 S 96 54, 112 26 C 124 8, 138 60, 160 36 S 200 40, 232 22" fill="none" stroke="#1d3a8a" stroke-width="2.4" stroke-linecap="round"/></svg>`;
    const tm1: TMTicket = {
      id: 'tm-1', number: 'TM-001', jobId: job.id, date: addDays(t, -1), description: 'Relocated 2 receptacles behind the new break room casework at the GC super\'s direction. Not on the drawings.',
      labor: [{ memberId: 'm-adam', hours: 3 }, { memberId: 'm-matt', hours: 1 }],
      materials: [
        { id: uid('cm-'), description: '4" Square Box, 2-1/8" Deep', qty: 2, unit: 'EA', unitCost: 3.2 },
        { id: uid('cm-'), description: '#12/2C MC Solid', qty: 30, unit: 'FT', unitCost: 0.92 },
      ],
      photos: [samplePhoto('casework-relocate.jpg', 120, 'Boxes moved behind casework')], status: 'Signed',
      signature: { name: 'Mike Duran', title: 'Superintendent, Ruscilli', dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sig), at: new Date(Date.now() - 20 * 36e5).toISOString() },
      createdBy: 'Matt Smith',
    };
    const tm2: TMTicket = {
      id: 'tm-2', number: 'TM-002', jobId: job.id, date: t, description: 'Temporary lighting in the corridor for the drywall crew.',
      labor: [{ memberId: 'm-adam', hours: 2 }], materials: [], photos: [], status: 'Draft', createdBy: 'Adam Smith',
    };
    db.tmTickets.push(tm1, tm2);
    db.counters.tm = 2;
  }
  if (!db.permits.length) {
    const ins = (kind: Permit['inspections'][number]['kind'], date: number | null, result: Permit['inspections'][number]['result'], inspector = '', notes = '') =>
      ({ id: uid('in-'), kind, date: date === null ? null : addDays(t, date), result, inspector, notes });
    db.permits.push(
      { id: 'pm-39', jobId: 'j-39', number: 'E-26-04812', authority: 'City of Columbus BZS', type: 'Commercial electrical', appliedAt: addDays(t, -26), issuedAt: addDays(t, -20), expiresAt: addDays(t, 160),
        inspections: [ins('Underground', -6, 'Passed', 'R. Kowalski'), ins('Rough-in', 3, 'Scheduled', '', 'Break room soffit must be open'), ins('Above ceiling', null, 'Not scheduled'), ins('Final', null, 'Not scheduled')] },
      { id: 'pm-40', jobId: 'j-40', number: 'Pending', authority: 'City of Columbus BZS', type: 'Commercial electrical', appliedAt: addDays(t, -3), issuedAt: null, expiresAt: null,
        inspections: [ins('Rough-in', null, 'Not scheduled'), ins('Final', null, 'Not scheduled')] },
      { id: 'pm-36', jobId: 'j-36', number: 'GF-26-0117', authority: 'Greenfield Building Dept.', type: 'Electrical alteration', appliedAt: addDays(t, -58), issuedAt: addDays(t, -55), expiresAt: addDays(t, 125),
        inspections: [ins('Rough-in', -40, 'Passed', 'D. Moore'), ins('Final', -31, 'Passed', 'D. Moore')] },
    );
  }
  return db;
}
