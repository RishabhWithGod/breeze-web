// A folder browser for one scope (company, project or job): breadcrumb, search, new folders, drag-and-drop uploads,
// and a document panel with version history and share links. Used by the Documents page and the project and job pages.
import { useRef, useState, type DragEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, FileText, Folder, FolderPlus, Pencil, Trash2, Upload, FileImage, FileSpreadsheet, Lock } from 'lucide-react';
import docs from '@/api/documents';
import type { DocFolder, DocItem, DocVisibility } from '@/api/documentTypes';
import { fmtBytes } from '@/api/documentTypes';
import { useAction } from '@/api/hooks';
import { useRole } from '@/lib/role';
import { fmtDateTime } from '@/lib/format';
import { Badge, Card, Empty, Field, Menu, Modal, SearchInput, Spinner, useConfirm, useToast } from '@/components/ui';
import DocumentPanel from './DocumentPanel';

export const fileIcon = (type: string, size = 18) =>
  type.startsWith('image/') ? <FileImage size={size} /> : /sheet|excel|csv/.test(type) ? <FileSpreadsheet size={size} /> : <FileText size={size} />;

export default function DocumentBrowser({ projectId, jobId, title = 'Documents', sub }: { projectId?: string; jobId?: string; title?: string; sub?: string }) {
  const { field } = useRole();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const input = useRef<HTMLInputElement>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [folderForm, setFolderForm] = useState<{ open: boolean; folder?: DocFolder }>({ open: false });
  const [over, setOver] = useState(false);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [visibility, setVisibility] = useState<DocVisibility>('everyone');

  const scope = { projectId: projectId ?? null, jobId: jobId ?? null };
  const q = search.trim();
  const listing = useQuery({
    queryKey: ['documents', 'list', scope.projectId, scope.jobId, folderId, q],
    queryFn: () => docs.list({ ...scope, folderId, q }),
  });
  const removeFolder = useAction(docs.removeFolder, { success: 'Folder deleted' });

  async function uploadFiles(files: FileList | File[]) {
    const list = [...files];
    if (!list.length || field) return;
    setUploading({ done: 0, total: list.length });
    let ok = 0;
    for (const f of list) {
      try {
        await docs.upload({ ...scope, folderId, file: f, fileName: f.name, visibility });
        ok++;
      } catch (e) {
        toast.error(`${f.name}: ${e instanceof Error ? e.message : 'upload failed'}`);
      }
      setUploading({ done: ok, total: list.length });
    }
    setUploading(null);
    if (input.current) input.current.value = '';
    await qc.invalidateQueries({ queryKey: ['documents'] });
    if (ok) toast.success(ok === 1 ? 'Document uploaded' : `${ok} documents uploaded`);
  }

  const onDrop = (e: DragEvent) => { e.preventDefault(); setOver(false); if (!field) uploadFiles(e.dataTransfer.files); };
  const data = listing.data;
  const path = data?.path ?? [];
  const empty = data && !data.folders.length && !data.documents.length;

  return (
    <Card title={title} sub={sub} pad={false}
      actions={!field && <div className="row" style={{ gap: 6 }}>
        <button className="btn btn-ghost btn-sm" onClick={() => setFolderForm({ open: true })} disabled={!!q}><FolderPlus size={15} />New folder</button>
        <button className="btn btn-primary btn-sm" onClick={() => input.current?.click()} disabled={!!uploading}><Upload size={15} />{uploading ? `Uploading ${uploading.done + 1} of ${uploading.total}…` : 'Upload'}</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => e.target.files && uploadFiles(e.target.files)} />
      </div>}>
      <div onDragOver={(e) => { if (!field) { e.preventDefault(); setOver(true); } }} onDragLeave={() => setOver(false)} onDrop={onDrop}
        style={over ? { outline: '2px dashed var(--brand)', outlineOffset: -4, borderRadius: 12 } : undefined}>
        <div className="row wrap" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', gap: 12 }}>
          <nav className="row wrap" aria-label="Folder path" style={{ gap: 4, flex: 1, minWidth: 0, fontSize: 13.5 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => { setFolderId(null); setSearch(''); }} style={{ fontWeight: path.length ? 400 : 600 }}>All files</button>
            {path.map((f, i) => (
              <span key={f.id} className="row" style={{ gap: 4 }}>
                <ChevronRight size={14} className="muted" />
                <button className="btn btn-ghost btn-sm" onClick={() => { setFolderId(f.id); setSearch(''); }} style={{ fontWeight: i === path.length - 1 ? 600 : 400 }}>{f.name}</button>
              </span>
            ))}
          </nav>
          {!field && <label className="row small muted" style={{ gap: 6 }} title="Who can see new uploads">
            New uploads visible to
            <select className="select input-sm" style={{ width: 'auto' }} value={visibility} onChange={(e) => setVisibility(e.target.value as DocVisibility)}>
              <option value="everyone">Everyone</option><option value="office">Office only</option>
            </select>
          </label>}
          <div style={{ width: 220, maxWidth: '100%' }}><SearchInput value={search} onChange={setSearch} placeholder="Search documents" /></div>
        </div>
        {listing.isLoading ? <Spinner small /> : listing.error ? <div className="card-body muted">{(listing.error as Error).message}</div> : empty ? (
          <Empty icon={<Folder />} title={q ? 'Nothing matches that search' : folderId ? 'This folder is empty' : 'No documents yet'}
            action={!field && !q && <button className="btn btn-primary" onClick={() => input.current?.click()}><Upload size={15} />Upload files</button>}>
            {!field && !q && 'Drop files here or upload drawings, specs, submittals, photos and contracts. Every new upload of a document keeps the earlier versions.'}
          </Empty>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Name</th><th>Version</th><th className="num">Size</th><th>Updated</th>{!field && <th style={{ width: 40 }} />}</tr></thead>
            <tbody>
              {data!.folders.map((f) => (
                <tr key={f.id} className="click" onClick={() => { setFolderId(f.id); setSearch(''); }}>
                  <td><span className="row" style={{ gap: 10 }}><Folder size={18} style={{ color: 'var(--brand)' }} /><b>{f.name}</b></span></td>
                  <td className="muted">Folder</td><td className="num muted">—</td><td className="nowrap muted">{fmtDateTime(f.createdAt)}</td>
                  {!field && <td onClick={(e) => e.stopPropagation()}><Menu>
                    <button onClick={() => setFolderForm({ open: true, folder: f })}><Pencil size={15} />Rename</button>
                    <button className="danger" onClick={async () => { if (await confirm({ title: `Delete ${f.name}?`, body: 'Only empty folders can be deleted.', confirmLabel: 'Delete', danger: true })) await removeFolder.run(f.id); }}><Trash2 size={15} />Delete</button>
                  </Menu></td>}
                </tr>
              ))}
              {data!.documents.map((d: DocItem) => (
                <tr key={d.id} className="click" onClick={() => setOpen(d.id)}>
                  <td><span className="row" style={{ gap: 10, minWidth: 0 }}>{fileIcon(d.contentType)}<span style={{ minWidth: 0 }}>
                    <b>{d.name}</b>{d.visibility === 'office' && <Lock size={12} className="muted" style={{ marginLeft: 6 }} aria-label="Office only" />}
                    <div className="muted small truncate">{d.fileName}</div></span></span></td>
                  <td><Badge tone="gray">v{d.currentVersion}</Badge></td>
                  <td className="num">{fmtBytes(d.sizeBytes)}</td>
                  <td className="nowrap">{fmtDateTime(d.updatedAt)}<div className="muted small">{d.updatedBy}</div></td>
                  {!field && <td />}
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
      {open && <DocumentPanel id={open} onClose={() => setOpen(null)} />}
      <FolderForm key={folderForm.folder?.id ?? 'new'} open={folderForm.open} folder={folderForm.folder} onClose={() => setFolderForm({ open: false })}
        create={(name) => docs.createFolder(folderId ? { name, parentId: folderId } : { ...scope, name })} />
    </Card>
  );
}

function FolderForm({ open, folder, onClose, create }: { open: boolean; folder?: DocFolder; onClose: () => void; create: (name: string) => Promise<DocFolder> }) {
  const [name, setName] = useState(folder?.name ?? '');
  const save = useAction((n: string) => (folder ? docs.updateFolder(folder.id, { name: n }) : create(n)), { success: folder ? 'Folder renamed' : 'Folder created', silentError: true });
  const [err, setErr] = useState('');
  const submit = async () => {
    setErr('');
    try { await save.run(name); setName(''); onClose(); } catch (e) { setErr(e instanceof Error ? e.message : 'Something went wrong'); }
  };
  return (
    <Modal open={open} onClose={onClose} title={folder ? 'Rename folder' : 'New folder'} size="narrow"
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={save.pending} onClick={submit}>{folder ? 'Save' : 'Create folder'}</button></>}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label="Folder name" error={err}><input className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="e.g. Submittals" /></Field>
      </form>
    </Modal>
  );
}
