import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Pencil, ScanLine, Calculator, HardHat, Trash2, FolderKanban } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { estimateTotals } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Avatar, Badge, Card, Empty, Kv, Menu, PageHeader, Progress, useConfirm } from '@/components/ui';
import { fmtDate, fmtDateTime, money } from '@/lib/format';
import ProjectForm from './ProjectForm';
import UploadDrawing from '../takeoffs/UploadDrawing';
import NewEstimate from '../estimates/NewEstimate';
import DocumentBrowser from '../documents/DocumentBrowser';

export default function ProjectDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const L = useLookup();
  const [edit, setEdit] = useState(false);
  const [upload, setUpload] = useState(false);
  const [newEst, setNewEst] = useState(false);
  const takeoffs = useList('takeoffs', { refetchInterval: 2000 }).data.filter((t) => t.projectId === id);
  const estimates = useList('estimates').data.filter((e) => e.projectId === id);
  const job = L.jobs.find((j) => j.projectId === id);
  const remove = useAction(api.projects.remove, { success: 'Project removed' });
  const p = L.project(id);
  if (!p) return <div className="page"><Empty icon={<FolderKanban />} title="Project not found" action={<Link className="btn btn-secondary" to="/projects">Back to projects</Link>} /></div>;
  const client = L.client(p.clientId);

  return (
    <div className="page">
      <PageHeader crumbs={[['Projects', '/projects'], [p.name]]} title={p.name} badge={<Badge>{p.status}</Badge>} sub={<>{client && <Link to={`/clients/${client.id}`}>{client.name}</Link>} · {p.address}</>}
        actions={<>
          <button className="btn btn-secondary" onClick={() => setEdit(true)}><Pencil size={15} />Edit</button>
          <button className="btn btn-secondary" onClick={() => setNewEst(true)}><Calculator size={15} />New estimate</button>
          <button className="btn btn-primary" onClick={() => setUpload(true)}><ScanLine size={15} />Upload drawings</button>
          <Menu><button className="danger" onClick={async () => {
            if (await confirm({ title: `Remove ${p.name}?`, body: 'Drawings and estimates stay in the system.', confirmLabel: 'Remove', danger: true }) && (await remove.run(p.id))) nav('/projects');
          }}><Trash2 size={15} />Remove project</button></Menu>
        </>} />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)' }}>
        <div className="stack">
          <Card title="Drawings & AI takeoff" sub="Upload a drawing set and the AI counts the symbols and devices on every sheet." pad={false}
            actions={<button className="btn btn-ghost btn-sm" onClick={() => setUpload(true)}>Upload</button>}>
            {takeoffs.length ? (
              <table className="table"><thead><tr><th>Drawing</th><th>Status</th><th className="num">Items</th><th>Uploaded</th></tr></thead><tbody>
                {takeoffs.map((t) => (
                  <tr key={t.id} className="click" onClick={() => nav(`/takeoffs/${t.id}`)}>
                    <td><b>{t.fileName}</b><div className="muted small">{t.pages} pages · {t.fileSizeMb.toFixed(1)} MB</div></td>
                    <td>{t.status === 'Analyzing' ? <div style={{ width: 120 }}><Progress value={t.progress} /><span className="small muted">Analyzing {t.progress}%</span></div> : <Badge>{t.status}</Badge>}</td>
                    <td className="num">{t.detections.length || '—'}</td>
                    <td className="nowrap">{fmtDateTime(t.uploadedAt)}</td>
                  </tr>
                ))}
              </tbody></table>
            ) : <Empty icon={<ScanLine />} title="No drawings yet" action={<button className="btn btn-primary" onClick={() => setUpload(true)}>Upload drawings</button>}>Upload a PDF drawing set to start an AI takeoff.</Empty>}
          </Card>
          <Card title="Estimates" pad={false} actions={<button className="btn btn-ghost btn-sm" onClick={() => setNewEst(true)}>New</button>}>
            {estimates.length ? (
              <table className="table"><thead><tr><th>Estimate</th><th>Status</th><th>Created</th><th className="num">Total</th></tr></thead><tbody>
                {estimates.map((e) => (
                  <tr key={e.id} className="click" onClick={() => nav(`/estimates/${e.id}`)}><td><b>{e.number}</b><div className="muted small">{e.title}</div></td><td><Badge>{e.status}</Badge></td><td>{fmtDate(e.createdAt)}</td><td className="num">{money(estimateTotals(e).total)}</td></tr>
                ))}
              </tbody></table>
            ) : <div className="card-body muted">No estimates yet. Approve a takeoff to generate one, or start one by hand.</div>}
          </Card>
          <DocumentBrowser projectId={p.id} title="Documents" sub="Specs, submittals, contracts and other project files, with every version kept." />
        </div>
        <div className="stack">
          <Card title="Job">
            {job ? (
              <Link to={`/jobs/${job.id}`} className="list-row" style={{ color: 'inherit' }}>
                <HardHat size={18} /><div style={{ flex: 1 }}><b>{job.name}</b><div className="muted small">{job.number}</div></div><Badge>{job.status}</Badge>
              </Link>
            ) : (
              <div><p className="muted">No job yet. Once an estimate is approved, turn it into a job to schedule the crew.</p>
                <Link className="btn btn-secondary mt16" to={`/jobs/new?project=${p.id}`}>Create job</Link></div>
            )}
          </Card>
          <Card title="Details">
            <Kv cols1 items={[['Dates', `${fmtDate(p.startDate)} – ${fmtDate(p.endDate)}`], ['Client labor rate', client ? `${money(client.laborRate)}/hr` : '—'], ['Description', p.description || '—']]} />
          </Card>
          <Card title="Team">
            {p.memberIds.length ? p.memberIds.map((mid) => { const m = L.member(mid); return m && <div className="list-row" key={mid}><Avatar name={m.name} /><div><b>{m.name}</b><div className="muted small">{m.role}</div></div></div>; }) : <div className="muted">No one assigned.</div>}
          </Card>
        </div>
      </div>
      <ProjectForm open={edit} onClose={() => setEdit(false)} project={p} />
      <UploadDrawing open={upload} onClose={() => setUpload(false)} projectId={p.id} />
      <NewEstimate open={newEst} onClose={() => setNewEst(false)} projectId={p.id} />
    </div>
  );
}
