// The uploaded drawing and what the AI found on it: loads the PDF (MinIO through the API, or this device) and the marks,
// and adds the takeoff's manual measurements so hand counts show on the same sheets.
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';
import api from '@/api';
import type { DrawingMark, DrawingRun, DrawingSheet, Takeoff } from '@/api/types';
import { loadFile } from '@/lib/files';

let worker: Worker | null = null;
export function ensurePdfWorker() {
  if (!worker) { worker = new PdfWorker(); pdfjs.GlobalWorkerOptions.workerPort = worker; }
}

export type Box = [number, number, number, number];
export type FileState = 'loading' | 'missing' | 'ready' | 'error';

export interface Drawing {
  state: FileState;
  doc: PDFDocumentProxy | null;
  pages: number;
  sheets: Map<number, DrawingSheet>;
  marks: DrawingMark[];
  runs: DrawingRun[];
  /** True once the AI result has been asked for (the screen can tell "no marks" from "not loaded yet"). */
  marksLoaded: boolean;
  modelVersion: string | null;
}

export const METHOD_LABEL: Record<string, string> = {
  legend_match: 'Legend symbol match', text_match: 'Text on the sheet', tag_count: 'Fixture tag', example_match: 'Matched your example',
  plan_look: 'Spotted on the AI plan check', manual: 'Measured by hand',
};
export const EXCLUDED_LABEL: Record<string, string> = {
  demo_plan: 'On a demolition plan', enlarged_plan: 'On an enlarged plan', counted_by_tag: 'Counted by fixture tag instead',
  too_many_matches: 'Too many look-alikes on the sheet', outside_plan: 'Outside the plan area',
};

export function useDrawing(t: Takeoff | undefined): Drawing {
  const [state, setState] = useState<FileState>('loading');
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const id = t?.id;
  const ready = !!t && t.status !== 'Uploaded';

  useEffect(() => {
    if (!id) return;
    let off = false;
    setState('loading');
    loadFile(id, { remote: t?.hasFile !== false }).then(async (blob) => {
      if (off) return;
      if (!blob) { setState('missing'); return; }
      ensurePdfWorker();
      try {
        const d = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
        if (!off) { setDoc(d); setState('ready'); }
      } catch { if (!off) setState('error'); }
    });
    return () => { off = true; };
  }, [id, t?.hasFile]);

  const q = useQuery({ queryKey: ['takeoffMarks', id, t?.status], queryFn: () => api.takeoffs.marks(id!), enabled: !!id && ready && state === 'ready', staleTime: 30_000 });

  // The Custom AI reports positions as fractions of the page. The browser knows the page size, so it scales them here.
  const normPages = useMemo(() => (q.data?.sheets ?? []).filter((s) => s.normalized).map((s) => s.page), [q.data]);
  const [sizes, setSizes] = useState<Map<number, [number, number]>>(new Map());
  useEffect(() => {
    if (!doc || !normPages.length) return;
    let off = false;
    Promise.all(normPages.map(async (n) => {
      const v = (await doc.getPage(n)).getViewport({ scale: 1 });
      return [n, [v.width, v.height]] as [number, [number, number]];
    })).then((e) => { if (!off) setSizes(new Map(e)); }).catch(() => {});
    return () => { off = true; };
  }, [doc, normPages]);

  const measures = t?.measures;
  // `t` is refetched every 700ms while the takeoff is in progress, so `t.measures` is a new array reference on every poll
  // even when nothing in it changed. Keying off its JSON instead of the reference keeps the sheet below from rebuilding
  // (and the PDF view from flashing back to "Loading sheet") every tick.
  const measuresKey = useMemo(() => JSON.stringify(measures ?? []), [measures]);
  return useMemo(() => {
    const sheets = new Map((q.data?.sheets ?? []).map((s) => [s.page, s.normalized && sizes.has(s.page) ? { ...s, sizePt: sizes.get(s.page)! } : s]));
    // Fractions of a page become points once its size is known; until then those marks are held back rather than drawn wrong.
    const sz = (page: number) => (sheets.get(page)?.normalized ? sizes.get(page) ?? null : undefined);
    const marks: DrawingMark[] = [];
    for (const m of q.data?.marks ?? []) {
      const d = sz(m.page);
      if (d === undefined) marks.push(m);
      else if (d) marks.push({ ...m, box: [m.box[0] * d[0], m.box[1] * d[1], m.box[2] * d[0], m.box[3] * d[1]] });
    }
    const runs: DrawingRun[] = [];
    for (const r of q.data?.runs ?? []) {
      const d = sz(r.page);
      if (d === undefined) runs.push(r);
      else if (d) runs.push({ ...r, path: r.path.map(([x, y]) => [x * d[0], y * d[1]] as [number, number]) });
    }
    // Hand measurements belong to the review line they were sent to (or float free until then).
    for (const m of measures ?? []) for (const k of m.marks) {
      if (m.kind === 'count') k.points.forEach(([x, y], i) => marks.push({ id: `${k.id}-${i}`, detId: m.detectionId ?? null, page: k.page, box: [x - 7, y - 7, x + 7, y + 7], confidence: 1, method: 'manual' }));
      else if (k.points.length > 1) runs.push({ id: k.id, detId: m.detectionId ?? null, page: k.page, path: k.points, confidence: 1 });
    }
    return { state, doc, pages: doc?.numPages ?? t?.pages ?? 0, sheets, marks, runs, marksLoaded: q.isFetched, modelVersion: q.data?.modelVersion ?? null };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measuresKey stands in for `measures` (see above)
  }, [state, doc, q.data, q.isFetched, measuresKey, t?.pages, sizes]);
}

/**
 * The AI works in the page's own top-left coordinates. pdf.js shows a rotated page turned, so when the sheet size the AI
 * reported doesn't match the page as shown, map through the page's unrotated space.
 */
export function pageMapper(p: PDFPageProxy, sheet?: DrawingSheet) {
  const vp = p.getViewport({ scale: 1 });
  const [vx0, , , vy1] = p.view;
  const asShown = !p.rotate || (sheet?.sizePt && Math.abs(sheet.sizePt[0] - vp.width) < 2 && Math.abs(sheet.sizePt[1] - vp.height) < 2);
  if (asShown) return { w: vp.width, h: vp.height, pt: (x: number, y: number): [number, number] => [x, y] };
  return { w: vp.width, h: vp.height, pt: (x: number, y: number) => vp.convertToViewportPoint(x + vx0, vy1 - y) as [number, number] };
}

export const boxOf = (pts: [number, number][]): Box => {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
export const unionBox = (bs: Box[]): Box | null => (bs.length ? [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))] : null);

export function sheetLabel(page: number, s?: DrawingSheet) {
  if (s?.sheetNumber && s.title) return `${s.sheetNumber} · ${s.title}`;
  if (s?.sheetNumber) return s.sheetNumber;
  if (s?.title) return `Page ${page} · ${s.title}`;
  return `Page ${page}`;
}
