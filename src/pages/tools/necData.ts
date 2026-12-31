// Reference values from the NEC (2023). Areas in square inches, ampacity at 75°C copper.

export const SIZES = ['14', '12', '10', '8', '6', '4', '3', '2', '1', '1/0', '2/0', '3/0', '4/0', '250', '300', '350', '500'] as const;
export type Size = (typeof SIZES)[number];
export const sizeLabel = (s: string) => (/^\d{3}$/.test(s) ? `${s} kcmil` : `#${s} AWG`);

/** Chapter 9, Table 5: approximate conductor area, sq in */
export const WIRE_AREA: Record<'THHN' | 'XHHW', Record<Size, number>> = {
  THHN: { '14': 0.0097, '12': 0.0133, '10': 0.0211, '8': 0.0366, '6': 0.0507, '4': 0.0824, '3': 0.0973, '2': 0.1158, '1': 0.1562, '1/0': 0.1855, '2/0': 0.2223, '3/0': 0.2679, '4/0': 0.3237, '250': 0.397, '300': 0.4608, '350': 0.5242, '500': 0.7073 },
  XHHW: { '14': 0.0139, '12': 0.0181, '10': 0.0243, '8': 0.0437, '6': 0.059, '4': 0.0814, '3': 0.0962, '2': 0.1146, '1': 0.1534, '1/0': 0.1825, '2/0': 0.219, '3/0': 0.2642, '4/0': 0.3197, '250': 0.3904, '300': 0.4536, '350': 0.5166, '500': 0.6984 },
};

export const TRADE_SIZES = ['1/2', '3/4', '1', '1 1/4', '1 1/2', '2', '2 1/2', '3', '3 1/2', '4'] as const;
/** Chapter 9, Table 4: total internal area (100%), sq in */
export const CONDUIT_AREA: Record<'EMT' | 'PVC Sch 40' | 'RMC', Record<(typeof TRADE_SIZES)[number], number>> = {
  EMT: { '1/2': 0.304, '3/4': 0.533, '1': 0.864, '1 1/4': 1.496, '1 1/2': 2.036, '2': 3.356, '2 1/2': 5.858, '3': 8.846, '3 1/2': 11.545, '4': 14.753 },
  'PVC Sch 40': { '1/2': 0.285, '3/4': 0.508, '1': 0.832, '1 1/4': 1.453, '1 1/2': 1.986, '2': 3.291, '2 1/2': 4.695, '3': 7.268, '3 1/2': 9.737, '4': 12.554 },
  RMC: { '1/2': 0.314, '3/4': 0.549, '1': 0.887, '1 1/4': 1.526, '1 1/2': 2.071, '2': 3.408, '2 1/2': 4.866, '3': 7.499, '3 1/2': 10.01, '4': 12.882 },
};
/** Chapter 9, Table 1 */
export const fillLimit = (n: number) => (n === 1 ? 53 : n === 2 ? 31 : 40);

/** Chapter 9, Table 8: area in circular mils */
export const CMIL: Record<Size, number> = { '14': 4110, '12': 6530, '10': 10380, '8': 16510, '6': 26240, '4': 41740, '3': 52620, '2': 66360, '1': 83690, '1/0': 105600, '2/0': 133100, '3/0': 167800, '4/0': 211600, '250': 250000, '300': 300000, '350': 350000, '500': 500000 };
/** Table 310.16, 75°C */
export const AMPACITY: Record<'Copper' | 'Aluminum', Partial<Record<Size, number>>> = {
  Copper: { '14': 20, '12': 25, '10': 35, '8': 50, '6': 65, '4': 85, '3': 100, '2': 115, '1': 130, '1/0': 150, '2/0': 175, '3/0': 200, '4/0': 230, '250': 255, '300': 285, '350': 310, '500': 380 },
  Aluminum: { '12': 20, '10': 30, '8': 40, '6': 50, '4': 65, '3': 75, '2': 90, '1': 100, '1/0': 120, '2/0': 135, '3/0': 155, '4/0': 180, '250': 205, '300': 230, '350': 250, '500': 310 },
};
/** Resistivity constant K (ohm-cmil/ft) */
export const K = { Copper: 12.9, Aluminum: 21.2 };

export const COLOR_SYSTEMS = {
  '120/208V 3-phase': { phases: ['Black', 'Red', 'Blue'], neutral: 'White', ground: 'Green', vln: 120 },
  '277/480V 3-phase': { phases: ['Brown', 'Orange', 'Yellow'], neutral: 'Gray', ground: 'Green', vln: 277 },
  '120/240V 1-phase': { phases: ['Black', 'Red'], neutral: 'White', ground: 'Green', vln: 120 },
} as const;
export type ColorSystem = keyof typeof COLOR_SYSTEMS;
export const SWATCH: Record<string, string> = { Black: '#111827', Red: '#dc2626', Blue: '#2563eb', Brown: '#7c4a1e', Orange: '#f97316', Yellow: '#eab308', White: '#f8fafc', Gray: '#9ca3af', Green: '#16a34a' };
