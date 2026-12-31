// Sample data for ABC Electric CO. Dates are relative to "today" so the workspace always looks current.
import type {
  Account, ChangeOrder, Commodity, Database, Detection, DetectionCategory, Estimate, EstimateLine, Invoice, Job, Member,
  Task, Team, TimeEntry, Client, Project, Takeoff, Activity, ClockIn, CrewAlert, FieldQuestion,
} from './types';
import { addDays, today, uid } from '@/lib/format';
import { applyCommercialDemo } from './seedCommercial';
import { applyServiceDemo } from './seedService';
import { findWire, missingFromCatalog, parseWire, splitRun } from './catalog';

export const DB_VERSION = 5;

const C = (id: string, category: string, name: string, unit: string, unitCost: number, laborHours: number): Commodity => ({
  id, category, name, unit, unitCost, laborHours,
});

export const SEED_COMMODITIES: Commodity[] = [
  C('c-bk15', 'Breakers', '15A/1P Circuit Breaker', 'EA', 11.4, 0.3),
  C('c-bk20', 'Breakers', '20A/1P Circuit Breaker', 'EA', 11.9, 0.3),
  C('c-bk20g', 'Breakers', '20A/1P GFCI Circuit Breaker', 'EA', 54.0, 0.4),
  C('c-bk60', 'Breakers', '60A/3P Circuit Breaker', 'EA', 148.0, 0.75),
  C('c-bk100', 'Breakers', '100A/3P Circuit Breaker', 'EA', 312.0, 1.0),
  C('c-w1', 'Conductors', '#1 THHN Stranded', 'FT', 2.26, 0.018),
  C('c-w1x', 'Conductors', '#1 XHHW Stranded', 'FT', 2.53, 0.018),
  C('c-w4', 'Conductors', '#4 THHN Stranded', 'FT', 1.25, 0.012),
  C('c-w8', 'Conductors', '#8 THHN Stranded', 'FT', 0.53, 0.008),
  C('c-w8x', 'Conductors', '#8 XHHW Stranded', 'FT', 0.65, 0.008),
  C('c-w10', 'Conductors', '#10 THHN Solid', 'FT', 0.29, 0.006),
  C('c-w12', 'Conductors', '#12 THHN Solid', 'FT', 0.18, 0.005),
  C('c-w12x', 'Conductors', '#12 XHHW Stranded', 'FT', 0.24, 0.005),
  C('c-mc10', 'Conductors', '#10/2C MC Solid', 'FT', 1.42, 0.02),
  C('c-mc12', 'Conductors', '#12/2C MC Solid', 'FT', 0.92, 0.018),
  C('c-mc14', 'Conductors', '#14/2C MC Solid', 'FT', 0.78, 0.016),
  C('c-emt114', 'Conduit', '1 1/4" EMT Conduit', 'FT', 2.65, 0.06),
  C('c-emt34', 'Conduit', '3/4" EMT Conduit', 'FT', 0.98, 0.04),
  C('c-emt12', 'Conduit', '1/2" EMT Conduit', 'FT', 0.62, 0.035),
  C('c-con114', 'Fittings', '1 1/4" EMT Connector, Steel Set Screw', 'EA', 2.1, 0.1),
  C('c-cpl114', 'Fittings', '1 1/4" EMT Coupling, Steel Set Screw', 'EA', 1.85, 0.08),
  C('c-bsh114', 'Fittings', '1 1/4" Plastic Bushing', 'EA', 0.65, 0.05),
  C('c-clp114', 'Fittings', '1 1/4" EMT Beam Clamp, Bottom Mount', 'EA', 3.4, 0.15),
  C('c-gr2', 'Grounding', '#2 Copper Ground Ring', 'FT', 2.95, 0.03),
  C('c-gb2', 'Grounding', '#2 Bare Copper, 7-Strand', 'FT', 2.1, 0.015),
  C('c-gb30', 'Grounding', '#3/0 Bare Copper, 19-Strand', 'FT', 5.8, 0.025),
  C('c-grod', 'Grounding', 'Ground Rod, 5/8" x 10\'', 'EA', 24.0, 0.75),
  C('c-lrod', 'Grounding', 'Lightning Rod', 'EA', 68.0, 1.0),
  C('c-pnl', 'Panels', 'Panel L1BA3, 60A MLO, 208Y/120V, 3PH, 4W, Recessed', 'EA', 1240.0, 8.0),
  C('c-cef', 'Equipment', 'Connection for Exhaust Fan (EF)', 'EA', 35.0, 1.5),
  C('c-ceh', 'Equipment', 'Connection for Electric Heater (EH)', 'EA', 42.0, 2.0),
  C('c-pbx', 'Boxes', 'Splice Pull Box, 6x6x4', 'EA', 18.5, 0.6),
  C('c-4sq', 'Boxes', '4" Square Box, 2-1/8" Deep', 'EA', 3.2, 0.25),
  C('c-sctl', 'Connectors', 'Scotchlok Connector', 'EA', 0.32, 0.02),
  C('c-comp', 'Connectors', 'Compression Connector', 'EA', 9.6, 0.3),
  C('c-rcp20', 'Devices', '20A Duplex Receptacle, Commercial Grade', 'EA', 4.85, 0.4),
  C('c-gfci20', 'Devices', '20A GFCI Receptacle', 'EA', 21.5, 0.5),
  C('c-sw', 'Devices', 'Single Pole Switch, 20A', 'EA', 3.9, 0.35),
  C('c-plate', 'Devices', 'Stainless Device Plate', 'EA', 2.4, 0.05),
  C('c-led24', 'Lighting', '2x4 LED Troffer, 40W', 'EA', 89.0, 1.0),
  C('c-exit', 'Lighting', 'LED Exit Sign, Battery Backup', 'EA', 46.0, 0.75),
  C('c-bim', 'Services', 'BIM Coordination', 'LS', 1800.0, 0),
  C('c-permit', 'Services', 'Permits and Fees', 'LS', 950.0, 0),
];

