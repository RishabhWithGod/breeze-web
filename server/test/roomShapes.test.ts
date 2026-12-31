// Rooms on the 3D floor, from the names and walls read off a plan sheet.
import { describe, expect, it } from 'vitest';
import { roomShapes } from '@shared/roomShapes';
import { findRoomLabels } from '@shared/rooms';

const wall = (x0: number, y0: number, x1: number, y1: number) => ({ a: [x0, y0] as [number, number], b: [x1, y1] as [number, number] });
// Two 20 x 15 rooms side by side with a doorway in the wall between them and the corridor below.
const walls = [wall(0, 0, 40, 0), wall(0, 15, 8, 15), wall(11, 15, 40, 15), wall(0, 25, 40, 25), wall(0, 0, 0, 25), wall(40, 0, 40, 25), wall(20, 0, 20, 15)];
const floor = { w: 100, h: 80 };
const at = (name: string, x: number, y: number) => ({ name, x: x * 9, y: y * 9 });

describe('roomShapes', () => {
  it('sizes rooms from the walls around their names', () => {
    const r = roomShapes([at('Classroom 173', 9, 7), at('Classroom 174', 30, 7), at('Corridor 170', 18, 20)], walls, 9, floor);
    expect(r.map((x) => [x.label, x.x, x.y, x.w, x.h, x.walkway, x.approx])).toEqual([
      ['Classroom 173', 0, 0, 20, 15, false, false], ['Classroom 174', 20, 0, 20, 15, false, false], ['Corridor 170', 0, 15, 40, 10, true, false],
    ]);
    expect(r[0]).toMatchObject({ name: 'Classroom', no: '173' });
  });
  it('stops at the wall before another room that sits in its corner', () => {
    const wall2 = (x0: number, y0: number, x1: number, y1: number) => ({ a: [x0, y0] as [number, number], b: [x1, y1] as [number, number] });
    const w = [wall2(0, 0, 30, 0), wall2(0, 30, 30, 30), wall2(0, 0, 0, 30), wall2(30, 0, 30, 30), wall2(0, 10, 8, 10), wall2(8, 0, 8, 10)];
    const r = roomShapes([at('Classroom 174', 18, 18), at('Small Group 172', 4, 5)], w, 9, floor);
    expect(r.map((x) => [x.label, x.w, x.h, x.approx])).toEqual([['Classroom 174', 22, 30, false], ['Small Group 172', 8, 10, false]]);
  });
  it('reads the room number, not a light fixture tag beside it', () => {
    const words = [{ str: 'CORRIDOR', x: 728, y: 549, size: 8, w: 40 }, { str: 'A31', x: 702, y: 555, size: 6.6, w: 12 }, { str: '170', x: 744, y: 539, size: 8, w: 12 }, { str: 'SMALL GROUP', x: 458, y: 587, size: 8, w: 60 }, { str: '171', x: 481, y: 577, size: 8, w: 12 }];
    expect(findRoomLabels(words).map((r) => r.name)).toEqual(['Corridor 170', 'Small Group 171']);
  });
  it('keeps the place but not the size when walls are missing or two names share a space', () => {
    expect(roomShapes([at('Office 1 101', 10, 10)], [], 9, floor)[0]).toMatchObject({ approx: true, x: 4, y: 4 });
    const open = walls.slice(0, 6);
    expect(roomShapes([at('Office 101', 9, 7), at('Office 102', 30, 7)], open, 9, floor).every((r) => r.approx)).toBe(true);
  });
  it('leaves out title blocks and repeats of the same name', () => {
    const r = roomShapes([at('Office 101', 9, 7), at('Office 101', 12, 9), at('Electrical', 95, 70)], walls, 9, floor, [0, 0, 45, 30]);
    expect(r.map((x) => x.label)).toEqual(['Office 101']);
  });
});
