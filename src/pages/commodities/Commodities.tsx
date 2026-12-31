import { useEffect, useRef, useState } from 'react';
import { Download, Package, Pencil, Plus, Trash2, Upload, FileSpreadsheet } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { Commodity } from '@/api/types';
import { Card, Empty, Field, matchItems, Menu, Modal, PageHeader, SearchInput, Tabs, useConfirm, useSort } from '@/components/ui';
import { missingFromCatalog } from '@/api/catalog';
import { useSearchParams } from 'react-router-dom';
import Assemblies from './Assemblies';
import { money } from '@/lib/format';

const HEADERS = ['category', 'name', 'unit', 'unit_cost', 'labor_hours'];
const TEMPLATE = `${HEADERS.join(',')}
Breakers,20A/1P Circuit Breaker,EA,11.90,0.3
Conductors,#12 THHN Solid,FT,0.18,0.005
Conductors,#12 THHN Stranded,FT,0.18,0.005
Conduit,"3/4"" EMT Conduit",FT,0.98,0.04
Devices,20A Duplex Receptacle,EA,4.85,0.4
`;

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const csvCell = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const download = (name: string, text: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export default function Commodities() {
  const items = useList('commodities').data;
  const assemblyCount = useList('assemblies').data.length;
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'assemblies' ? 'assemblies' : 'items';
  const confirm = useConfirm();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [edit, setEdit] = useState<Commodity | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const remove = useAction(api.commodities.remove, { success: 'Item removed' });
  const cats = [...new Set(items.map((i) => i.category))].sort();
  const rows = matchItems(items.filter((i) => !cat || i.category === cat), q);
  const missing = missingFromCatalog(items);
  const addStd = useAction(api.commodities.importRows, { success: (r) => `Added ${r.added} standard items to your price list` });
  const { sorted, th } = useSort(rows, { name: (i) => i.name.toLowerCase(), category: (i) => i.category, cost: (i) => i.unitCost, labor: (i) => i.laborHours }, { key: 'category', dir: 1 });
  const exportCsv = () => download('breeze-price-list.csv', [HEADERS.join(','), ...items.map((i) => [i.category, i.name, i.unit, i.unitCost, i.laborHours].map(csvCell).join(','))].join('\n'));

  return (
    <div className="page">
      <PageHeader title="Price list" sub="Your materials, unit costs and install labor. Takeoffs and estimates are priced from this list."
        actions={<>
          {missing.length > 0 && <button className="btn btn-secondary" disabled={addStd.pending} title="Wire in every size, solid and stranded; EMT, rigid and PVC conduit with fittings; breakers; devices; lighting and more"
            onClick={async () => { if (await confirm({ title: `Add ${missing.length} standard items?`, body: 'Adds common electrical items you don\'t have yet, like every wire size (solid and stranded), EMT, rigid and PVC conduit and fittings, and breakers. Your current items and prices stay as they are. The new prices are starting points, so check them with your supplier.', confirmLabel: 'Add items' })) addStd.run(missing, 'merge'); }}><Package size={15} />Add standard items</button>}
          <button className="btn btn-secondary" onClick={() => download('breeze-price-list-template.csv', TEMPLATE)} title="A sample CSV with the columns Breeze reads"><FileSpreadsheet size={15} />CSV template</button>
          <button className="btn btn-secondary" onClick={() => setImporting(true)}><Upload size={15} />Import CSV</button>
          <button className="btn btn-secondary" onClick={exportCsv}><Download size={15} />Export</button>
          <button className="btn btn-primary" onClick={() => setEdit('new')}><Plus size={16} />Add item</button>
        </>} />
      <Tabs value={tab} onChange={(k) => setParams(k === 'items' ? {} : { tab: k })} tabs={[{ key: 'items', label: 'Items', count: items.length }, { key: 'assemblies', label: 'Assemblies', count: assemblyCount }]} />
      {tab === 'assemblies' ? <Assemblies /> : <Card pad={false}>
        <div className="toolbar">
          <SearchInput value={q} onChange={setQ} placeholder="Search items" />
          <select className="select" style={{ width: 200 }} value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category"><option value="">All categories</option>{cats.map((c) => <option key={c}>{c}</option>)}</select>
          <span className="muted small ml-auto">{sorted.length} of {items.length} items</span>
        </div>
        {sorted.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>{th('category', 'Category')}{th('name', 'Item')}<th>Unit</th>{th('cost', 'Unit cost', 'num')}{th('labor', 'Labor hrs/unit', 'num')}<th /></tr></thead>
            <tbody>{sorted.map((i) => (
              <tr key={i.id}>
                <td className="muted">{i.category}</td><td className="strong">{i.name}</td><td>{i.unit}</td><td className="num">{money(i.unitCost)}</td><td className="num">{i.laborHours}</td>
                <td className="right"><Menu>
                  <button onClick={() => setEdit(i)}><Pencil size={15} />Edit</button>
                  <button className="danger" onClick={async () => { if (await confirm({ title: `Remove ${i.name}?`, body: 'Existing estimates keep their prices.', confirmLabel: 'Remove', danger: true })) remove.run(i.id); }}><Trash2 size={15} />Remove</button>
                </Menu></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon={<Package />} title={items.length ? 'No matches' : 'Your price list is empty'} action={!items.length && <button className="btn btn-primary" onClick={() => setImporting(true)}>Import a CSV</button>}>Upload the price list you already have. Items, units, prices and hours are read in automatically.</Empty>}
      </Card>}
      <ItemForm item={edit} onClose={() => setEdit(null)} categories={cats} />
      <ImportCsv open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}

function ItemForm({ item, onClose, categories }: { item: Commodity | 'new' | null; onClose: () => void; categories: string[] }) {
  const [f, setF] = useState({ category: '', name: '', unit: 'EA', unitCost: '', laborHours: '' });
  const [err, setErr] = useState<Record<string, string>>({});
  useEffect(() => {
    if (item === 'new') setF({ category: '', name: '', unit: 'EA', unitCost: '', laborHours: '' });
    else if (item) setF({ category: item.category, name: item.name, unit: item.unit, unitCost: String(item.unitCost), laborHours: String(item.laborHours) });
    setErr({});
  }, [item]);
  const create = useAction(api.commodities.create, { success: 'Item added' });
  const update = useAction(api.commodities.update, { success: 'Item updated' });
  const save = async () => {
    const e: Record<string, string> = {};
    if (f.category.trim().length < 2) e.category = 'Enter a category';
    if (f.name.trim().length < 2) e.name = 'Enter the item name';
    if (!f.unit.trim()) e.unit = 'Enter a unit';
    if (!(parseFloat(f.unitCost) >= 0)) e.unitCost = 'Enter a cost';
    if (!(parseFloat(f.laborHours) >= 0)) e.laborHours = 'Enter hours (0 is fine)';
    setErr(e);
    if (Object.keys(e).length) return;
    const data = { category: f.category.trim(), name: f.name.trim(), unit: f.unit.trim().toUpperCase(), unitCost: parseFloat(f.unitCost), laborHours: parseFloat(f.laborHours) };
    const r = item === 'new' ? await create.run(data) : item && (await update.run(item.id, data));
    if (r) onClose();
  };
  return (
    <Modal open={!!item} onClose={onClose} title={item === 'new' ? 'Add item' : 'Edit item'} footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Category" error={err.category}><input className={`input ${err.category ? 'invalid' : ''}`} list="cats" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} /><datalist id="cats">{categories.map((c) => <option key={c} value={c} />)}</datalist></Field>
          <Field label="Unit" error={err.unit} hint="EA, FT, LS, BOX…"><input className="input" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} /></Field>
        </div>
        <Field label="Item name" error={err.name}><input className={`input ${err.name ? 'invalid' : ''}`} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <div className="grid g2">
          <Field label="Unit cost" error={err.unitCost}><div className="input-group"><span className="pre">$</span><input className={`input has-pre ${err.unitCost ? 'invalid' : ''}`} inputMode="decimal" value={f.unitCost} onChange={(e) => setF({ ...f, unitCost: e.target.value })} /></div></Field>
          <Field label="Install labor (hours per unit)" error={err.laborHours}><input className={`input ${err.laborHours ? 'invalid' : ''}`} inputMode="decimal" value={f.laborHours} onChange={(e) => setF({ ...f, laborHours: e.target.value })} /></Field>
        </div>
      </div>
    </Modal>
  );
}

function ImportCsv({ open, onClose }: { open: boolean; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState('');
  const [rows, setRows] = useState<{ data?: Omit<Commodity, 'id'>; error?: string; line: number }[]>([]);
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const imp = useAction(api.commodities.importRows, { success: (r) => `Imported: ${r.added} added, ${r.updated} updated` });
  useEffect(() => { if (open) { setFile(''); setRows([]); setMode('merge'); } }, [open]);

  const read = async (f?: File) => {
    if (!f) return;
    setFile(f.name);
    const table = parseCsv(await f.text());
    const head = table[0]?.map((h) => h.trim().toLowerCase().replace(/[^a-z]/g, '')) ?? [];
    const col = (names: string[]) => head.findIndex((h) => names.includes(h));
    const ci = { category: col(['category', 'cat', 'group']), name: col(['name', 'item', 'description', 'itemname']), unit: col(['unit', 'uom', 'units']), cost: col(['unitcost', 'cost', 'price', 'unitprice']), labor: col(['laborhours', 'labor', 'hours', 'laborunit']) };
    if (ci.name < 0 || ci.cost < 0) { setRows([{ line: 1, error: 'Needs at least a name and a unit cost column. Download the template to see the format.' }]); return; }
    setRows(table.slice(1).map((r, i) => {
      const name = r[ci.name]?.trim() ?? '';
      const cost = parseFloat((r[ci.cost] ?? '').replace(/[$,]/g, ''));
      const labor = ci.labor >= 0 ? parseFloat(r[ci.labor] ?? '0') : 0;
      if (!name) return { line: i + 2, error: 'Missing item name' };
      if (!(cost >= 0)) return { line: i + 2, error: `“${name}”: unit cost isn't a number` };
      return { line: i + 2, data: { category: r[ci.category]?.trim() || 'Uncategorized', name, unit: (r[ci.unit]?.trim() || 'EA').toUpperCase(), unitCost: cost, laborHours: labor >= 0 ? labor : 0 } };
    }));
  };
  const good = rows.filter((r) => r.data);
  const bad = rows.filter((r) => r.error);
  return (
    <Modal open={open} onClose={onClose} title="Import price list" sub="Upload a CSV from your supplier or your current system." size="wide"
      footer={<>
        <button className="btn btn-ghost" style={{ marginRight: 'auto' }} onClick={() => download('breeze-price-list-template.csv', TEMPLATE)}><FileSpreadsheet size={15} />Download template</button>
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!good.length || imp.pending} onClick={async () => { if (await imp.run(good.map((r) => r.data!), mode)) onClose(); }}>Import {good.length || ''} items</button>
      </>}>
      <div className="stack">
        <div className="dropzone" onClick={() => input.current?.click()} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); read(e.dataTransfer.files[0]); }}>
          <Upload size={28} color="var(--brand)" />
          <div className="strong mt8">{file || 'Drop a CSV here, or click to choose'}</div>
          <div className="muted small">Columns: category, name, unit, unit_cost, labor_hours. Unit is EA or FT; labor_hours is install hours per unit.</div>
          <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => read(e.target.files?.[0])} />
        </div>
        {rows.length > 0 && <>
          <div className="row wrap"><span className="badge b-ok">{good.length} ready</span>{bad.length > 0 && <span className="badge b-danger">{bad.length} with problems</span>}
            <div className="seg ml-auto"><button className={mode === 'merge' ? 'on' : ''} onClick={() => setMode('merge')}>Add & update</button><button className={mode === 'replace' ? 'on' : ''} onClick={() => setMode('replace')}>Replace whole list</button></div></div>
          {bad.length > 0 && <div className="alert danger"><div>{bad.slice(0, 5).map((b) => <div key={b.line}>Line {b.line}: {b.error}</div>)}{bad.length > 5 && <div>…and {bad.length - 5} more. Those rows will be skipped.</div>}</div></div>}
          {good.length > 0 && <div className="card" style={{ maxHeight: 240, overflowY: 'auto' }}><table className="table"><thead><tr><th>Category</th><th>Name</th><th>Unit</th><th className="num">Cost</th><th className="num">Labor</th></tr></thead><tbody>
            {good.slice(0, 50).map((r) => <tr key={r.line}><td>{r.data!.category}</td><td>{r.data!.name}</td><td>{r.data!.unit}</td><td className="num">{money(r.data!.unitCost)}</td><td className="num">{r.data!.laborHours}</td></tr>)}
          </tbody></table></div>}
        </>}
      </div>
    </Modal>
  );
}
