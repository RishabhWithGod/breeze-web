// The review's hand tools: add a missed device, a new line, a legend symbol, a spot for a line, or a missing panel.
// The marks themselves are kept by src/api/reviewMarks.ts; this file holds the little form and the hint over the sheet.
import { useState } from 'react';
import { Field, Modal } from '@/components/ui';
import { LINE_TYPES } from '@/api/reviewMarks';
import type { DetectionCategory } from '@/api/types';

export type HandKind = 'add' | 'place' | 'new' | 'legend' | 'panel';
export interface NewLine { name: string; category: DetectionCategory }
/** What a click on the sheet does right now. A tool with a line but no detId makes the line on the first click. */
export interface HandTool { kind: HandKind; name: string; detId?: string; line?: NewLine; color?: string }

const TITLE = { new: 'Add a new line from the sheet', legend: 'Make a legend symbol', panel: 'Place a missing panel' } as const;
const SUB = {
  new: 'For an item the AI didn\'t find at all. Name it, then click each one on the sheet.',
  legend: 'For a drawing with no legend, or a symbol the legend missed. Name it, then box one copy on the sheet.',
  panel: 'For a panel that isn\'t on the plan. Name it as in the panel schedule, then click where it stands.',
} as const;

/** Name and type for a new line, or the name of a panel. */
export function HandLineModal({ kind, panels, onClose, onDone }: {
  kind: 'new' | 'legend' | 'panel'; panels: string[]; onClose: () => void; onDone: (l: NewLine) => void;
}) {
  const [type, setType] = useState(kind === 'panel' ? 'panel' : 'receptacle');
  const [name, setName] = useState(kind === 'panel' ? '' : LINE_TYPES.find((x) => x.key === 'receptacle')!.name);
  const [edited, setEdited] = useState(false);
  const [err, setErr] = useState('');
  const save = () => {
    const n = name.trim();
    if (!n) return setErr(kind === 'panel' ? 'Enter the panel\'s name, like LP-2' : 'Give the line a name');
    if (kind === 'panel') return onDone({ name: /^panel\b/i.test(n) ? n : `Panel ${n.toUpperCase()}`, category: 'Equipment' });
    onDone({ name: n, category: LINE_TYPES.find((x) => x.key === type)?.category ?? 'Other' });
  };
  return (
    <Modal open onClose={onClose} title={TITLE[kind]} sub={SUB[kind]}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>{kind === 'legend' ? 'Box it on the sheet' : 'Click it on the sheet'}</button></>}>
      <div className="stack">
        {kind === 'panel' ? (
          <Field label="Panel name" hint={panels.length ? 'From the panel schedules and circuits. Or type another.' : 'As the panel schedule names it, like LP-2.'}>
            <input className="input" list="hand-panels" value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} aria-label="Panel name" />
            <datalist id="hand-panels">{panels.map((p) => <option key={p} value={p} />)}</datalist>
          </Field>
        ) : <>
          <Field label="Type" hint="So the 3D view and the circuits know what it is.">
            <select className="select" value={type} aria-label="Type" onChange={(e) => { setType(e.target.value); if (!edited) setName(LINE_TYPES.find((x) => x.key === e.target.value)?.name ?? ''); }}>
              {LINE_TYPES.filter((x) => x.key !== 'panel').map((x) => <option key={x.key} value={x.key}>{x.name}</option>)}
            </select>
          </Field>
          <Field label="Name on the takeoff">
            <input className="input" value={name} onChange={(e) => { setName(e.target.value); setEdited(true); }} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} aria-label="Line name" />
          </Field>
        </>}
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}

/** What the reviewer is doing on the sheet, shown over it until they press Done. */
export function handHint(tool: HandTool, qty?: string) {
  switch (tool.kind) {
    case 'add': return `Click each ${tool.name} the AI missed. Each click adds 1.`;
    case 'new': return tool.detId ? `Click each ${tool.name} on the sheet. Each click adds 1.` : `Click the first ${tool.name} on the sheet to add the line.`;
    case 'place': return `Click where ${tool.name} is on the sheet${qty ? `. The quantity stays ${qty}` : ''}.`;
    case 'legend': return `Drag a box round one ${tool.name} symbol on the sheet.`;
    case 'panel': return `Click where ${tool.name} stands on the sheet.`;
  }
}
