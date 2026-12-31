// Builds the Building view's scene for a takeoff: from the uploaded PDF (each plan sheet a floor, walls read from the
// sheet's linework), or the demo building, or the sample plan when no drawing is attached. Shared by the 3D view and the
// Circuits and wiring page, so both work from the same items and runs.
import { useEffect, useMemo, useState } from 'react';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { BuildingData, Detection, Takeoff } from '@/api/types';
import { pageMapper, type Drawing } from '../pdf/drawing';
import { findWalls, sheetLines, type SheetLines } from './walls';
import { demoScene } from './demo';
import { findCircuitTags, findPanelSpots, namedPanels, printedScale } from '@/api/circuitTags';
import { fromDrawing, fromPlan, layoutOf, plansOn, planPages, withHandSpots, type BScene, type PageInfo } from './scene';
import { roomShapes } from '@/api/roomShapes';
import { findRoomLabels, nearestRoom, type RoomLabel, type SheetWord } from '@/api/rooms';
import { buildModel } from '../plan/model';
import { isDemoTakeoff } from '@/api/demoTakeoff';

/** Sets bigger than this aren't lined up by their linework (it would hold every sheet's lines at once). */
const MAX_LINEUP = 24;

/** Every piece of text on a sheet, in the shown page's space, with its width where it reads level. */
async function sheetWords(pg: PDFPageProxy): Promise<SheetWord[]> {
  const vp = pg.getViewport({ scale: 1 });
  const tc = await pg.getTextContent();
  const words: SheetWord[] = [];
  for (const it of tc.items as { str?: string; transform?: number[]; width?: number }[]) {
    if (!it.str?.trim() || !it.transform) continue;
    const [a, b, c, d, e, f] = it.transform;
    const [x, y] = vp.convertToViewportPoint(e, f) as [number, number];
    // Only text that reads level on the shown page has its middle straight to the right of its start.
    const [x2, y2] = vp.convertToViewportPoint(e + a, f + b) as [number, number];
    const level = Math.abs(y2 - y) < 0.2 * Math.abs(x2 - x) && x2 > x;
    words.push({ str: it.str, x, y, size: Math.hypot(c, d) || 6, ...(level && it.width ? { w: it.width } : {}) });
  }
  return words;
}

/**
 * Builds the 3D scene from the PDF: the floors' sheets, mapped at their scale, with the busiest sheet on each slab.
 * The scene is handed out only once every piece it depends on has loaded (the AI's marks, each plan sheet's size, its
 * linework for walls and its room names). Handing out a part-built scene made the circuits, runs and checks worked out
 * from it change on their own a few seconds apart while the rest arrived; null until then shows "Building the model".
 */
