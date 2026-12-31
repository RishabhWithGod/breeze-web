import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { Field, Modal } from '@/components/ui';

export default function NewEstimate({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId?: string }) {
  const nav = useNavigate();
  const projects = useList('projects').data;
  const [pid, setPid] = useState('');
  const [title, setTitle] = useState('');
  const [err, setErr] = useState('');
  const create = useAction(api.estimates.create, { success: (e) => `${e.number} created` });
  useEffect(() => { if (open) { setPid(projectId ?? ''); setTitle('Base bid'); setErr(''); } }, [open, projectId]);
  const save = async () => {
    if (!pid) return setErr('Choose a project');
    if (title.trim().length < 2) return setErr('Give the estimate a short title');
    const e = await create.run({ projectId: pid, title: title.trim() });
    if (e) { onClose(); nav(`/estimates/${e.id}`); }
  };
  return (
    <Modal open={open} onClose={onClose} title="New estimate" sub="Start from scratch. To build one from drawings, run an AI takeoff instead." size="narrow"
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Create estimate</button></>}>
      <div className="stack">
        <Field label="Project"><select className="select" value={pid} onChange={(e) => setPid(e.target.value)} disabled={!!projectId}><option value="">Choose…</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <Field label="Title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} /></Field>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}
