import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Clock, FileText, Sparkles, UploadCloud, X } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { retryUpload, uploadInBackground, useUpload } from '@/lib/files';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/components/ui';
import ProjectForm from '@/pages/projects/ProjectForm';

/** Every takeoff runs on the custom AI (trained on Breeze's past bids). With one engine to choose from, there's
 * nothing to pick, so the engine picker never renders. */
const ENGINES = ['custom'] as const;

interface Picked { name: string; sizeMb: number; pages: number; file?: File }

/** Counts pages in a PDF by its page objects. Good enough for a preview without a PDF library. */
async function countPdfPages(file: File) {
  const buf = await file.slice(0, Math.min(file.size, 60_000_000)).arrayBuffer();
  const text = new TextDecoder('latin1').decode(buf);
  const n = (text.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
  return n || Math.max(1, Math.round(file.size / 300_000));
}

/** Select value for adding a project from the dialog. */
const NEW = '__new__';

export const SAMPLE_DRAWING: Picked = { name: '260526_JA_Canaan_Addition_Dwg 1.pdf', sizeMb: 18.4, pages: 57 };

export default function UploadDrawing({ open, onClose, projectId, initialFile, revisionOf }: { open: boolean; onClose: () => void; projectId?: string; initialFile?: File | null; revisionOf?: { id: string; fileName: string } }) {
  const nav = useNavigate();
  const projects = useList('projects').data;
  const [pid, setPid] = useState(projectId ?? '');
  const [file, setFile] = useState<Picked | null>(null);
  const [err, setErr] = useState('');
  const [over, setOver] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();
  const upload = useAction(api.takeoffs.upload, { success: 'AI takeoff started.' });

  useEffect(() => { if (open) { setPid(projectId ?? ''); setFile(null); setErr(''); } }, [open, projectId]);
  // A PDF dropped on the page before the dialog opened.
  useEffect(() => { if (open && initialFile) pick(initialFile); }, [open, initialFile]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = async (f?: File | null) => {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name)) return setErr('Upload a PDF drawing set');
    if (f.size > 200 * 1024 * 1024) return setErr('Files up to 200 MB are supported');
    setErr('');
    setFile({ name: f.name, sizeMb: f.size / 1024 / 1024, pages: await countPdfPages(f), file: f });
  };
  // Covers the whole start, including the PDF upload after the takeoff is created, so a second click
  // (or the auto-start) can't create the same takeoff twice.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const up = useUpload(uploadingId ?? undefined);
  const start = async () => {
    if (!pid) return setErr('Choose the project these drawings belong to');
    if (!file) return setErr('Choose a PDF, or use the sample drawing');
    if (startingRef.current) return;
    startingRef.current = true; setStarting(true);
    try {
      const t = await upload.run({ projectId: pid, fileName: file.name, fileSizeMb: file.sizeMb, pages: file.pages, aiEngine: ENGINES[0], ...(revisionOf ? { revisionOf: revisionOf.id } : {}) });
      if (!t) return;
      // Upload with a progress bar here, then go straight to the analysis screen the moment it's in.
      if (file.file) {
        const id = t.id;
        setUploadingId(id);
        await uploadInBackground(id, file.file, () => { void api.takeoffs.setHasFile(id, true).catch(() => undefined).then(() => qc.invalidateQueries()); });
      }
      setUploadingId(null);
      onClose(); nav(`/takeoffs/${t.id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'The upload didn\'t finish. Please try again.');
    } finally { startingRef.current = false; setStarting(false); }
  };

  const ready = !!pid && !!file;
  // With one AI to choose from there is nothing left to decide once both steps are done, so start right away.
  // The render that opens the dialog still holds the last visit's picks, so it never starts anything.
  const autoStarted = useRef(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    const justOpened = open && !wasOpen.current;
    wasOpen.current = open;
    if (justOpened) { autoStarted.current = false; return; }
    if (!open || !ready || ENGINES.length > 1 || autoStarted.current || upload.pending || startingRef.current) return;
    autoStarted.current = true;
    void start();
  }, [open, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Modal open={open} onClose={onClose} title={revisionOf ? 'Upload a revised drawing' : 'Start an AI takeoff'} sub={revisionOf ? `It replaces ${revisionOf.fileName}. The earlier takeoff and estimate are kept, and you can compare the two before anything is priced.` : 'Two quick steps. You\'ll review every item the AI finds before anything is priced.'}
      footer={<><span className="muted small" style={{ marginRight: 'auto' }}>{ready ? (upload.pending || starting ? `Uploading${up ? ` ${up.pct}%` : ''}… please keep this open` : 'Ready to start') : !pid && !projectId ? 'Choose a project to continue' : 'Add a drawing set to continue'}</span>
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={start} disabled={upload.pending || starting}><Sparkles size={15} />{upload.pending || starting ? `Uploading${up ? ` ${up.pct}%` : ''}…` : 'Start AI takeoff'}</button></>}>
      <div className="stack" style={{ gap: 20 }}>
        {!projectId && (
          <div className="up-step"><span className={`n ${pid ? 'done' : ''}`}>{pid ? <Check size={13} strokeWidth={3} /> : 1}</span><div>
            <h4>Which project is this for?</h4>
            <select className="select" aria-label="Project" value={pid} disabled={starting}
              onChange={(e) => { if (e.target.value === NEW) return setNewProject(true); setPid(e.target.value); setErr(''); }}>
                <option value="">{projects.length ? 'Choose a project…' : 'No projects yet'}</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                <option value={NEW}>+ New project…</option>
            </select>
            {!projects.length && <button className="btn btn-ghost btn-sm mt8" disabled={starting} onClick={() => setNewProject(true)}>Add a project first</button>}
          </div></div>
        )}
        <div className="up-step"><span className={`n ${file ? 'done' : ''}`}>{file ? <Check size={13} strokeWidth={3} /> : projectId ? 1 : 2}</span><div>
          <h4>Add the drawing set</h4>
          {file ? (
            <div className="card row" style={{ padding: 14 }}>
              <FileText size={28} color="var(--danger)" />
              <div style={{ flex: 1, minWidth: 0 }}><b className="truncate" style={{ display: 'block' }}>{file.name}</b><span className="muted small">{file.pages} pages · {file.sizeMb.toFixed(1)} MB</span></div>
              {!starting && <button className="btn btn-ghost btn-sm" onClick={() => { setFile(null); autoStarted.current = false; }} aria-label="Remove file"><X size={14} />Change</button>}
            </div>
          ) : (
            <div className={`dropzone ${over ? 'over' : ''}`} onClick={() => input.current?.click()} role="button" tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); } }}
              onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files[0]); }}>
              <UploadCloud size={32} color="var(--brand)" />
              <div className="strong mt8">Drop the PDF here, or click to browse</div>
              <div className="muted small">One PDF with all sheets · up to 200 MB</div>
              <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => pick(e.target.files?.[0])} />
            </div>
          )}
          {starting && file && (
            <div className="mt8" aria-live="polite">
              <div className="row small" style={{ justifyContent: 'space-between' }}>
                <span>{up?.error ? <span style={{ color: 'var(--danger)' }}>{up.error}</span> : up ? 'Uploading the drawing set…' : 'Starting…'}</span>
                <b>{up ? `${up.pct}%` : ''}</b>
              </div>
              <div className="progress mt8" style={{ height: 8 }}><i style={{ width: `${up?.pct ?? 2}%` }} /></div>
              {up?.error && uploadingId && <button className="btn btn-primary btn-sm mt8" onClick={() => retryUpload(uploadingId)}>Try again</button>}
              {!up?.error && <div className="muted small mt8">The analysis screen opens as soon as the upload finishes.</div>}
            </div>
          )}
          {file && file.pages > 120 && <div className="alert info mt8 small">This is a large set ({file.pages} pages). The AI reads about a page a minute, so it will take around {Math.max(2, Math.round(file.pages / 60))} hours. For faster results, upload only the electrical sheets.</div>}
          {!file && <button className="btn btn-ghost btn-sm mt8" onClick={() => setFile(SAMPLE_DRAWING)}>No drawing handy? Use the sample drawing set</button>}
        </div></div>
        <div className="up-next"><Clock size={16} style={{ flex: 'none', marginTop: 1 }} />
          <div>Analysis usually takes a few minutes. You can leave the page; the takeoff shows <b style={{ display: 'inline' }}>Ready for review</b> when it's done.</div></div>
        {err && <div className="alert danger">{err}</div>}
      </div>
      <ProjectForm open={newProject} onClose={() => setNewProject(false)} onSaved={(p) => { setPid(p.id); setErr(''); }} />
    </Modal>
  );
}