/** The sample price list plus the rest of the standard catalog: what a new workspace starts with. */
export const STARTER_COMMODITIES: Commodity[] = [...SEED_COMMODITIES, ...missingFromCatalog(SEED_COMMODITIES).map((c, i) => ({ ...c, id: `c-std-${i + 1}` }))];

const PALETTE = ['#eab308', '#22c55e', '#a855f7', '#3b82f6', '#f59e0b', '#06b6d4', '#ec4899', '#84cc16', '#6366f1', '#ef4444'];

const D = (name: string, category: DetectionCategory, qty: number, unit: string, commodityId: string | null, confidence: number, i: number, status: Detection['status'] = 'approved'): Detection => ({
  id: uid('d-'),
  name,
  category,
  qty,
  aiQty: qty,
  unit,
  confidence,
  pages: [((i * 7) % 57) + 1, ((i * 13) % 57) + 1].sort((a, b) => a - b),
  status,
  commodityId,
  color: PALETTE[i % PALETTE.length],
});

/** The detections the simulated AI "finds" on the Canaan drawing set. */
export const canaanDetections = (status: Detection['status'] = 'pending'): Detection[] =>
  ([
    ['1 1/4" EMT Conduit', 'Conduit & Fittings', 142, 'FT', 'c-emt114', 0.96],
    ['1 1/4" EMT Connector, Steel Set Screw', 'Conduit & Fittings', 12, 'EA', 'c-con114', 0.91],
    ['1 1/4" EMT Coupling, Steel Set Screw', 'Conduit & Fittings', 15, 'EA', 'c-cpl114', 0.9],
    ['1 1/4" Plastic Bushing', 'Conduit & Fittings', 12, 'EA', 'c-bsh114', 0.88],
    ['1 1/4" EMT Beam Clamp, Bottom Mount', 'Conduit & Fittings', 15, 'EA', 'c-clp114', 0.74],
    ['#4 THHN', 'Wire', 568, 'FT', 'c-w4', 0.93],
    ['#10 THHN Solid', 'Wire', 1336, 'FT', 'c-w10', 0.94],
    ['#12 THHN Solid', 'Wire', 2868, 'FT', 'c-w12', 0.95],
    ['#12 XHHW', 'Wire', 60, 'FT', 'c-w12x', 0.81],
    ['#10/2C MC Solid', 'Wire', 570, 'FT', 'c-mc10', 0.9],
    ['#12/2C MC Solid', 'Wire', 2548, 'FT', 'c-mc12', 0.92],
    ['#14/2C MC Solid', 'Wire', 792, 'FT', 'c-mc14', 0.89],
    ['#2 Copper Ground Ring', 'Grounding', 142, 'FT', 'c-gr2', 0.86],
    ['#2 Bare Copper, 7-Strand', 'Grounding', 294, 'FT', 'c-gb2', 0.87],
    ['#3/0 Bare Copper, 19-Strand', 'Grounding', 80, 'FT', 'c-gb30', 0.83],
    ['Ground Rod', 'Grounding', 5, 'EA', 'c-grod', 0.97],
    ['Lightning Rod', 'Grounding', 3, 'EA', 'c-lrod', 0.68],
    ['15A/1P Circuit Breaker', 'Equipment', 1, 'EA', 'c-bk15', 0.98],
    ['20A/1P Circuit Breaker', 'Equipment', 26, 'EA', 'c-bk20', 0.97],
    ['20A/1P GFCI Circuit Breaker', 'Equipment', 1, 'EA', 'c-bk20g', 0.95],
    ['60A/3P Circuit Breaker', 'Equipment', 1, 'EA', 'c-bk60', 0.96],
    ['Panel L1BA3, 60A MLO, 208Y/120V, 3PH, 4W, Recessed', 'Equipment', 1, 'EA', 'c-pnl', 0.99],
    ['Connection for Exhaust Fan (EF)', 'Equipment', 1, 'EA', 'c-cef', 0.79],
    ['Connection for Electric Heater (EH)', 'Equipment', 2, 'EA', 'c-ceh', 0.82],
    ['20A Duplex Receptacle', 'Devices', 38, 'EA', 'c-rcp20', 0.93],
    ['20A GFCI Receptacle', 'Devices', 6, 'EA', 'c-gfci20', 0.9],
    ['Single Pole Switch', 'Devices', 14, 'EA', 'c-sw', 0.92],
    ['2x4 LED Troffer', 'Devices', 42, 'EA', 'c-led24', 0.95],
    ['LED Exit Sign', 'Devices', 4, 'EA', 'c-exit', 0.97],
    ['Splice Pull Box', 'Other', 10, 'EA', 'c-pbx', 0.77],
    ['Scotchlok Connector', 'Other', 80, 'EA', 'c-sctl', 0.71],
    ['Compression Connector', 'Other', 4, 'EA', 'c-comp', 0.73],
    ['BIM Coordination', 'Other', 1, 'LS', 'c-bim', 0.62],
    ['Permits and Fees', 'Other', 1, 'LS', 'c-permit', 0.66],
  ] as const).map(([n, c, q, u, id, conf], i) => D(n, c, q, u, id, conf, i, status));

