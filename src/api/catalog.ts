// The standard electrical catalog: starter prices and NECA-style install hours for common items. New workspaces get
// it on sign-up, and an existing price list can add whatever it is missing from the Price list page. Prices are
// starting points only; each contractor should check them against their own supplier.
import type { Commodity } from './types';

type Row = Omit<Commodity, 'id'>;
const r = (category: string, name: string, unit: string, unitCost: number, laborHours: number): Row => ({ category, name, unit, unitCost, laborHours });

/** Copper THHN/THWN-2 sizes, smallest to largest: [size, $/ft, labor hrs/ft]. */
export const WIRE_SIZES: [string, number, number][] = [
  ['#14', 0.12, 0.004], ['#12', 0.18, 0.005], ['#10', 0.29, 0.006], ['#8', 0.53, 0.008], ['#6', 0.82, 0.01],
  ['#4', 1.25, 0.012], ['#3', 1.58, 0.014], ['#2', 1.95, 0.016], ['#1', 2.26, 0.018], ['#1/0', 2.9, 0.02],
  ['#2/0', 3.6, 0.022], ['#3/0', 4.5, 0.025], ['#4/0', 5.6, 0.028], ['250 kcmil', 6.8, 0.032], ['300 kcmil', 8.1, 0.035],
  ['350 kcmil', 9.4, 0.038], ['500 kcmil', 13.2, 0.045],
];

/** Trade sizes with [EMT $/ft, EMT hrs/ft, Rigid $/ft, Rigid hrs/ft, PVC $/ft, PVC hrs/ft]. */
const CONDUIT: [string, number, number, number, number, number, number][] = [
  ['1/2"', 0.62, 0.035, 3.4, 0.06, 0.45, 0.03],
  ['3/4"', 0.98, 0.04, 4.1, 0.07, 0.58, 0.035],
  ['1"', 1.65, 0.05, 5.9, 0.085, 0.85, 0.04],
  ['1 1/4"', 2.65, 0.06, 7.8, 0.1, 1.15, 0.05],
  ['1 1/2"', 3.2, 0.07, 9.2, 0.12, 1.4, 0.055],
  ['2"', 4.1, 0.085, 12.0, 0.15, 1.85, 0.065],
  ['2 1/2"', 8.5, 0.11, 22.0, 0.2, 2.9, 0.08],
  ['3"', 10.2, 0.13, 28.0, 0.24, 3.8, 0.095],
  ['3 1/2"', 12.8, 0.15, 34.0, 0.28, 4.6, 0.11],
  ['4"', 14.5, 0.17, 40.0, 0.32, 5.4, 0.125],
];

