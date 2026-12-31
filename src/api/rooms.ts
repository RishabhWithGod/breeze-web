// Room and area names read off a plan sheet's text ("OFFICE 302", "CONF. RM 214", "CORRIDOR"), so the 3D view can say
// where a device is the way the prints do: "3rd floor · Office 302". Works on the PDF's text layer; scanned sheets have
// none and simply get no names. Pure functions, so they are tested on their own.

/** One piece of text on the sheet, in the same top-left page space as the devices, with its letter height. */
export interface SheetWord { str: string; x: number; y: number; size: number; w?: number }
/** `x` is where the text starts; `cx` its middle, when the text's width is known. */
export interface RoomLabel { name: string; x: number; y: number; cx?: number }

// Words that name a room or an area on architectural and electrical plans.
const ROOM_WORDS = [
  'OFFICE', 'OFFICES', 'OPEN OFFICE', 'CONFERENCE', 'CONF', 'CONF.', 'MEETING', 'HUDDLE', 'CORRIDOR', 'CORR', 'CORR.', 'HALL', 'HALLWAY', 'LOBBY', 'VESTIBULE', 'VEST.',
  'RECEPTION', 'WAITING', 'BREAK', 'BREAKROOM', 'BREAK RM', 'KITCHEN', 'KITCHENETTE', 'PANTRY', 'CAFE', 'CAFETERIA', 'DINING', 'STORAGE', 'STOR', 'STOR.', 'STORE',
  'MECH', 'MECH.', 'MECHANICAL', 'ELEC', 'ELEC.', 'ELECTRICAL', 'ELECTRICAL ROOM', 'IDF', 'MDF', 'SERVER', 'DATA', 'TELECOM', 'JANITOR', 'JAN', 'JAN.', 'CUSTODIAL',
  'TOILET', 'RESTROOM', "MEN'S", "WOMEN'S", 'MEN', 'WOMEN', 'UNISEX', 'LOCKER', 'LOCKERS', 'SHOWER', 'CLASSROOM', 'CLASS', 'LAB', 'LIBRARY', 'GYM', 'GYMNASIUM',
  'STAIR', 'STAIRS', 'ELEVATOR', 'ELEV', 'ELEV.', 'WORKROOM', 'WORK RM', 'COPY', 'MAIL', 'NURSE', 'EXAM', 'SALES', 'SALES FLOOR', 'RETAIL', 'TENANT', 'WAREHOUSE',
  'SHOP', 'GARAGE', 'LOADING', 'DOCK', 'MULTIPURPOSE', 'LOUNGE', 'TRAINING', 'STUDIO', 'BEDROOM', 'BATH', 'LIVING', 'FAMILY', 'GROUP', 'SMALL GROUP', 'RR', 'MENS', 'WOMENS', 'BOYS', 'GIRLS', 'PRINCIPAL', 'CLINIC', 'COMMONS', 'GATHERING', 'RESOURCE', 'LAUNDRY', 'CLOSET', 'UTILITY',
];
const WORD_SET = new Set(ROOM_WORDS);
// Title blocks, notes and schedules use the same words; their text is long or says what it is.
const NOT_A_ROOM = /\b(PLAN|PLANS|SCHEDULE|NOTES?|LEGEND|SHEET|DETAIL|SCALE|DRAWING|PROJECT|REVISION|ISSUED|KEYNOTES?|PANEL|CIRCUIT|SEE|PROVIDE|TYP)\b/;
const ROOM_NO = /^[A-Z]?\d{2,4}[A-Z]?$/;

const cap = (s: string) => s.toLowerCase().replace(/(^|[\s/-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\bRm\b/, 'Room').replace(/\bConf\b\.?/, 'Conference')
  .replace(/\bCorr\b\.?/, 'Corridor').replace(/\bMech\b\.?/, 'Mechanical').replace(/\bElec\b\.?/, 'Electrical').replace(/\bStor\b\.?/, 'Storage').replace(/\bJan\b\.?/, 'Janitor')
  .replace(/\bElev\b\.?/, 'Elevator').replace(/\bVest\b\.?/, 'Vestibule').replace(/\bRr\b/, 'Restroom').replace(/\bIdf\b/, 'IDF').replace(/\bMdf\b/, 'MDF');

/** Is this text a room name (alone, or with its number on the same line)? */
export function roomName(text: string): string | null {
  const t = text.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!t || t.length > 32 || NOT_A_ROOM.test(t)) return null;
  const words = t.split(' ');
  const last = words[words.length - 1];
  const body = ROOM_NO.test(last) && words.length > 1 ? words.slice(0, -1).join(' ') : t;
  // A room name is made of room words (and a few joining words), e.g. "OPEN OFFICE", "MEN'S TOILET", "CONF RM".
  const parts = body.split(/[ /]/).filter(Boolean);
  const isRoomish = parts.every((p) => WORD_SET.has(p) || /^(RM|ROOM|&|AND|AREA|SUITE|STE|NO\.?|#|SMALL|LARGE|STAFF)$/.test(p)) && parts.some((p) => WORD_SET.has(p)) || WORD_SET.has(body);
  if (!isRoomish) return null;
  return cap(body) + (body !== t ? ` ${last}` : '');
}

/**
 * Room labels on one sheet. A room word and a room number printed just above or below it ("OFFICE" over "302")
 * become one label. Text far bigger or smaller than the sheet's usual room text is left alone.
 */
export function findRoomLabels(words: SheetWord[]): RoomLabel[] {
  const out: RoomLabel[] = [];
  const used = new Set<number>();
  words.forEach((w, i) => {
    const name = roomName(w.str);
    if (!name) return;
    let label = name;
    let y = w.y;
    if (!/\d/.test(name)) {
      // The number is often its own text, right under or over the name.
      // Of several, the one closest to the name in letter height, then in place: light fixture tags ("A31") look like
      // room numbers but are lettered smaller and sit further off.
      const mid = (o: SheetWord) => o.x + (o.w ?? 0) / 2;
      let near = -1, best = Infinity;
      words.forEach((o, k) => {
        if (k === i || used.has(k) || !ROOM_NO.test(o.str.trim()) || Math.abs(o.y - w.y) > w.size * 2.6 || Math.abs(o.x - w.x) > Math.max(w.size * 6, 30)) return;
        const score = Math.hypot(mid(o) - mid(w), o.y - w.y) / w.size + 20 * Math.abs(o.size / w.size - 1);
        if (score < best) { best = score; near = k; }
      });
      if (near >= 0) { label = `${name} ${words[near].str.trim()}`; used.add(near); y = (y + words[near].y) / 2; }
    }
    out.push({ name: label, x: w.x, y, ...(w.w ? { cx: w.x + w.w / 2 } : {}) });
  });
  return out;
}

/** The room a device sits in: the nearest label within `maxDist` (same units as the points), or none. */
export function nearestRoom(labels: RoomLabel[], x: number, y: number, maxDist: number): string | undefined {
  let best: RoomLabel | undefined, bd = Infinity;
  for (const l of labels) {
    const d = Math.hypot(l.x - x, l.y - y);
    if (d < bd) { bd = d; best = l; }
  }
  return best && bd <= maxDist ? best.name : undefined;
}

/** "3rd floor", "1st floor", "Basement": the way people say where something is. */
export function floorWords(lvl: number): string {
  if (lvl <= 0) return lvl === 0 ? 'Basement' : `Basement ${1 - lvl}`;
  const s = lvl % 100 >= 11 && lvl % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][lvl % 10] ?? 'th';
  return `${lvl}${s} floor`;
}
