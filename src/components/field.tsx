// Field capture widgets: photo picker (downscaled so a report fits in storage) and a finger/mouse signature pad.
import { useEffect, useRef, useState } from 'react';
import { Camera, X, Eraser } from 'lucide-react';
import type { Photo } from '@/api/types';
import { uid } from '@/lib/format';

const MAX_SIDE = 1024;

async function shrink(file: File): Promise<Photo> {
  const src = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.onerror = rej; r.readAsDataURL(file); });
  const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const k = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return { id: uid('ph-'), name: file.name, dataUrl: c.toDataURL('image/jpeg', 0.72) };
}

export function PhotoInput({ value, onChange, max = 6 }: { value: Photo[]; onChange: (p: Photo[]) => void; max?: number }) {
  const [busy, setBusy] = useState(false);
  const add = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      const out = await Promise.all([...files].filter((f) => f.type.startsWith('image/')).slice(0, max - value.length).map(shrink));
      onChange([...value, ...out]);
    } finally { setBusy(false); }
  };
  return (
    <div className="photos">
      {value.map((p) => (
        <figure key={p.id} className="photo">
          <img src={p.dataUrl} alt={p.name} />
          <button type="button" className="photo-x" aria-label={`Remove ${p.name}`} onClick={() => onChange(value.filter((x) => x.id !== p.id))}><X size={12} /></button>
        </figure>
      ))}
      {value.length < max && (
        <label className="photo add">
          <input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
          <Camera size={18} /><span>{busy ? 'Adding…' : 'Add photo'}</span>
        </label>
      )}
    </div>
  );
}

export function PhotoStrip({ photos }: { photos: Photo[] }) {
  const [open, setOpen] = useState<Photo | null>(null);
  if (!photos.length) return null;
  return (
    <>
      <div className="photos">{photos.map((p) => <button type="button" key={p.id} className="photo" onClick={() => setOpen(p)} aria-label={`Open ${p.name}`}><img src={p.dataUrl} alt={p.name} /></button>)}</div>
      {open && <div className="lightbox" role="dialog" aria-label={open.name} onClick={() => setOpen(null)}><img src={open.dataUrl} alt={open.name} /><span>{open.name}</span></div>}
    </>
  );
}

/** Draw with a finger, pen or mouse. Reports a PNG data URL, or '' when cleared. */
export function SignaturePad({ onChange }: { onChange: (dataUrl: string) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const inked = useRef(false);
  const [empty, setEmpty] = useState(true);
  useEffect(() => {
    const c = ref.current!;
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = r.width * dpr; c.height = r.height * dpr;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#1d3a8a';
  }, []);
  const pos = (e: React.PointerEvent) => { const r = ref.current!.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] as const; };
  const down = (e: React.PointerEvent) => {
    ref.current!.setPointerCapture(e.pointerId);
    drawing.current = true;
    const ctx = ref.current!.getContext('2d')!;
    const [x, y] = pos(e);
    ctx.beginPath(); ctx.moveTo(x, y);
  };
  const move = (e: React.PointerEvent) => {
    if (!drawing.current) return;
    const ctx = ref.current!.getContext('2d')!;
    const [x, y] = pos(e);
    ctx.lineTo(x, y); ctx.stroke();
    if (!inked.current) { inked.current = true; setEmpty(false); }
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false;
    if (inked.current) onChange(ref.current!.toDataURL('image/png'));
  };
  const clear = () => {
    const c = ref.current!;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    inked.current = false;
    setEmpty(true);
    onChange('');
  };
  return (
    <div className="sigpad">
      <canvas ref={ref} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} aria-label="Signature area" />
      {empty ? <span className="sig-hint">Sign here</span> : <button type="button" className="btn btn-ghost btn-sm sig-clear" onClick={clear}><Eraser size={14} />Clear</button>}
      <div className="sig-line" />
    </div>
  );
}
