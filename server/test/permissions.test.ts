// The shared permission table: role defaults, company overrides, and what gets stored.
import { describe, expect, it } from 'vitest';
import { can, cleanOverrides, overrideCount, roleDefault } from '@shared/calc';

describe('field permissions', () => {
  it('keeps the standard roles when nothing is changed', () => {
    expect(can('Foreman', 'signTM')).toBe(true);
    expect(can('Journeyman', 'signTM')).toBe(false);
    expect(can('Apprentice', 'completeTask')).toBe(false);
    expect(can('Journeyman', 'approveTime')).toBe(false);
    expect(can('Project Manager', 'signTM')).toBe(true);
  });
  it('applies overrides to field roles only', () => {
    const o = { Journeyman: { signTM: true }, Foreman: { approveTime: false } };
    expect(can('Journeyman', 'signTM', o)).toBe(true);
    expect(can('Foreman', 'approveTime', o)).toBe(false);
    expect(can('Apprentice', 'signTM', o)).toBe(false);
    // Office roles can't be narrowed through the field table.
    expect(can('Estimator', 'approveTime', { ...o, Estimator: { approveTime: false } } as never)).toBe(true);
  });
  it('stores only real cells that differ from the defaults', () => {
    const clean = cleanOverrides({
      Journeyman: { signTM: true, writeTM: true, nope: true, completeTask: 'yes' },
      Admin: { signTM: false }, Apprentice: null, Foreman: [true],
    });
    expect(clean).toEqual({ Journeyman: { signTM: true } });
    expect(overrideCount(clean)).toBe(1);
    expect(cleanOverrides('junk')).toEqual({});
    expect(cleanOverrides([{ Journeyman: { signTM: true } }])).toEqual({});
    expect(roleDefault('Journeyman', 'writeTM')).toBe(true);
  });
});
