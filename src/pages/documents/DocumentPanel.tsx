// One document: open or download it, rename, move, choose who sees it, upload a new version, restore an old one,
// and create or turn off share links.
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, ExternalLink, History, Link2, RotateCcw, Trash2, Upload } from 'lucide-react';
import docs from '@/api/documents';
import { DOC_SHARE_DAYS, fmtBytes, type DocShare, type DocVisibility } from '@/api/documentTypes';
import { useAction } from '@/api/hooks';
import { useRole } from '@/lib/role';
import { fmtDateTime } from '@/lib/format';
import { Badge, Field, Modal, Spinner, useConfirm, useToast } from '@/components/ui';

const shareState = (s: DocShare) => (s.revokedAt ? 'Turned off' : new Date(s.expiresAt) <= new Date() ? 'Expired' : 'Active');

export default function DocumentPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const { field } = useRole();
  const toast = useToast();
  const confirm = useConfirm();
  const fileInput = useRef<HTMLInputElement>(null);
  // Kept fresh while open, so a share link's open count moves when someone opens it elsewhere.
  const q = useQuery({ queryKey: ['documents', 'detail', id], queryFn: () => docs.get(id), staleTime: 0, refetchOnWindowFocus: 'always', refetchInterval: 15_000 });
  const d = q.data;
  const folders = useQuery({
    queryKey: ['documents', 'folders', d?.projectId ?? null, d?.jobId ?? null],
    queryFn: () => docs.folders({ projectId: d!.projectId, jobId: d!.jobId }),
    enabled: !!d && !field,
  });
  const [name, setName] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [days, setDays] = useState<number>(7);
  const [newLink, setNewLink] = useState<string | null>(null);

  const update = useAction((p: { name?: string; folderId?: string | null; visibility?: DocVisibility }) => docs.update(id, p), { success: 'Document updated' });
  const addVersion = useAction((f: File) => docs.addVersion(id, f, f.name, note), { success: (r) => `Version ${r.currentVersion} uploaded` });
  const restore = useAction((v: number) => docs.restore(id, v), { success: (r) => `Restored as version ${r.currentVersion}` });
  const remove = useAction(() => docs.remove(id), { success: 'Document deleted' });
  const share = useAction((n: number) => docs.share(id, n));
  const revoke = useAction((sid: string) => docs.revokeShare(id, sid), { success: 'Link turned off' });
  const openFile = async (v?: number) => { try { await docs.open(id, v); q.refetch(); } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not open the file'); } };
  const copy = async (url: string) => {
    try { await navigator.clipboard.writeText(url); toast.success('Link copied'); } catch { toast.error('Copy the link from the box instead'); }
  };

  return (
    <Modal open onClose={onClose} size="wide" title={d?.name ?? 'Document'} sub={d && <>{d.fileName} · {fmtBytes(d.sizeBytes)} · version {d.currentVersion}</>}
      footer={d && <>
        {!field && <button className="btn btn-ghost" style={{ marginRight: 'auto', color: 'var(--danger)' }} onClick={async () => {
          if (await confirm({ title: `Delete ${d.name}?`, body: `All ${d.versions.length} version${d.versions.length === 1 ? '' : 's'} and any share links go with it. This can't be undone.`, confirmLabel: 'Delete', danger: true })
            && (await remove.run()) !== undefined) onClose();
        }}><Trash2 size={15} />Delete</button>}
        <button className="btn btn-secondary" onClick={onClose}>Close</button>
        <button className="btn btn-primary" onClick={() => openFile()}><ExternalLink size={15} />Open</button>
      </>}>
      {!d ? (q.error ? <p className="muted">{(q.error as Error).message}</p> : <Spinner small />) : (
        <div className="stack">
          {!field && <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <Field label="Name">
              <input className="input" value={name ?? d.name} maxLength={200} onChange={(e) => setName(e.target.value)}
                onBlur={() => { if (name !== null && name.trim() && name.trim() !== d.name) update.run({ name }); setName(null); }} />
            </Field>
            <Field label="Folder">
              <select className="select" value={d.folderId ?? ''} onChange={(e) => update.run({ folderId: e.target.value || null })}>
                <option value="">Top level</option>
                {(folders.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </Field>
            <Field label="Visible to" hint={d.visibility === 'office' ? 'Field crew won’t see this one' : 'Office and field crew'}>
              <select className="select" value={d.visibility} onChange={(e) => update.run({ visibility: e.target.value as DocVisibility })}>
                <option value="everyone">Everyone</option><option value="office">Office only</option>
              </select>
            </Field>
          </div>}

          <section>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 className="row" style={{ gap: 6, fontSize: 15, margin: 0 }}><History size={16} />Version history</h3>
            </div>
            {!field && <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
              <input className="input input-sm" style={{ flex: 1, minWidth: 180 }} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="What changed? (optional, e.g. Addendum 2)" />
              <button className="btn btn-secondary btn-sm" disabled={addVersion.pending} onClick={() => fileInput.current?.click()}><Upload size={14} />{addVersion.pending ? 'Uploading…' : 'Upload new version'}</button>
              <input ref={fileInput} type="file" hidden onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f && (await addVersion.run(f))) setNote('');
                e.target.value = '';
              }} />
            </div>}
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Version</th><th>File</th><th>Note</th><th>Uploaded</th><th /></tr></thead>
              <tbody>{d.versions.map((v) => (
                <tr key={v.version}>
                  <td>{v.version === d.currentVersion ? <Badge tone="ok">v{v.version} current</Badge> : <Badge tone="gray">v{v.version}</Badge>}</td>
                  <td><div className="truncate" style={{ maxWidth: 220 }}>{v.fileName}</div><div className="muted small">{fmtBytes(v.sizeBytes)}</div></td>
                  <td className="small">{v.note || <span className="muted">—</span>}</td>
                  <td className="nowrap">{fmtDateTime(v.uploadedAt)}<div className="muted small">{v.uploadedBy}</div></td>
                  <td className="nowrap" style={{ textAlign: 'right' }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => openFile(v.version)}>Open</button>
                    {!field && v.version !== d.currentVersion && <button className="btn btn-ghost btn-sm" disabled={restore.pending} onClick={() => restore.run(v.version)}><RotateCcw size={14} />Restore</button>}
                  </td>
                </tr>
              ))}</tbody>
            </table></div>
          </section>

          {!field && <section>
            <h3 className="row" style={{ gap: 6, fontSize: 15, margin: '0 0 8px' }}><Link2 size={16} />Share by link</h3>
            {!docs.canShare ? <p className="muted small">Share links are available in the online workspace.</p> : <>
              <p className="muted small" style={{ marginTop: 0 }}>Anyone with the link can open the current version until it expires. You can turn a link off at any time.</p>
              <div className="row wrap" style={{ gap: 8 }}>
                <select className="select input-sm" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Link lasts">
                  {DOC_SHARE_DAYS.map((n) => <option key={n} value={n}>Lasts {n} day{n === 1 ? '' : 's'}</option>)}
                </select>
                <button className="btn btn-secondary btn-sm" disabled={share.pending} onClick={async () => { const s = await share.run(days); if (s?.url) { setNewLink(s.url); copy(s.url); } }}><Link2 size={14} />Create link</button>
              </div>
              {newLink && <div className="row mt8" style={{ gap: 8 }}>
                <input className="input input-sm" readOnly value={newLink} onFocus={(e) => e.target.select()} aria-label="Share link" />
                <button className="btn btn-ghost btn-sm" onClick={() => copy(newLink)}><Copy size={14} />Copy</button>
              </div>}
              {d.shares.length > 0 && <div className="table-wrap mt8"><table className="table">
                <thead><tr><th>Created</th><th>Expires</th><th>Status</th><th className="num">Opens</th><th /></tr></thead>
                <tbody>{d.shares.map((s) => { const st = shareState(s); return (
                  <tr key={s.id}>
                    <td className="nowrap">{fmtDateTime(s.createdAt)}<div className="muted small">{s.createdBy}</div></td>
                    <td className="nowrap">{fmtDateTime(s.expiresAt)}</td>
                    <td><Badge tone={st === 'Active' ? 'ok' : 'gray'}>{st}</Badge></td>
                    <td className="num">{s.openCount}</td>
                    <td style={{ textAlign: 'right' }}>{st === 'Active' && <button className="btn btn-ghost btn-sm" onClick={() => revoke.run(s.id)}>Turn off</button>}</td>
                  </tr>); })}</tbody>
              </table></div>}
            </>}
          </section>}
        </div>
      )}
    </Modal>
  );
}
