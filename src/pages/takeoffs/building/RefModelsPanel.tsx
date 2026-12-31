// Building view panel: models from other trades (IFC, glTF/GLB, OBJ), their placement, and a layer per trade.
import { useRef, useState } from 'react';
import { Trash2, Upload, X } from 'lucide-react';
import type { RefModel, RefTrade } from '@/api/types';
import { TRADES, TRADE_COLOR, TRADE_LABEL } from './refModels';
import type { RefState } from './useRefModels';

const UNITS: [RefModel['units'], string][] = [['ft', 'Feet'], ['in', 'Inches'], ['m', 'Metres'], ['mm', 'Millimetres']];

export function RefModelsPanel({ models, state, locked, busy, shown, counts, clashes, onAdd, onChange, onRemove, onShow, onClose }: {
  models: RefModel[]; state: Record<string, RefState>; locked: boolean; busy: boolean;
  shown: Record<RefTrade, boolean>; counts: Record<RefTrade, number>; clashes: number;
  onAdd: (file: File, trade: RefTrade, units: RefModel['units']) => void; onChange: (id: string, patch: Partial<RefModel>) => void;
  onRemove: (id: string) => void; onShow: (t: RefTrade, on: boolean) => void; onClose: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [trade, setTrade] = useState<RefTrade>('architectural');
  const [units, setUnits] = useState<RefModel['units']>('ft');
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="bv-panel wide">
      <div className="bv-panel-h">Other trades<button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      <div className="muted small">Bring in the architect's or engineers' models to see them with the electrical and find runs that hit beams, ducts or pipes. IFC objects are sorted into trades by their type; a glTF or OBJ file is shown as the trade you pick.</div>
      {TRADES.map((tr) => <label key={tr} className="bv-chk"><input type="checkbox" checked={shown[tr]} onChange={(e) => onShow(tr, e.target.checked)} />
        <span style={{ width: 10, height: 10, borderRadius: 2, background: TRADE_COLOR[tr], display: 'inline-block' }} /><span className="grow">{TRADE_LABEL[tr]}</span><small>{counts[tr]}</small></label>)}
      {models.length > 0 && <div className="small mt">{clashes ? <b>{clashes} run{clashes === 1 ? '' : 's'} hit a beam, duct or pipe. They're in the model check.</b> : 'No runs hit a beam, duct or pipe in the models shown.'}</div>}

      <div className="bv-panel-h mt">Models</div>
      {!models.length && <div className="muted small">None yet.</div>}
      {models.map((m) => {
        const st = state[m.id];
        return <div key={m.id} style={{ borderTop: '1px solid rgba(255,255,255,.08)', paddingTop: 6, marginTop: 6 }}>
          <div className="bv-row between">
            <label className="bv-chk" style={{ flex: 1, margin: 0 }}><input type="checkbox" checked={m.visible} disabled={locked} onChange={(e) => onChange(m.id, { visible: e.target.checked })} />
              <span className="grow"><b className="small">{m.name}</b><small className="block">{m.format.toUpperCase()} · {st?.status === 'loading' ? 'reading…' : st?.status === 'error' ? `couldn't read: ${st.error}` : `${st?.objects ?? m.objects ?? 0} objects`}</small></span></label>
            <button className="bv-btn ghost" onClick={() => setOpen(open === m.id ? null : m.id)}>{open === m.id ? 'Done' : 'Place'}</button>
            {!locked && <button className="bv-x" onClick={() => onRemove(m.id)} aria-label={`Remove ${m.name}`}><Trash2 size={13} /></button>}
          </div>
          {open === m.id && <div className="small" style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 8px', alignItems: 'center', marginTop: 4 }}>
            {m.format !== 'ifc' && <><span>Shown as</span><select className="bv-btn ghost" value={m.trade} disabled={locked} onChange={(e) => onChange(m.id, { trade: e.target.value as RefTrade })}>{TRADES.map((tr) => <option key={tr} value={tr}>{TRADE_LABEL[tr]}</option>)}</select></>}
            {m.format !== 'ifc' && <><span>File units</span><select className="bv-btn ghost" value={m.units} disabled={locked} onChange={(e) => onChange(m.id, { units: e.target.value as RefModel['units'] })}>{UNITS.map(([u, l]) => <option key={u} value={u}>{l}</option>)}</select></>}
            {(['Across (x)', 'Down the sheet (y)', 'Up (z)'] as const).map((label, k) => <Num key={label} label={`${label}, ft`} value={m.offset[k]} disabled={locked} onChange={(v) => { const o = [...m.offset] as [number, number, number]; o[k] = v; onChange(m.id, { offset: o }); }} />)}
            <Num label="Turn, degrees" value={m.rotateDeg} disabled={locked} onChange={(v) => onChange(m.id, { rotateDeg: v })} />
            <span className="muted" style={{ gridColumn: '1 / -1' }}>Move the model's origin to where it sits in this building. Most models line up with the offsets at 0 when both start from the same grid corner.</span>
          </div>}
        </div>;
      })}
      {!locked && <>
        <div className="bv-panel-h mt">Add a model</div>
        <div className="small" style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 8px', alignItems: 'center' }}>
          <span>Shown as</span><select className="bv-btn ghost" value={trade} onChange={(e) => setTrade(e.target.value as RefTrade)}>{TRADES.map((tr) => <option key={tr} value={tr}>{TRADE_LABEL[tr]}</option>)}</select>
          <span>File units</span><select className="bv-btn ghost" value={units} onChange={(e) => setUnits(e.target.value as RefModel['units'])}>{UNITS.map(([u, l]) => <option key={u} value={u}>{l}</option>)}</select>
        </div>
        <input ref={file} type="file" accept=".ifc,.glb,.gltf,.obj" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onAdd(f, trade, units); e.target.value = ''; }} />
        <button className="bv-btn mt" disabled={busy} onClick={() => file.current?.click()}><Upload size={14} />{busy ? 'Reading the model…' : 'Choose IFC, GLB, glTF or OBJ'}</button>
        <div className="muted small mt">IFC is read in metres whatever the file says, and needs no units. A .gltf must have its data inside the file (or use .glb). The file is kept in the project's documents.</div>
      </>}
    </div>
  );
}

function Num({ label, value, disabled, onChange }: { label: string; value: number; disabled: boolean; onChange: (v: number) => void }) {
  return <><span>{label}</span><input className="bv-btn ghost" type="number" step={0.5} value={value} disabled={disabled} onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) onChange(v); }} style={{ width: 110 }} /></>;
}
