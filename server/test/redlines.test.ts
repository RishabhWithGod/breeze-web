// Redlines: the shared check every save goes through (src/api/redlines.ts).
import { describe, expect, it } from 'vitest';
import { cleanRedlines, cloudPath, MAX_REDLINES } from '@shared/redlines';

describe('redlines', () => {
  it('keeps good markups, rounds points and stamps who drew them', () => {
    const out = cleanRedlines([{ id: 'r1', page: 2, kind: 'line', pts: [[1.234, 2], [3, 4], [5, 6]] }, { page: 1, kind: 'text', pts: [[9, 9]], text: '  Add GFCI  ' }], 'Pat', '2026-11-23T00:00:00Z');
    expect(out[0]).toMatchObject({ id: 'r1', page: 2, kind: 'line', pts: [[1.2, 2], [3, 4], [5, 6]], by: 'Pat' });
    expect(out[1]).toMatchObject({ kind: 'text', text: 'Add GFCI', by: 'Pat', at: '2026-11-23T00:00:00Z' });
  });
  it('refuses bad kinds, pages, point counts, points and empty text', () => {
    expect(() => cleanRedlines({}, 'Pat')).toThrow(/list/);
    expect(() => cleanRedlines([{ page: 1, kind: 'blob', pts: [[0, 0], [1, 1]] }], 'Pat')).toThrow(/kind/);
    expect(() => cleanRedlines([{ page: 0, kind: 'line', pts: [[0, 0], [1, 1]] }], 'Pat')).toThrow(/page/);
    expect(() => cleanRedlines([{ page: 1, kind: 'cloud', pts: [[0, 0]] }], 'Pat')).toThrow(/2 points/);
    expect(() => cleanRedlines([{ page: 1, kind: 'arrow', pts: [[0, 0], [NaN, 1]] }], 'Pat')).toThrow(/bad point/);
    expect(() => cleanRedlines([{ page: 1, kind: 'text', pts: [[0, 0]], text: ' ' }], 'Pat')).toThrow(/no text/);
    expect(() => cleanRedlines(Array(MAX_REDLINES + 1).fill({ page: 1, kind: 'text', pts: [[0, 0]], text: 'x' }), 'Pat')).toThrow(/under/);
  });
  it('draws a closed cloud around the box whichever corner is first', () => {
    const d = cloudPath([100, 50], [0, 0], 10);
    expect(d.startsWith('M 0 0')).toBe(true);
    expect(d.endsWith('Z')).toBe(true);
    expect((d.match(/ A /g) ?? []).length).toBe(5 + 3 + 5 + 3);
  });
});
