// Builds a small, real two-sheet electrical PDF (power and lighting plans at 1/8" = 1'-0") so the measuring tools
// can be tried without a drawing on hand. Written as raw PDF operators; every number is in points (72 per inch).

const W = 1224, H = 792; // 17 x 11 in, ANSI B
const FT = 9; // 1/8" = 1'-0" -> 9 points per foot
const X0 = 72, Y0 = 170; // building corner

const esc = (s: string) => s.replace(/[\\()]/g, (c) => '\\' + c);
const text = (x: number, y: number, size: number, s: string, bold = false) => `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${esc(s)}) Tj ET`;
const rect = (x: number, y: number, w: number, h: number) => `${x} ${y} ${w} ${h} re S`;
const line = (pts: [number, number][]) => pts.map(([x, y], i) => `${x} ${y} ${i ? 'l' : 'm'}`).join(' ') + ' S';
const circle = (cx: number, cy: number, r: number) => {
  const k = 0.5523 * r;
  return `${cx + r} ${cy} m ${cx + r} ${cy + k} ${cx + k} ${cy + r} ${cx} ${cy + r} c ${cx - k} ${cy + r} ${cx - r} ${cy + k} ${cx - r} ${cy} c ${cx - r} ${cy - k} ${cx - k} ${cy - r} ${cx} ${cy - r} c ${cx + k} ${cy - r} ${cx + r} ${cy - k} ${cx + r} ${cy} c S`;
};
const ft = (x: number, y: number): [number, number] => [X0 + x * FT, Y0 + y * FT];

function sheet(title: string, number: string, body: string[]) {
  // Walls break at each doorway, with the door leaf and its swing drawn in light line, the way a floor plan shows it.
  const doorAt = (h: boolean, at: number, from: number, w: number) => {
    const [hx, hy] = h ? ft(from, at) : ft(at, from), r = w * FT, k = 0.5523 * r;
    return h
      ? `${hx} ${hy} m ${hx} ${hy + r} l S ${hx} ${hy + r} m ${hx + k} ${hy + r} ${hx + r} ${hy + k} ${hx + r} ${hy} c S`
      : `${hx} ${hy} m ${hx + r} ${hy} l S ${hx + r} ${hy} m ${hx + r} ${hy + k} ${hx + k} ${hy + r} ${hx} ${hy + r} c S`;
  };
  const wall = (h: boolean, at: number, lo: number, hi: number, doors: [number, number][]) => {
    const cuts = [lo, ...doors.flatMap(([d, w]) => [d, d + w]), hi];
    const out: string[] = [];
    for (let i = 0; i < cuts.length; i += 2) out.push(line(h ? [ft(cuts[i], at), ft(cuts[i + 1], at)] : [ft(at, cuts[i]), ft(at, cuts[i + 1])]));
    return out.join(' ');
  };
  const doorSwings = [
    doorAt(true, 0, 52, 6), doorAt(false, 40, 23, 3), doorAt(false, 40, 31, 3), doorAt(false, 76, 22.5, 3),
    doorAt(false, 76, 29, 3), doorAt(true, 22, 56, 3), doorAt(true, 34, 56, 3),
  ];
  const walls = [
    '0.1 0.1 0.1 RG 3 w',
    wall(true, 0, 0, 110, [[52, 6]]), wall(true, 56, 0, 110, []), wall(false, 0, 0, 56, []), wall(false, 110, 0, 56, []),
    '1.5 w',
    wall(false, 40, 0, 56, [[23, 3], [31, 3]]), wall(false, 76, 0, 56, [[22.5, 3], [29, 3]]),
    line([ft(0, 30), ft(40, 30)]), line([ft(76, 26), ft(110, 26)]),
    wall(true, 22, 40, 76, [[56, 3]]), wall(true, 34, 40, 76, [[56, 3]]),
    '0.5 w', ...doorSwings,
  ];
  const rooms = [
    text(X0 + 14 * FT, Y0 + 44 * FT, 11, 'OPEN OFFICE 101'), text(X0 + 12 * FT, Y0 + 14 * FT, 11, 'CONFERENCE 102'),
    text(X0 + 50 * FT, Y0 + 27 * FT, 11, 'CORRIDOR'), text(X0 + 52 * FT, Y0 + 44 * FT, 11, 'BREAK ROOM 104'), text(X0 + 52 * FT, Y0 + 10 * FT, 11, 'STORAGE 105'),
    text(X0 + 86 * FT, Y0 + 42 * FT, 11, 'OFFICE 106'), text(X0 + 84 * FT, Y0 + 12 * FT, 11, 'ELECTRICAL 107'),
  ];
  const tb = [
    '0 0 0 RG 1 w', rect(24, 24, W - 48, H - 48), rect(W - 324, 24, 300, 110),
    text(W - 312, 112, 9, 'ABC ELECTRIC CO  |  SAMPLE PROJECT'),
    text(W - 312, 88, 16, title, true),
    text(W - 312, 66, 10, 'SCALE: 1/8" = 1\'-0"'),
    text(W - 312, 46, 10, 'Breeze.Ai sample sheet for measuring'),
    text(W - 84, 46, 22, number, true),
    // graphic scale bar: 0, 8, 16 ft
    '2 w', line([[72, 80], [72 + 16 * FT, 80]]), line([[72, 74], [72, 86]]), line([[72 + 8 * FT, 76], [72 + 8 * FT, 84]]), line([[72 + 16 * FT, 74], [72 + 16 * FT, 86]]),
    text(68, 60, 8, '0'), text(68 + 8 * FT, 60, 8, "8'"), text(66 + 16 * FT, 60, 8, "16'"),
  ];
  return ['0 0 0 rg', ...walls, ...rooms, ...body, ...tb].join('\n');
}

