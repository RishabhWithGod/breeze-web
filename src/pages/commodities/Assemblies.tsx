import { useState } from 'react';
import { Boxes, Pencil, Plus, Trash2 } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { assemblyCost } from '@/api/calc';
import type { Assembly } from '@/api/types';
import { Card, Empty, Field, ItemPicker, Menu, Modal, useConfirm } from '@/components/ui';
import { money, num } from '@/lib/format';

const SECTIONS = ['Conduit & Fittings', 'Wire', 'Devices', 'Lighting', 'Equipment', 'Grounding', 'Other'];

/** Price list > Assemblies: estimate a receptacle, fixture or run as one line, and order its parts. */
export default function Assemblies() {
  const assemblies = useList('assemblies').data;
  const commodities = useList('commodities').data;
  const confirm = useConfirm();
  const remove = useAction(api.assemblies.remove, { success: 'Assembly removed' });
  const [edit, setEdit] = useState<Assembly | 'new' | null>(null);
  return (
    <>
      <Card pad={false} title="Assemblies" sub="A bundle of price-list items estimated as one unit. Material and labor roll up from the parts, and purchasing orders the parts."
        actions={<button className="btn btn-primary btn-sm" onClick={() => setEdit('new')}><Plus size={15} />New assembly</button>}>
        {assemblies.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>Assembly</th><th>Section</th><th>Parts</th><th className="num">Material</th><th className="num">Labor hrs</th><th /></tr></thead>
          <tbody>{assemblies.map((a) => { const c = assemblyCost(a, commodities); return (
            <tr key={a.id}>
              <td><b>{a.name}</b>{a.notes && <div className="muted small">{a.notes}</div>}</td><td className="muted">{a.section}</td>
              <td className="small">{a.parts.map((p) => `${num(p.qty)} × ${commodities.find((x) => x.id === p.commodityId)?.name ?? 'missing item'}`).join(', ')}</td>
              <td className="num">{money(c.material)}/{a.unit}</td><td className="num">{num(c.laborHours, 2)}</td>
              <td className="right"><Menu>
                <button onClick={() => setEdit(a)}><Pencil size={15} />Edit</button>
                <button className="danger" onClick={async () => { if (await confirm({ title: `Remove ${a.name}?`, body: 'Estimates already using it keep their prices.', confirmLabel: 'Remove', danger: true })) remove.run(a.id); }}><Trash2 size={15} />Remove</button>
              </Menu></td>
            </tr>
          ); })}</tbody>
        </table></div> : <Empty icon={<Boxes />} title="No assemblies yet" action={<button className="btn btn-primary" onClick={() => setEdit('new')}>New assembly</button>}>Build a complete receptacle, switch or fixture once and estimate it in one line.</Empty>}
      </Card>
      {edit && <AssemblyForm item={edit} onClose={() => setEdit(null)} />}
    </>
  );
}

function AssemblyForm({ item, onClose }: { item: Assembly | 'new'; onClose: () => void }) {
  const commodities = useList('commodities').data;
  const create = useAction(api.assemblies.create, { success: 'Assembly added' });
  const update = useAction(api.assemblies.update, { success: 'Assembly updated' });
  const [f, setF] = useState<Omit<Assembly, 'id'>>(item === 'new' ? { name: '', section: 'Devices', unit: 'EA', parts: [], notes: '' } : { ...item, parts: item.parts.map((p) => ({ ...p })) });
  const [err, setErr] = useState('');
  const c = assemblyCost({ ...f, id: '' }, commodities);
  const save = async () => {
    if (f.name.trim().length < 3) return setErr('Name the assembly');
    if (!f.parts.length) return setErr('Add at least one part');
    const r = item === 'new' ? await create.run(f) : await update.run(item.id, f);
    if (r) onClose();
  };
  return (
    <Modal open onClose={onClose} title={item === 'new' ? 'New assembly' : 'Edit assembly'} size="wide" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save</button></>}>
      <div className="stack">
        <div className="grid g3">
          <Field label="Name" className="span2"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="20A duplex receptacle, complete" /></Field>
          <Field label="Section"><select className="select" value={f.section} onChange={(e) => setF({ ...f, section: e.target.value })}>{SECTIONS.map((s) => <option key={s}>{s}</option>)}</select></Field>
        </div>
        <Field label="Parts per assembly">
          <div className="card">
            {f.parts.map((p, i) => { const it = commodities.find((x) => x.id === p.commodityId); return (
              <div className="list-row" key={p.commodityId} style={{ padding: '6px 12px' }}>
                <span style={{ flex: 1 }} className="small">{it?.name ?? 'Missing item'}</span>
                <input className="input input-sm mono" style={{ width: 80, textAlign: 'right' }} value={p.qty} onChange={(e) => setF({ ...f, parts: f.parts.map((x, j) => (j === i ? { ...x, qty: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 } : x)) })} aria-label={`Quantity of ${it?.name}`} />
                <span className="muted small" style={{ width: 28 }}>{it?.unit}</span>
                <span className="mono small" style={{ width: 80, textAlign: 'right' }}>{money((it?.unitCost ?? 0) * p.qty)}</span>
                <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setF({ ...f, parts: f.parts.filter((_, j) => j !== i) })} aria-label="Remove part"><Trash2 size={14} /></button>
              </div>
            ); })}
            <div className="row" style={{ padding: 10 }}>
              <div style={{ flex: 1 }}><ItemPicker items={commodities.filter((x) => !f.parts.some((p) => p.commodityId === x.id))} value={null} placeholder="Type to add a part from the price list…" ariaLabel="Add a part"
                onChange={(id) => { if (id) setF({ ...f, parts: [...f.parts, { commodityId: id, qty: 1 }] }); }} /></div>
            </div>
          </div>
        </Field>
        <div className="row wrap"><span className="muted">Per {f.unit}:</span><b className="mono">{money(c.material)}</b><span className="muted">material ·</span><b className="mono">{num(c.laborHours, 2)} h</b><span className="muted">labor</span></div>
        <Field label="Notes" optional><input className="input" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}