/** A smaller clinic set: a mix of every system, so the review has something on each sheet. */
export function northClinicDetections() {
  return canaanDetections('pending').filter((_, i) => [0, 1, 2, 3, 4, 5, 7, 11, 12, 15, 16, 19, 21, 22, 24, 25, 26, 27, 28, 29, 30].includes(i))
    .map((d) => ({ ...d, qty: Math.round(d.qty * 0.6) || 1, aiQty: Math.round(d.aiQty * 0.6) || 1 }));
}

export const linesFromDetections = (detections: Detection[], commodities: Commodity[]): EstimateLine[] =>
  detections
    .filter((d) => d.status === 'approved' && d.qty > 0)
    .flatMap((d): EstimateLine[] => {
      const c = commodities.find((x) => x.id === d.commodityId);
      // A run such as "Home run, 3#12 THHN in 3/4" EMT" becomes a conduit line and a wire line, each with its own
      // material price and install labor, so nobody has to guess what one mixed price covers.
      const run = d.unit.toUpperCase() === 'FT' ? splitRun(d.name) : null;
      if (run?.wire) {
        const lines: EstimateLine[] = [];
        const pipe = run.conduit && (commodities.find((x) => x.name.toLowerCase() === run.conduit!.name.toLowerCase()) ?? (c && /conduit/i.test(c.name) ? c : undefined));
        if (run.conduit) lines.push({ id: uid('l-'), section: 'Conduit & Fittings', description: pipe?.name ?? run.conduit.name, commodityId: pipe?.id ?? null, qty: d.qty, unit: 'FT', unitCost: pipe?.unitCost ?? 0, laborHours: pipe?.laborHours ?? 0, trace: traceOf(d) });
        const chosen = c && parseWire(c.name)?.size === run.wire.size ? c : undefined;
        const wire = chosen ?? findWire(commodities, run.wire.size, c ? parseWire(c.name) : null);
        lines.push({ id: uid('l-'), section: 'Wire', description: `${wire?.name ?? `${run.wire.size} THHN`} (${run.wire.count} conductors${run.wire.countGiven ? '' : ', check count'})`, commodityId: wire?.id ?? null, qty: Math.round(d.qty * run.wire.count), unit: 'FT', unitCost: wire?.unitCost ?? 0, laborHours: wire?.laborHours ?? 0, trace: { ...traceOf(d), detail: `${traceOf(d).detail} × ${run.wire.count} conductors.` } });
        return lines;
      }
      return [{
        id: uid('l-'),
        section: c?.category === 'Lighting' ? 'Lighting' : d.category,
        description: c?.name ?? d.name,
        commodityId: c?.id ?? null,
        qty: d.qty,
        unit: c?.unit ?? d.unit,
        unitCost: c?.unitCost ?? 0,
        laborHours: c?.laborHours ?? 0,
        trace: traceOf(d),
      }];
    });

/** Where a takeoff line's quantity came from, in words, for the estimate's calculation view. */
export const traceOf = (d: Detection): NonNullable<EstimateLine['trace']> => ({
  source: d.aiQty > 0 ? 'ai' : 'manual', detId: d.id,
  detail: d.aiQty > 0
    ? `AI counted ${d.aiQty} ${d.unit} on sheet${d.pages.length === 1 ? '' : 's'} ${d.pages.join(', ') || '?'} (${Math.round(d.confidence * 100)}% sure)${d.qty !== d.aiQty ? `; reviewer changed it to ${d.qty}` : ''}.`
    : `Measured or added by hand${d.pages.length ? ` on sheet${d.pages.length === 1 ? '' : 's'} ${d.pages.join(', ')}` : ''}.`,
});