export function usePdfScene(t: Takeoff, drawing: Drawing | null, dets: Record<string, Detection>, building: BuildingData) {
  const [loaded, setLoaded] = useState<{ key: string; pages: Map<number, PageInfo> } | null>(null);
  // Room and area names printed on each plan sheet, so hovering a device can say where it is ("Office 302").
  const [rooms, setRooms] = useState<Map<number, RoomLabel[]>>(new Map());
  const plan = useMemo(() => (drawing ? planPages(drawing, building) : []), [drawing, building]);
  const key = plan.join(',');
  // The sheet sizes for the current list of plan sheets only: a list read before the marks arrived doesn't count.
  const pages = loaded && loaded.key === key ? loaded.pages : null;
  useEffect(() => {
    if (!drawing?.doc) return;
    let off = false;
    const doc = drawing.doc;
    Promise.all(plan.map(async (p) => {
      const pg = await doc.getPage(p);
      const m = pageMapper(pg, drawing.sheets.get(p));
      return { p, w: m.w, h: m.h, pt: m.pt, words: await sheetWords(pg).catch(() => []) };
    })).then((list) => {
      if (off) return;
      // Panel names are gathered over all the plan sheets first: one sheet's note names the panel another sheet's tags use.
      const known = new Set(list.flatMap((s) => [...namedPanels(s.words)]));
      const tags = list.map((s) => findCircuitTags(s.words, known));
      tags.flat().forEach((x) => known.add(x.panel));
      setLoaded({ key, pages: new Map(list.map((s, i) => [s.p, { w: s.w, h: s.h, pt: s.pt, scale: printedScale(s.words, s), tags: tags[i], panels: findPanelSpots(s.words, known, tags[i]), ...plansOn(s.words, s) }])) });
      setRooms(new Map(list.map((s) => [s.p, findRoomLabels(s.words)])));
    }).catch(() => { if (!off) setLoaded({ key, pages: new Map() }); });
    return () => { off = true; };
  }, [drawing?.doc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  // Each sheet's linework, read once; the walls are picked from it when the scene is built.
  const [lines, setLines] = useState<Map<number, SheetLines>>(new Map());
  const shape = t.detections.map((d) => `${d.id}:${d.name}:${d.category}:${d.unit}`).join('|');
  const marksIn = !!drawing?.marksLoaded;
  const wantRooms = plan.filter((p) => !rooms.has(p));
  // Every plan sheet's linework is needed to lay the sheets on top of each other. A very big set keeps to its titles.
  const lineup = plan.length > 1 && plan.length <= MAX_LINEUP || plan.some((p) => pages?.get(p)?.plans?.length);
  const needLines = lineup ? plan.filter((p) => !lines.has(p)) : [];
  const layout = useMemo(() => (drawing && marksIn && pages && lineup && !needLines.length && !wantRooms.length ? layoutOf(plan, t, drawing, pages, rooms, lines, building) : null),
    [drawing?.marks, drawing?.sheets, marksIn, pages, lines, rooms, t.scales, building.floors, lineup, needLines.length, wantRooms.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const scene = useMemo(() => (drawing && marksIn && pages && (layout || !lineup) ? fromDrawing(t, drawing, pages, dets, building, layout) : null),
    [drawing?.marks, drawing?.runs, drawing?.sheets, marksIn, pages, t.measures, t.scales, building.floors, building.ceilings, building.takenOut, shape, layout, lineup]); // eslint-disable-line react-hooks/exhaustive-deps
  const want = [...new Set([...(marksIn && pages ? needLines : []), ...(scene ? scene.floors.map((f) => f.page).filter((p): p is number => p !== null && !lines.has(p)) : [])])];
  useEffect(() => {
    if (!drawing?.doc || !want.length) return;
    let off = false;
    const doc = drawing.doc;
    Promise.all(want.map(async (p) => [p, await sheetLines(await doc.getPage(p)).catch(() => ({ lines: [], fills: [] }))] as const))
      .then((got) => { if (!off) setLines((m) => new Map([...m, ...got])); });
    return () => { off = true; };
  }, [drawing?.doc, want.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const complete = !!scene && !want.length && !wantRooms.length;
  return useMemo(() => {
    if (!scene || !complete) return null;
    const items = !drawing || !rooms.size ? scene.items : scene.items.map((i) => {
      if (i.room || i.page === null) return i;
      const ppf = scene.floors.find((f) => f.lvl === i.floor)?.ppf ?? 9;
      const labels = layout?.floors.get(i.floor)?.rooms.map((r) => ({ ...r, x: (r.cx ?? r.x) * ppf, y: r.y * ppf })) ?? rooms.get(i.page);
      if (!labels?.length) return i;
      // Within about 30 ft of a room label: past that it's a guess, so the hover says nothing rather than something wrong.
      const room = nearestRoom(labels, i.x * ppf, i.y * ppf, 30 * ppf);
      return room ? { ...i, room } : i;
    });
    const floors = scene.floors.map((f) => {
      const src = f.page !== null ? lines.get(f.page) : undefined;
      const info = f.page !== null ? pages?.get(f.page) : undefined;
      // Look for walls around the floor's devices, so title blocks and details beside the plan stay out of it.
      const own = scene.items.filter((i) => i.floor === f.lvl);
      const pad = 15 * f.ppf;
      const c = f.clip;
      const box: [number, number, number, number] | undefined = own.length > 3
        ? [Math.min(...own.map((i) => i.x)) * f.ppf - pad, Math.min(...own.map((i) => i.y)) * f.ppf - pad, Math.max(...own.map((i) => i.x)) * f.ppf + pad, Math.max(...own.map((i) => i.y)) * f.ppf + pad]
        : undefined;
      // When the sheet prints more than one floor, only this floor's plan counts.
      const area: typeof box = box && c ? [Math.max(box[0], c.x0 * f.ppf), Math.max(box[1], c.y0 * f.ppf), Math.min(box[2], c.x1 * f.ppf), Math.min(box[3], c.y1 * f.ppf)] : box ?? (c && [c.x0 * f.ppf, c.y0 * f.ppf, c.x1 * f.ppf, c.y1 * f.ppf]);
      const inClip = (s: { a: [number, number]; b: [number, number] }) => { const x = (s.a[0] + s.b[0]) / 2, y = (s.a[1] + s.b[1]) / 2; return !c || (x >= c.x0 && x < c.x1 && y >= c.y0 && y < c.y1); };
      const found = src && info && !(f.scaleGuess && !src.lines.length) ? findWalls(src, f.ppf, { w: info.w, h: info.h }, area) : null;
      const walls = (found?.confident ? found.walls : []).filter(inClip);
      const base = layout?.floors.get(f.lvl)?.rooms.map((r) => ({ ...r, x: r.x * f.ppf, y: r.y * f.ppf, ...(r.cx !== undefined ? { cx: r.cx * f.ppf } : {}) }));
      const shapes = roomShapes(base ?? (f.page !== null && rooms.get(f.page) || []), walls, f.ppf, f, area && [area[0] / f.ppf, area[1] / f.ppf, area[2] / f.ppf, area[3] / f.ppf]);
      return { ...f, rooms: shapes, ...(found?.confident ? { walls, doors: found.doors.filter((q) => inClip({ a: [q.x, q.y], b: [q.x, q.y] })) } : {}) };
    });
    // A mark in the notes or the legend beside the plan isn't a device standing out in the yard. It is listed as still to
    // place instead. Hand marks stay wherever they were put.
    const offPlan = { ...(scene.offPlan ?? {}) };
    const kept = !layout ? items : items.filter((i) => {
      const f = floors.find((x) => x.lvl === i.floor);
      if (!f?.walls.length || i.page === null || i.label || !i.detId || i.x < f.w * 0.7) return true;
      const far = Math.min(...f.walls.map((w) => Math.hypot(Math.max(Math.min(w.a[0], w.b[0]) - i.x, 0, i.x - Math.max(w.a[0], w.b[0])), Math.max(Math.min(w.a[1], w.b[1]) - i.y, 0, i.y - Math.max(w.a[1], w.b[1])))));
      if (far < 45) return true;
      const l = [...(offPlan[i.detId] ?? [])], e = l.findIndex((x) => x.page === i.page);
      if (e >= 0) l[e] = { ...l[e], n: l[e].n + 1 }; else l.push({ page: i.page, n: 1 });
      offPlan[i.detId] = l;
      return false;
    });
    // The slab keeps to the building on it, so one floor's sheet doesn't hide the other's.
    const fitted = floors.map((f) => {
      if (!f.clip || !f.walls.length) return f;
      const own = kept.filter((i) => i.floor === f.lvl);
      const xs = [...f.walls.flatMap((w) => [w.a[0], w.b[0]]), ...own.map((i) => i.x)], ys = [...f.walls.flatMap((w) => [w.a[1], w.b[1]]), ...own.map((i) => i.y)];
      const m = 8, c = f.clip;
      return { ...f, clip: { x0: Math.max(c.x0, Math.min(...xs) - m), y0: Math.max(c.y0, Math.min(...ys) - m), x1: Math.min(c.x1, Math.max(...xs) + m), y1: Math.min(c.y1, Math.max(...ys) + m) } };
    });
    return { ...scene, floors: fitted, items: kept, offPlan };
  }, [scene, complete, lines, pages, rooms, layout]); // eslint-disable-line react-hooks/exhaustive-deps
}


/** The scene for any takeoff: PDF when its drawing is loaded, the demo building, or the sample plan. */
export function useTakeoffScene(t: Takeoff | undefined, drawing: Drawing | null): BScene | null {
  const dets = useMemo(() => Object.fromEntries((t?.detections ?? []).map((d) => [d.id, d])), [t?.detections]) as Record<string, Detection>;
  const building: BuildingData = useMemo(() => t?.building ?? {}, [t?.building]);
  const usePdf = !!t && !!drawing && drawing.state === 'ready';
  // While the drawing is still loading there is no scene yet. Showing the sample plan in the meantime put made-up
  // circuits on the page for a few seconds, then swapped them for the drawing's own.
  const waiting = !!t && !!drawing && drawing.state === 'loading';
  const pdf = usePdfScene(t ?? ({ detections: [] } as unknown as Takeoff), usePdf ? drawing : null, dets, building);
  const shape = t?.detections.map((d) => `${d.id}:${d.qty}:${d.status === 'rejected'}`).join('|');
  const sample = useMemo(() => {
    if (!t || usePdf) return null;
    return withHandSpots(isDemoTakeoff(t.id) ? demoScene(building.ceilings) : fromPlan(buildModel(t), building), t, building);
  }, [t?.id, usePdf, shape, building, t?.measures]); // eslint-disable-line react-hooks/exhaustive-deps
  return usePdf ? pdf : waiting ? null : sample;
}