function build(): Row[] {
  const rows: Row[] = [];
  for (const [size, cost, hrs] of WIRE_SIZES) {
    // Small sizes come both ways; #8 and up are stranded only.
    if (['#14', '#12', '#10'].includes(size)) rows.push(r('Conductors', `${size} THHN Solid`, 'FT', cost, hrs));
    rows.push(r('Conductors', `${size} THHN Stranded`, 'FT', cost, hrs));
  }
  for (const [size, cost, hrs] of [['#12', 0.24, 0.005], ['#10', 0.36, 0.006], ['#8', 0.65, 0.008], ['#6', 0.98, 0.01], ['#4', 1.45, 0.012], ['#2', 2.2, 0.016], ['#1', 2.53, 0.018], ['#1/0', 3.2, 0.02]] as [string, number, number][]) {
    rows.push(r('Conductors', `${size} XHHW Stranded`, 'FT', cost, hrs));
  }
  for (const [name, cost, hrs] of [['#14/2C MC Solid', 0.78, 0.016], ['#12/2C MC Solid', 0.92, 0.018], ['#12/3C MC Solid', 1.28, 0.02], ['#10/2C MC Solid', 1.42, 0.02], ['#10/3C MC Solid', 1.95, 0.022]] as [string, number, number][]) {
    rows.push(r('Conductors', name, 'FT', cost, hrs));
  }
  for (const [size, emt, emtH, rgd, rgdH, pvc, pvcH] of CONDUIT) {
    rows.push(r('Conduit', `${size} EMT Conduit`, 'FT', emt, emtH));
    rows.push(r('Conduit', `${size} Rigid Conduit (RMC)`, 'FT', rgd, rgdH));
    rows.push(r('Conduit', `${size} PVC Conduit, Sch 40`, 'FT', pvc, pvcH));
    const k = CONDUIT.findIndex((c) => c[0] === size) + 1;
    rows.push(r('Fittings', `${size} EMT Connector, Steel Set Screw`, 'EA', round(0.45 * k * k * 0.35 + 0.45), round(0.06 + 0.02 * k)));
    rows.push(r('Fittings', `${size} EMT Coupling, Steel Set Screw`, 'EA', round(0.4 * k * k * 0.33 + 0.4), round(0.05 + 0.015 * k)));
    rows.push(r('Fittings', `${size} Rigid Coupling`, 'EA', round(1.2 * k * k * 0.4 + 1.5), round(0.08 + 0.02 * k)));
    rows.push(r('Fittings', `${size} EMT 90° Elbow`, 'EA', round(1.1 * k * k * 0.45 + 1.2), round(0.1 + 0.04 * k)));
    rows.push(r('Fittings', `${size} Plastic Bushing`, 'EA', round(0.12 * k + 0.1), 0.05));
    rows.push(r('Fittings', `${size} One-Hole Strap`, 'EA', round(0.08 * k + 0.12), 0.05));
  }
  for (const [s, f] of [['1/2"', 0.85], ['3/4"', 1.1]] as [string, number][]) rows.push(r('Conduit', `${s} Flexible Steel Conduit`, 'FT', f, 0.03));
  // Branch and feeder breakers, bolt-on.
  for (const [p, amps, base] of [['1P', [15, 20, 30], 11.4], ['2P', [20, 30, 40, 50, 60], 32], ['3P', [20, 30, 40, 60, 100, 200], 120]] as [string, number[], number][]) {
    for (const a of amps) rows.push(r('Breakers', `${a}A/${p} Circuit Breaker`, 'EA', round(base * (1 + Math.max(0, a - 20) / 60)), p === '1P' ? 0.3 : p === '2P' ? 0.5 : a >= 100 ? 1 : 0.75));
  }
  rows.push(r('Breakers', '20A/1P GFCI Circuit Breaker', 'EA', 54, 0.4), r('Breakers', '20A/1P AFCI Circuit Breaker', 'EA', 48, 0.4));
  rows.push(
    r('Panels', '100A Panelboard, 208Y/120V, 3PH, 24 Circuit', 'EA', 980, 6), r('Panels', '225A Panelboard, 208Y/120V, 3PH, 42 Circuit', 'EA', 1850, 10),
    r('Panels', '400A Panelboard, 208Y/120V, 3PH, 42 Circuit', 'EA', 3900, 16),
    r('Disconnects', '30A/3P Safety Switch, Non-Fused, NEMA 1', 'EA', 120, 1.5), r('Disconnects', '60A/3P Safety Switch, Fused, NEMA 3R', 'EA', 310, 2),
    r('Disconnects', '100A/3P Safety Switch, Fused, NEMA 3R', 'EA', 520, 3), r('Disconnects', '200A/3P Safety Switch, Fused, NEMA 3R', 'EA', 1150, 4.5),
    r('Boxes', '4" Square Box, 1-1/2" Deep', 'EA', 2.4, 0.2), r('Boxes', '4" Square Box, 2-1/8" Deep', 'EA', 3.2, 0.25),
    r('Boxes', '4" Square Mud Ring, 1-Gang', 'EA', 1.1, 0.05), r('Boxes', '4" Square Mud Ring, 2-Gang', 'EA', 1.3, 0.05),
    r('Boxes', '4" Octagon Box, 1-1/2" Deep', 'EA', 2.1, 0.2), r('Boxes', 'Handy Box, 1-Gang', 'EA', 1.6, 0.2),
    r('Boxes', 'Splice Pull Box, 6x6x4', 'EA', 18.5, 0.6), r('Boxes', 'Splice Pull Box, 12x12x6', 'EA', 48, 1),
    r('Devices', '15A Duplex Receptacle, Commercial Grade', 'EA', 3.6, 0.4), r('Devices', '20A Duplex Receptacle, Commercial Grade', 'EA', 4.85, 0.4),
    r('Devices', '20A GFCI Receptacle', 'EA', 21.5, 0.5), r('Devices', '20A Weather-Resistant GFCI Receptacle', 'EA', 26, 0.5),
    r('Devices', 'Single Pole Switch, 20A', 'EA', 3.9, 0.35), r('Devices', '3-Way Switch, 20A', 'EA', 6.8, 0.4), r('Devices', '4-Way Switch, 20A', 'EA', 18, 0.45),
    r('Devices', 'LED Dimmer, 0-10V', 'EA', 42, 0.5), r('Devices', 'Occupancy Sensor, Wall', 'EA', 48, 0.5), r('Devices', 'Occupancy Sensor, Ceiling', 'EA', 72, 0.75),
    r('Devices', 'Stainless Device Plate', 'EA', 2.4, 0.05), r('Devices', 'In-Use Weatherproof Cover', 'EA', 14, 0.15),
    r('Lighting', '2x4 LED Troffer, 40W', 'EA', 89, 1), r('Lighting', '2x2 LED Troffer, 30W', 'EA', 78, 0.9), r('Lighting', '6" LED Downlight', 'EA', 52, 0.75),
    r('Lighting', 'LED High Bay, 150W', 'EA', 210, 1.5), r('Lighting', 'LED Wall Pack, 40W', 'EA', 145, 1.25), r('Lighting', 'LED Exit Sign, Battery Backup', 'EA', 46, 0.75),
    r('Lighting', 'Emergency Light, Twin Head', 'EA', 38, 0.75), r('Lighting', 'Exit / Emergency Combo', 'EA', 72, 0.9),
    r('Grounding', '#6 Bare Copper, Solid', 'FT', 0.75, 0.01), r('Grounding', '#4 Bare Copper, Solid', 'FT', 1.15, 0.012), r('Grounding', '#2 Bare Copper, 7-Strand', 'FT', 2.1, 0.015),
    r('Grounding', '#3/0 Bare Copper, 19-Strand', 'FT', 5.8, 0.025), r('Grounding', 'Ground Rod, 5/8" x 10\'', 'EA', 24, 0.75), r('Grounding', 'Ground Rod Clamp, Acorn', 'EA', 3.5, 0.1),
    r('Supports', 'Unistrut Channel, 1-5/8", 10\'', 'EA', 38, 0.4), r('Supports', '3/8" Threaded Rod, 10\'', 'EA', 9.5, 0.2), r('Supports', 'Beam Clamp, 3/8"', 'EA', 2.8, 0.1),
    r('Supports', 'Ceiling Support Wire Kit', 'EA', 1.35, 0.1), r('Connectors', 'Wire Nut, Assorted', 'EA', 0.12, 0.01), r('Connectors', 'Compression Connector', 'EA', 9.6, 0.3),
  );
  return rows;
}
const round = (n: number) => Math.round(n * 100) / 100;