export function buildSeed(): Database {
  const t = today();
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

  const account: Account = {
    user: { id: 'u-john', name: 'John Smith', email: 'john@abcelectric.com', title: 'Project Manager' },
    company: {
      id: 'co-abc', name: 'ABC Electric CO', phone: '(614) 555-0142', email: 'office@abcelectric.com',
      address: '1200 E Main St', city: 'Columbus', state: 'OH', zip: '43205', licenseNo: 'EC-48213',
      defaultLaborRate: 50, defaultMarkupPct: 25, defaultTaxPct: 0,
    },
    subscription: {
      plan: 'growth', seats: 25, cycle: 'annual', status: 'active', startedAt: addDays(t, -60), renewsAt: addDays(t, 305),
      cardLast4: '4242', cardBrand: 'Visa', confirmation: 'BRZ-7Q4K-2M9X',
    },
    receipts: [{ id: 'r-1', number: 'RCPT-20481', date: addDays(t, -60), description: 'Breeze Growth · 25 seats · Annual', amount: 90000, cardLast4: '4242' }],
    termsAcceptedAt: hoursAgo(24 * 60),
    termsSigner: 'John Smith',
    onboardedAt: hoursAgo(24 * 60),
  };

  const teams: Team[] = [{ id: 't-a', name: 'Crew A' }, { id: 't-b', name: 'Crew B' }];
  const members: Member[] = [
    { id: 'm-john', name: 'John Smith', email: 'john@abcelectric.com', phone: '(614) 555-0142', role: 'Owner', teamId: null, hourlyCost: 55, status: 'Active', invitedAt: addDays(t, -60) },
    { id: 'm-sarah', name: 'Sarah Lee', email: 'sarah@abcelectric.com', phone: '(614) 555-0177', role: 'Estimator', teamId: null, hourlyCost: 45, status: 'Active', invitedAt: addDays(t, -58) },
    { id: 'm-matt', name: 'Matt Smith', email: 'matt@abcelectric.com', phone: '(614) 555-0110', role: 'Foreman', teamId: 't-a', hourlyCost: 42, status: 'Active', invitedAt: addDays(t, -58) },
    { id: 'm-adam', name: 'Adam Smith', email: 'adam@abcelectric.com', phone: '(987) 654-3211', role: 'Journeyman', teamId: 't-a', hourlyCost: 36, status: 'Active', invitedAt: addDays(t, -57) },
    { id: 'm-jake', name: 'Jake Smith', email: 'jake@abcelectric.com', phone: '(234) 567-8900', role: 'Foreman', teamId: 't-b', hourlyCost: 42, status: 'Active', invitedAt: addDays(t, -57) },
    { id: 'm-brian', name: 'Brian Ortiz', email: 'brian@abcelectric.com', phone: '', role: 'Apprentice', teamId: 't-b', hourlyCost: 24, status: 'Invited', invitedAt: addDays(t, -2) },
  ];

  const clients: Client[] = [
    { id: 'cl-abc', name: 'ABC Client', contactName: 'Laura Chen', email: 'laura@abcclient.example', phone: '(614) 555-0199', address: 'E Main St, Columbus, OH', laborRate: 50, notes: 'Prefers weekly progress photos.', createdAt: addDays(t, -55) },
    { id: 'cl-north', name: 'Northside Medical Group', contactName: 'Dr. Raj Patel', email: 'facilities@northsidemed.example', phone: '(614) 555-0230', address: '400 N High St, Columbus, OH', laborRate: 62, notes: 'Work in occupied clinic; after-hours only.', createdAt: addDays(t, -40) },
    { id: 'cl-green', name: 'Greenfield Schools', contactName: 'Tom Becker', email: 'tbecker@greenfield-schools.example', phone: '(740) 555-0101', address: '88 School Rd, Greenfield, OH', laborRate: 55, notes: 'Prevailing wage project.', createdAt: addDays(t, -90) },
  ];

  const projects: Project[] = [
    { id: 'p-tower', clientId: 'cl-abc', name: 'Tower View', address: 'Main Building, E Main St, Columbus, OH', startDate: addDays(t, -8), endDate: addDays(t, 12), memberIds: ['m-john', 'm-matt', 'm-adam'], status: 'Active', description: 'Electrical addition per Canaan drawings.', createdAt: addDays(t, -30) },
    { id: 'p-main', clientId: 'cl-abc', name: 'Main St Retail Fit-out', address: '1450 E Main St, Columbus, OH', startDate: addDays(t, 4), endDate: addDays(t, 20), memberIds: ['m-jake', 'm-brian'], status: 'Active', description: 'Tenant fit-out, lighting and power.', createdAt: addDays(t, -14) },
    { id: 'p-north', clientId: 'cl-north', name: 'Northside Clinic Renovation', address: '400 N High St, Columbus, OH', startDate: addDays(t, 30), endDate: addDays(t, 75), memberIds: ['m-john', 'm-sarah'], status: 'Bidding', description: 'Second floor exam room renovation.', createdAt: addDays(t, -6) },
    { id: 'p-green', clientId: 'cl-green', name: 'Greenfield Gym Lighting', address: '88 School Rd, Greenfield, OH', startDate: addDays(t, -50), endDate: addDays(t, -30), memberIds: ['m-jake'], status: 'Completed', description: 'LED gym lighting retrofit.', createdAt: addDays(t, -80) },
  ];

  const towerDetections = canaanDetections('approved');
  // Reviewer adjustments, to show that the review step matters.
  towerDetections[4].qty = 18;
  towerDetections[16].status = 'rejected';

  const northDetections = northClinicDetections();

  const takeoffs: Takeoff[] = [
    { id: 'to-tower', projectId: 'p-tower', fileName: '260526_JA_Canaan_Addition_Dwg 1.pdf', fileSizeMb: 18.4, pages: 57, status: 'Approved', progress: 100, detections: towerDetections, uploadedAt: hoursAgo(24 * 24), approvedAt: hoursAgo(24 * 23), estimateId: 'e-1001' },
    { id: 'to-north', projectId: 'p-north', fileName: 'Northside_E-Series_Rev2.pdf', fileSizeMb: 9.7, pages: 22, status: 'Ready for review', progress: 100, detections: northDetections, uploadedAt: hoursAgo(20) },
  ];

  const towerLines = linesFromDetections(towerDetections, SEED_COMMODITIES);
  // Round the takeoff out to the agreed contract cost ($82,080.60) with the scope the AI doesn't count.
  const takeoffCost = towerLines.reduce((a, l) => a + l.qty * (l.unitCost + l.laborHours * 50), 0);
  towerLines.push({ id: uid('l-'), section: 'Other', description: 'Feeders, distribution and branch wiring not on drawings (allowance)', commodityId: null, qty: 1, unit: 'LS', unitCost: Math.round((82080.6 - takeoffCost) * 100) / 100, laborHours: 0 });
  const estimates: Estimate[] = [
    { id: 'e-1001', number: 'EST-1001', projectId: 'p-tower', takeoffId: 'to-tower', title: 'Original estimate', status: 'Approved', laborRate: 50, markupPct: 25, taxPct: 0, lines: towerLines, createdAt: addDays(t, -23), jobId: 'j-39' },
    {
      id: 'e-1002', number: 'EST-1002', projectId: 'p-main', takeoffId: null, title: 'Fit-out base bid', status: 'Approved', laborRate: 50, markupPct: 22, taxPct: 0, createdAt: addDays(t, -12), jobId: 'j-40',
      lines: [
        { id: uid('l-'), section: 'Lighting', description: '2x4 LED Troffer, 40W', commodityId: 'c-led24', qty: 64, unit: 'EA', unitCost: 89, laborHours: 1 },
        { id: uid('l-'), section: 'Devices', description: '20A Duplex Receptacle, Commercial Grade', commodityId: 'c-rcp20', qty: 48, unit: 'EA', unitCost: 4.85, laborHours: 0.4 },
        { id: uid('l-'), section: 'Wire', description: '#12/2C MC Solid', commodityId: 'c-mc12', qty: 3200, unit: 'FT', unitCost: 0.92, laborHours: 0.018 },
        { id: uid('l-'), section: 'Equipment', description: '20A/1P Circuit Breaker', commodityId: 'c-bk20', qty: 24, unit: 'EA', unitCost: 11.9, laborHours: 0.3 },
        { id: uid('l-'), section: 'Other', description: 'Permits and Fees', commodityId: 'c-permit', qty: 1, unit: 'LS', unitCost: 950, laborHours: 0 },
      ],
    },
    {
      id: 'e-1000', number: 'EST-1000', projectId: 'p-north', takeoffId: null, title: 'Budget estimate (pre-drawings)', status: 'Sent', laborRate: 62, markupPct: 25, taxPct: 0, createdAt: addDays(t, -6),
      lines: [
        { id: uid('l-'), section: 'Lighting', description: '2x4 LED Troffer, 40W', commodityId: 'c-led24', qty: 80, unit: 'EA', unitCost: 89, laborHours: 1 },
        { id: uid('l-'), section: 'Devices', description: '20A Duplex Receptacle, Commercial Grade', commodityId: 'c-rcp20', qty: 120, unit: 'EA', unitCost: 4.85, laborHours: 0.4 },
        { id: uid('l-'), section: 'Wire', description: '#12/2C MC Solid', commodityId: 'c-mc12', qty: 6000, unit: 'FT', unitCost: 0.92, laborHours: 0.018 },
        { id: uid('l-'), section: 'Equipment', description: 'Panel L1BA3, 60A MLO, 208Y/120V, 3PH, 4W, Recessed', commodityId: 'c-pnl', qty: 2, unit: 'EA', unitCost: 1240, laborHours: 8 },
      ],
    },
    {
      id: 'e-0998', number: 'EST-0998', projectId: 'p-green', takeoffId: null, title: 'Gym LED retrofit', status: 'Approved', laborRate: 55, markupPct: 20, taxPct: 0, createdAt: addDays(t, -70), jobId: 'j-36',
      lines: [
        { id: uid('l-'), section: 'Lighting', description: 'High-bay LED fixture, 150W', commodityId: null, qty: 36, unit: 'EA', unitCost: 210, laborHours: 1.5 },
        { id: uid('l-'), section: 'Devices', description: 'Occupancy sensor, high-bay', commodityId: null, qty: 12, unit: 'EA', unitCost: 64, laborHours: 0.5 },
        { id: uid('l-'), section: 'Other', description: 'Lift rental (2 weeks)', commodityId: null, qty: 1, unit: 'LS', unitCost: 1650, laborHours: 0 },
      ],
    },
  ];

  const jobs: Job[] = [
    { id: 'j-39', number: 'JOB-039', name: 'Tower View', projectId: 'p-tower', estimateIds: ['e-1001'], siteAddress: 'Main Building, E Main St, Columbus, OH', startDate: addDays(t, -8), endDate: addDays(t, 12), teamId: 't-a', memberIds: ['m-matt', 'm-adam'], type: 'Commercial', status: 'In Progress', description: 'Electrical addition per Canaan drawings, takeoff and estimate EST-1001.', geofence: { lat: 39.9612, lng: -82.9988, radiusFt: 500 }, createdAt: addDays(t, -22) },
    { id: 'j-40', number: 'JOB-040', name: 'Main St Retail Fit-out', projectId: 'p-main', estimateIds: ['e-1002'], siteAddress: '1450 E Main St, Columbus, OH', startDate: addDays(t, 4), endDate: addDays(t, 20), teamId: 't-b', memberIds: ['m-jake', 'm-brian'], type: 'Commercial', status: 'Scheduled', description: 'Tenant fit-out per EST-1002.', geofence: { lat: 39.958, lng: -82.97, radiusFt: 400 }, createdAt: addDays(t, -10) },
    { id: 'j-36', number: 'JOB-036', name: 'Greenfield Gym Lighting', projectId: 'p-green', estimateIds: ['e-0998'], siteAddress: '88 School Rd, Greenfield, OH', startDate: addDays(t, -50), endDate: addDays(t, -30), teamId: 't-b', memberIds: ['m-jake'], type: 'Commercial', status: 'Completed', description: 'LED gym lighting retrofit.', geofence: { lat: 39.35, lng: -83.38, radiusFt: 600 }, createdAt: addDays(t, -60) },
  ];

  const ck = (labels: string[], done = 0) => labels.map((label, i) => ({ id: uid('ck-'), label, done: i < done }));
  const tasks: Task[] = [
    { id: 'tk-1', jobId: 'j-39', title: 'Pull feeders to Panel L1BA3', description: 'Pull #4 THHN feeders in 1 1/4" EMT from MDP.', assigneeId: 'm-adam', foremanId: 'm-matt', startDate: addDays(t, -8), dueDate: addDays(t, -5), plannedHours: 40, status: 'Done', checklist: ck(['Verify conduit path', 'Pull feeders', 'Label conductors'], 3), createdAt: addDays(t, -22) },
    { id: 'tk-2', jobId: 'j-39', title: 'Set Panel L1BA3', description: 'Mount recessed panel, land feeders, torque and label.', assigneeId: 'm-matt', foremanId: 'm-matt', startDate: addDays(t, -4), dueDate: addDays(t, 1), plannedHours: 24, status: 'In progress', checklist: ck(['Mount panel', 'Land feeders', 'Torque to spec', 'Panel schedule'], 2), createdAt: addDays(t, -22) },
    { id: 'tk-3', jobId: 'j-39', title: 'Rough-in break room receptacles', description: 'Boxes, MC and device rough-in for the break room.', assigneeId: 'm-adam', foremanId: 'm-matt', startDate: addDays(t, 0), dueDate: addDays(t, 3), plannedHours: 30, status: 'To do', checklist: ck(['Layout boxes', 'Mount boxes', 'Pull #12 THHN', 'Make up grounds']), createdAt: addDays(t, -20) },
    { id: 'tk-4', jobId: 'j-39', title: 'Lighting trim-out', description: 'Install 42 troffers and 4 exit signs.', assigneeId: 'm-adam', foremanId: 'm-matt', startDate: addDays(t, 5), dueDate: addDays(t, 10), plannedHours: 120, status: 'To do', checklist: ck(['Install troffers', 'Install exit signs', 'Test circuits']), createdAt: addDays(t, -20) },
    { id: 'tk-5', jobId: 'j-40', title: 'Temporary power', description: 'Set temp power pole and GFCI spider box.', assigneeId: 'm-jake', foremanId: 'm-jake', startDate: addDays(t, 4), dueDate: addDays(t, 5), plannedHours: 6, status: 'To do', checklist: ck(['Set pole', 'Utility inspection']), createdAt: addDays(t, -9) },
    { id: 'tk-6', jobId: 'j-40', title: 'Branch circuit rough-in', description: 'MC rough-in for lighting and receptacles.', assigneeId: 'm-brian', foremanId: 'm-jake', startDate: addDays(t, 6), dueDate: addDays(t, 14), plannedHours: 60, status: 'To do', checklist: [], createdAt: addDays(t, -9) },
    { id: 'tk-7', jobId: 'j-36', title: 'Install high-bay fixtures', description: '', assigneeId: 'm-jake', foremanId: 'm-jake', startDate: addDays(t, -50), dueDate: addDays(t, -32), plannedHours: 54, status: 'Done', checklist: [], createdAt: addDays(t, -60) },
  ];

  const h = (text: string, by = 'John Smith', ago = 1): ChangeOrder['history'][number] => ({ at: hoursAgo(ago), by, text });
  const changeOrders: ChangeOrder[] = [
    {
      id: 'co-1', number: 'CO-001', jobId: 'j-39', title: 'Add 4 receptacles in the break room', reason: 'Owner requested additional counter receptacles after walkthrough.',
      materials: [
        { id: uid('cm-'), description: '20A Duplex Receptacle, Commercial Grade', qty: 4, unit: 'EA', unitCost: 4.85 },
        { id: uid('cm-'), description: '4" Square Box, 2-1/8" Deep', qty: 4, unit: 'EA', unitCost: 3.2 },
        { id: uid('cm-'), description: '#12 THHN Solid', qty: 120, unit: 'FT', unitCost: 0.18 },
        { id: uid('cm-'), description: '1/2" EMT Conduit', qty: 40, unit: 'FT', unitCost: 0.62 },
      ],
      laborHours: 17, laborRate: 50, markupPct: 15, status: 'Submitted', requestedBy: 'Matt Smith', createdAt: addDays(t, -1),
      history: [h('Submitted for client approval', 'John Smith', 20), h('Change order created', 'Matt Smith', 22)],
    },
  ];

  const te = (n: number, memberId: string, jobId: string, taskId: string | null, dayOffset: number, start: string, end: string, breakMin: number, status: TimeEntry['status'], description: string): TimeEntry => ({
    id: uid('te-'), number: n, memberId, jobId, taskId, date: addDays(t, dayOffset), start, end, breakMin, billable: true, description, status,
    source: 'Mobile app (geofenced)', history: [{ at: hoursAgo(-dayOffset * 24 + 2), by: 'System', text: 'Time entry logged from the Field App' }],
  });
  const timeEntries: TimeEntry[] = [
    te(1, 'm-adam', 'j-39', 'tk-1', -8, '07:00', '15:30', 30, 'Approved', 'Conduit layout for feeders.'),
    te(2, 'm-matt', 'j-39', 'tk-1', -8, '07:00', '15:30', 30, 'Approved', 'Feeder pull prep.'),
    te(3, 'm-adam', 'j-39', 'tk-1', -7, '07:00', '16:00', 30, 'Approved', 'Pulled #4 THHN feeders.'),
    te(4, 'm-matt', 'j-39', 'tk-1', -6, '07:00', '15:30', 30, 'Approved', 'Labeled and tested feeders.'),
    te(5, 'm-matt', 'j-39', 'tk-2', -4, '07:00', '15:30', 30, 'Approved', 'Mounted panel L1BA3.'),
    te(6, 'm-adam', 'j-39', 'tk-2', -3, '07:00', '15:30', 30, 'Approved', 'Landed feeders.'),
    te(7, 'm-adam', 'j-39', 'tk-2', -2, '07:00', '16:30', 30, 'Submitted', 'Torque and label circuits.'),
    te(8, 'm-matt', 'j-39', 'tk-2', -1, '07:00', '17:30', 30, 'Submitted', 'Panel make-up and circuit directory.'),
  ];

  // Matt and Adam are on site at Tower View right now (the Crew on Site page shows them).
  // Jake helped at Tower View this morning, was called to Main St Retail for the pre-construction walk, and the
  // Field App checked him in there when he arrived: a day split across two jobs.
  const clockIns: ClockIn[] = [
    { id: 'ci-matt', memberId: 'm-matt', jobId: 'j-39', taskId: 'tk-2', at: hoursAgo(2.6), endedAt: null, source: 'Manual', location: { lat: 39.9613, lng: -82.9991, accuracyFt: 16, distanceFt: 90, inside: true } },
    { id: 'ci-adam', memberId: 'm-adam', jobId: 'j-39', taskId: 'tk-3', at: hoursAgo(2.4), endedAt: null, source: 'Auto', location: { lat: 39.9609, lng: -82.9984, accuracyFt: 26, distanceFt: 160, inside: true } },
    { id: 'ci-jake-2', memberId: 'm-jake', jobId: 'j-40', taskId: null, at: hoursAgo(1.1), endedAt: null, source: 'Auto', reason: null, location: { lat: 39.9582, lng: -82.9703, accuracyFt: 20, distanceFt: 75, inside: true } },
    { id: 'ci-jake-1', memberId: 'm-jake', jobId: 'j-39', taskId: null, at: hoursAgo(4.4), endedAt: hoursAgo(1.5), source: 'Manual', endSource: 'Manual', endReason: 'Called to another job', nextJobId: 'j-40',
      location: { lat: 39.9611, lng: -82.9986, accuracyFt: 18, distanceFt: 70, inside: true } },
  ];
  const hhmm = (iso: string) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const jakeStart = hhmm(hoursAgo(4.4)), jakeEnd = hhmm(hoursAgo(1.5));
  if (jakeStart < jakeEnd) {
    timeEntries.push({ ...te(9, 'm-jake', 'j-39', null, 0, jakeStart, jakeEnd, 0, 'Submitted', 'Helped Matt with panel make-up · Left for Main St Retail Fit-out: Called to another job'), source: 'Mobile app (geofenced)' });
  }
  const crewAlerts: CrewAlert[] = [
    { id: 'ca-jake-2', at: hoursAgo(1.1), memberId: 'm-jake', jobId: 'j-40', fromJobId: 'j-39', kind: 'Arrived', reason: null, text: 'Jake Smith arrived at Main St Retail Fit-out from Tower View (automatic check-in)' },
    { id: 'ca-jake-1', at: hoursAgo(1.5), memberId: 'm-jake', jobId: 'j-40', fromJobId: 'j-39', kind: 'Switched job', reason: 'Called to another job', text: 'Jake Smith left Tower View for Main St Retail Fit-out: Called to another job' },
  ];

  const inv = (id: string, number: string, clientId: string, jobId: string | null, lines: Invoice['lines'], issue: number, due: number, status: Invoice['status'], notes = ''): Invoice => ({
    id, number, clientId, jobId, lines, taxPct: 0, issueDate: addDays(t, issue), dueDate: addDays(t, due), status, notes, paidAt: status === 'Paid' ? addDays(t, due - 3) : undefined,
  });
  const invoices: Invoice[] = [
    inv('i-1001', 'INV-1001', 'cl-abc', 'j-39', [{ id: uid('il-'), description: 'Progress billing #1 — mobilization and feeders (30%)', qty: 1, unitPrice: 30800 }], -10, -2, 'Paid'),
    inv('i-0997', 'INV-0997', 'cl-green', 'j-36', [{ id: uid('il-'), description: 'Gym LED retrofit — final billing', qty: 1, unitPrice: 19500 }], -30, 0, 'Paid'),
    inv('i-0999', 'INV-0999', 'cl-green', 'j-36', [{ id: uid('il-'), description: 'Retention release (10%)', qty: 1, unitPrice: 2166.67 }], -25, -5, 'Sent', 'Retention per contract.'),
  ];

  const activity: Activity[] = [
    { id: uid('a-'), at: hoursAgo(20), by: 'John Smith', text: 'Submitted CO-001 for client approval', entity: { type: 'co', id: 'co-1' } },
    { id: uid('a-'), at: hoursAgo(18), by: 'Matt Smith', text: 'Logged 10h on Tower View', entity: { type: 'job', id: 'j-39' } },
    { id: uid('a-'), at: hoursAgo(16), by: 'System', text: 'AI takeoff finished on Northside_E-Series_Rev2.pdf (21 items)', entity: { type: 'takeoff', id: 'to-north' } },
    { id: uid('a-'), at: hoursAgo(30), by: 'Laura Chen', text: 'Paid INV-1001 ($30,800.00)', entity: { type: 'invoice', id: 'i-1001' } },
  ];

  // Field questions: one waiting with the crew held up, one answered, one closed.
  const fieldQuestions: FieldQuestion[] = [
    { id: 'q-1', number: 'RFI-0001', jobId: 'j-39', taskId: null, documentId: null, documentName: 'E-101 Power plan', page: 3, askedById: 'm-matt',
      question: 'Panel LP-2 on E-101 shows a 100A feed but the one-line on E-001 says 125A. Which do we run? We have 1" EMT in the wall already.',
      blocking: true, needBy: addDays(t, 1), photos: [], status: 'Open', answer: '', answeredBy: '', answeredAt: null, createdAt: hoursAgo(26),
      history: [{ at: hoursAgo(26), by: 'Matt Smith', text: 'Asked' }] },
    { id: 'q-2', number: 'RFI-0002', jobId: 'j-39', taskId: null, documentId: null, documentName: 'E-201 Lighting', page: 1, askedById: 'm-adam',
      question: 'Two fixtures in the north corridor land on a duct. Can we shift them 18 inches east?',
      blocking: false, needBy: null, photos: [], status: 'Answered', answer: 'Yes, shift them east and keep the spacing even. Mark it on the as-built.', answeredBy: 'John Smith',
      answeredAt: hoursAgo(20), createdAt: hoursAgo(44), history: [{ at: hoursAgo(44), by: 'Adam Smith', text: 'Asked' }, { at: hoursAgo(20), by: 'John Smith', text: 'Answered' }] },
    { id: 'q-3', number: 'RFI-0003', jobId: 'j-40', taskId: null, documentId: null, documentName: '', page: null, askedById: 'm-jake',
      question: 'Is the roof unit circuit ours or the mechanical contractor\'s? Nothing on the drawings says.',
      blocking: false, needBy: null, photos: [], status: 'Closed', answer: 'Ours up to the disconnect at the unit. Mechanical takes it from there.', answeredBy: 'John Smith',
      answeredAt: hoursAgo(70), createdAt: hoursAgo(76),
      history: [{ at: hoursAgo(76), by: 'Jake Smith', text: 'Asked' }, { at: hoursAgo(70), by: 'John Smith', text: 'Answered' }, { at: hoursAgo(68), by: 'Jake Smith', text: 'Closed' }] },
  ];

  return applyServiceDemo(applyCommercialDemo({
    ...emptyDatabase(),
    account,
    members,
    teams,
    commodities: STARTER_COMMODITIES.map((c) => ({ ...c })),
    clients,
    projects,
    takeoffs,
    estimates,
    jobs,
    tasks,
    changeOrders,
    timeEntries,
    clockIns,
    crewAlerts,
    invoices,
    calcs: [],
    fieldQuestions,
    fieldPlans: [],
    activity: activity.sort((a, b) => b.at.localeCompare(a.at)),
    counters: { estimate: 1002, job: 40, co: 1, time: 9, invoice: 1001, receipt: 20481, rfi: 3 },
  }));
}

export function emptyDatabase(): Database {
  return {
    version: DB_VERSION, account: null, members: [], teams: [], commodities: [], clients: [], projects: [], takeoffs: [],
    estimates: [], jobs: [], tasks: [], changeOrders: [], timeEntries: [], clockIns: [], crewAlerts: [], invoices: [], calcs: [], activity: [],
    assemblies: [], payApps: [], purchaseOrders: [], bills: [], dailyReports: [], tmTickets: [], permits: [],
    serviceSites: [], serviceTemplates: [], serviceCalls: [], fieldQuestions: [], fieldPlans: [],
    counters: { estimate: 1000, job: 0, co: 0, time: 0, invoice: 1000, receipt: 20000, payapp: 0, po: 2000, tm: 0, service: 0, rfi: 0 },
  };
}
