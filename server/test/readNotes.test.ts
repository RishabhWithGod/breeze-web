import { describe, expect, it } from 'vitest';
import { readNotes } from '../src/ai/jobs';

const VENDOR = /claude|anthropic/i;

describe('readNotes: hard-to-read drawing notes for the review screen', () => {
  it('says nothing for a clean read', () => {
    expect(readNotes({ warnings: [] })).toEqual([]);
    expect(readNotes({})).toEqual([]);
    expect(readNotes({ warnings: [{ code: 'SECOND_LOOK', message: 'checked 4 counts' }, { code: 'CLAUDE_COST_CAP', message: 'cap' }] })).toEqual([]);
  });

  it('names scanned sheets once each, and flags a missing legend', () => {
    const notes = readNotes({ warnings: [
      { code: 'SCANNED_SHEET_OCR', page: 3, message: 'x' }, { code: 'TEXT_READ_BY_OCR', page: 1, message: 'x' },
      { code: 'SCANNED_SHEET', page: 3, message: 'x' }, { code: 'NO_LEGEND', message: 'x' },
    ] });
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^Sheets 1, 3 looked scanned/);
    expect(notes[1]).toMatch(/No symbol legend/);
    for (const n of notes) expect(n).not.toMatch(VENDOR);
  });

  it('handles a single scanned sheet and a failed double-check', () => {
    const notes = readNotes({ warnings: [{ code: 'SCANNED_SHEET', page: 1, message: 'x' }, { code: 'SECOND_LOOK_FAILED', message: 'x' }] });
    expect(notes[0]).toMatch(/^Sheet 1 looked scanned, so the AI read it/);
    expect(notes[1]).toMatch(/could not be double-checked/);
  });
});