export const STANDARD_CATALOG: Row[] = build();

/** Catalog items the price list does not have yet (matched by name and unit, ignoring case). */
export function missingFromCatalog(have: Pick<Commodity, 'name' | 'unit'>[]): Row[] {
  const seen = new Set(have.map((c) => `${c.name.trim().toLowerCase()}|${c.unit.toUpperCase()}`));
  return STANDARD_CATALOG.filter((c) => !seen.has(`${c.name.toLowerCase()}|${c.unit}`));
}

/* ------------------------------------------------------------ wire size and type */
const WIRE_RE = /^(#\d+(?:\/0)?|\d{3}\s*kcmil)\s+(THHN|THWN|XHHW)(?:[-/ ]?\d)?(?:\s+(Solid|Stranded))?\b/i;
export interface WireSpec { size: string; type: string; strand: 'Solid' | 'Stranded' | '' }
const norm = (s: string) => s.replace(/^#?(\d{3})\s*kcmil$/i, '$1 kcmil').replace(/^#?(\d+(?:\/0)?)$/, '#$1');

/** Reads "#12 THHN Stranded" style names. Null for anything that isn't a single building wire. */
export function parseWire(name: string): WireSpec | null {
  const m = WIRE_RE.exec(name.trim());
  if (!m) return null;
  return { size: norm(m[1]), type: m[2].toUpperCase(), strand: (m[3] ? (m[3][0].toUpperCase() + m[3].slice(1).toLowerCase()) : '') as WireSpec['strand'] };
}
const SIZE_ORDER = WIRE_SIZES.map((w) => w[0]);
export const sizeRank = (s: string) => { const i = SIZE_ORDER.indexOf(s); return i < 0 ? 99 : i; };

/** Every wire of the same type on the price list, keyed by size, for the size and solid/stranded pickers. */
export function wireFamily<T extends Commodity>(items: T[], type: string): { item: T; spec: WireSpec }[] {
  return items.map((item) => ({ item, spec: parseWire(item.name) })).filter((x): x is { item: T; spec: WireSpec } => !!x.spec && x.spec.type === type)
    .sort((a, b) => sizeRank(a.spec.size) - sizeRank(b.spec.size));
}

/* ------------------------------------------------------------ runs: conduit and wire priced apart */
const CONDUIT_RE = /(\d+(?:\s+\d\/\d|\/\d|\.\d+)?)\s*(?:"|”|''|IN\.?)?\s*(?:C\.?\s*)?\b(EMT|RMC|RIGID|IMC|PVC)\b/i;
const COUNT_RE = /(?:\((\d{1,2})\)\s*|(\d{1,2})\s*[-x×]?\s*)(#\s?\d+(?:\/0)?|\d{3}\s*kcmil)/i;
const SIZE_RE = /(#\s?\d+(?:\/0)?|\d{3}\s*kcmil)\b/i;
const CONDUIT_NAME: Record<string, string> = { EMT: 'EMT Conduit', RMC: 'Rigid Conduit (RMC)', RIGID: 'Rigid Conduit (RMC)', IMC: 'Rigid Conduit (RMC)', PVC: 'PVC Conduit, Sch 40' };
const tradeSize = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return ({ '.5': '1/2', '0.5': '1/2', '.75': '3/4', '0.75': '3/4', '1.25': '1 1/4', '1.5': '1 1/2', '2.5': '2 1/2', '3.5': '3 1/2' } as Record<string, string>)[t] ?? t;
};

export interface RunParts {
  conduit: { name: string } | null;
  wire: { size: string; count: number; countGiven: boolean } | null;
}

/** Pulls the conduit and the conductors out of a run's name, e.g. "Home run, 3#12 THHN in 3/4" EMT". */
export function splitRun(name: string): RunParts | null {
  const up = name.toUpperCase();
  const c = CONDUIT_RE.exec(up);
  const sz = SIZE_RE.exec(up);
  const home = /HOME ?RUN/.test(up);
  if (!sz || (!c && !home)) return null;
  const cnt = COUNT_RE.exec(up);
  const count = cnt ? parseInt(cnt[1] ?? cnt[2], 10) : 0;
  return {
    conduit: c ? { name: `${tradeSize(c[1])}" ${CONDUIT_NAME[c[2]]}` } : home ? { name: '3/4" EMT Conduit' } : null,
    wire: { size: norm(sz[1].replace(/\s/g, '')), count: count >= 1 && count <= 12 ? count : 3, countGiven: count >= 1 && count <= 12 },
  };
}

/** The price list item for a wire size, preferring the type and stranding already chosen. */
export function findWire<T extends Commodity>(items: T[], size: string, like?: WireSpec | null): T | undefined {
  const fam = items.map((item) => ({ item, spec: parseWire(item.name) })).filter((x) => x.spec && x.spec.size === size);
  const score = (s: WireSpec) => (s.type === (like?.type ?? 'THHN') ? 2 : 0) + (like?.strand && s.strand === like.strand ? 1 : s.strand === 'Stranded' ? 0.5 : 0);
  return fam.sort((a, b) => score(b.spec!) - score(a.spec!))[0]?.item;
}