function powerPlan() {
  const recep: [number, number][] = [
    [4, 52], [14, 54], [26, 54], [36, 52], [38, 40], [2, 40], [20, 32], [4, 33], // open office
    [4, 26], [20, 28], [36, 26], [36, 6], [20, 2], [4, 8], // conference
    [44, 52], [56, 54], [68, 54], [72, 44], // break room
    [80, 52], [96, 54], [106, 44], [82, 30], // office
    [44, 4], [72, 6], // storage
  ];
  const sym = (p: [number, number]) => { const [x, y] = ft(...p); return [circle(x, y, 6), line([[x - 3, y - 2.5], [x - 3, y + 2.5]]), line([[x + 3, y - 2.5], [x + 3, y + 2.5]])].join(' '); };
  const panel = ft(100, 4);
  const runs: [number, number][][] = [
    [[38, 40], [40, 40], [40, 24], [76, 24], [100, 24], [100, 7]],
    [[36, 26], [40, 26], [40, 23], [100, 23]],
    [[72, 44], [76, 44], [76, 25], [99, 25], [99, 7]],
    [[82, 30], [99, 30], [99, 25]],
  ];
  return sheet('FIRST FLOOR POWER PLAN', 'E-101', [
    '0 0 0 RG 1.2 w', ...recep.map(sym),
    '0.8 w', rect(panel[0] - 18, panel[1] - 6, 36, 14), text(panel[0] - 14, panel[1] + 12, 9, 'PANEL L1'),
    '0.15 0.3 0.75 RG 1.4 w [6 4] 0 d', ...runs.map((r) => line(r.map((p) => ft(...p)))), '[] 0 d',
    '0 0 0 RG', text(X0 + 2 * FT, Y0 - 24, 9, 'Duplex receptacle symbol: circle with two lines. Home runs dashed, to Panel L1.'),
  ]);
}

function lightingPlan() {
  const out: string[] = ['0 0 0 RG 1 w'];
  const troffer = (x: number, y: number) => { const [px, py] = ft(x, y); out.push(rect(px, py, 2 * FT, 4 * FT), line([[px, py], [px + 2 * FT, py + 4 * FT]])); };
  for (let x = 4; x <= 34; x += 8) for (let y = 36; y <= 50; y += 7) troffer(x, y); // open office: 4 x 3
  for (let x = 6; x <= 30; x += 8) for (const y of [8, 18]) troffer(x, y); // conference
  for (let x = 46; x <= 70; x += 8) troffer(x, 27); // corridor
  for (let x = 46; x <= 68; x += 11) for (const y of [40, 48]) troffer(x, y); // break room
  for (const x of [84, 96]) for (const y of [34, 44]) troffer(x, y); // office
  const exits: [number, number][] = [[2, 28], [58, 31], [108, 20]];
  for (const e of exits) { const [x, y] = ft(...e); out.push(rect(x - 8, y - 5, 16, 10), text(x - 6, y - 3, 6, 'EX')); }
  const sw: [number, number][] = [[39, 44], [39, 20], [43, 38], [78, 38]];
  for (const s of sw) { const [x, y] = ft(...s); out.push(text(x, y, 12, '$')); }
  return sheet('FIRST FLOOR LIGHTING PLAN', 'E-201', [...out, text(X0 + 2 * FT, Y0 - 24, 9, '2x4 LED troffer: rectangle with diagonal. EX = exit sign. $ = switch.')]);
}

export function samplePlanPdf(): Blob {
  const pages = [powerPlan(), lightingPlan()];
  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add('');
  const pagesObj = add('');
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const kids: number[] = [];
  for (const content of pages) {
    const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([out], { type: 'application/pdf' });
}

/** Points per foot for common architectural and engineering scales. */
export const SCALES: { label: string; ptsPerFt: number }[] = [
  { label: '1/16" = 1\'-0"', ptsPerFt: 4.5 },
  { label: '3/32" = 1\'-0"', ptsPerFt: 6.75 },
  { label: '1/8" = 1\'-0"', ptsPerFt: 9 },
  { label: '3/16" = 1\'-0"', ptsPerFt: 13.5 },
  { label: '1/4" = 1\'-0"', ptsPerFt: 18 },
  { label: '1/2" = 1\'-0"', ptsPerFt: 36 },
  { label: '1" = 10\'', ptsPerFt: 7.2 },
  { label: '1" = 20\'', ptsPerFt: 3.6 },
  { label: '1" = 40\'', ptsPerFt: 1.8 },
];
