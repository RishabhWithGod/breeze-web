import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Pencil, Plus, Trash2, Mail, Phone, MapPin } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { estimateTotals, invoiceTotals } from '@/api/calc';
import { Badge, Card, Empty, Kv, Menu, PageHeader, Stat, useConfirm } from '@/components/ui';
import { fmtDate, money } from '@/lib/format';
import ClientForm from './ClientForm';
import ProjectForm from '../projects/ProjectForm';

export default function ClientDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const [edit, setEdit] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const client = useList('clients').data.find((c) => c.id === id);
  const projects = useList('projects').data.filter((p) => p.clientId === id);
  const estimates = useList('estimates').data.filter((e) => projects.some((p) => p.id === e.projectId));
  const invoices = useList('invoices').data.filter((i) => i.clientId === id);
  const remove = useAction(api.clients.remove, { success: 'Client removed' });
  if (!client) return <div className="page"><Empty icon={<MapPin />} title="Client not found" action={<Link to="/clients" className="btn btn-secondary">Back to clients</Link>} /></div>;

  const billed = invoices.filter((i) => i.status !== 'Draft' && i.status !== 'Void').reduce((a, i) => a + invoiceTotals(i).total, 0);
  const open = invoices.filter((i) => i.status === 'Sent').reduce((a, i) => a + invoiceTotals(i).total, 0);

  return (
    <div className="page">
      <PageHeader crumbs={[['Clients', '/clients'], [client.name]]} title={client.name} sub={`Client since ${fmtDate(client.createdAt)}`}
        actions={<>
          <button className="btn btn-secondary" onClick={() => setEdit(true)}><Pencil size={15} />Edit</button>
          <button className="btn btn-primary" onClick={() => setNewProject(true)}><Plus size={16} />New project</button>
          <Menu>
            <button className="danger" onClick={async () => {
              if (await confirm({ title: `Remove ${client.name}?`, body: 'This cannot be undone.', confirmLabel: 'Remove', danger: true }) && (await remove.run(client.id))) nav('/clients');
            }}><Trash2 size={15} />Remove client</button>
          </Menu>
        </>} />
      <div className="grid g4">
        <Stat label="Labor rate" value={`${money(client.laborRate)}/hr`} />
        <Stat label="Projects" value={projects.length} />
        <Stat label="Billed to date" value={money(billed, 0)} />
        <Stat label="Open balance" value={money(open, 0)} />
      </div>
      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)' }}>
        <div className="stack">
          <Card title="Projects" pad={false} actions={<button className="btn btn-ghost btn-sm" onClick={() => setNewProject(true)}><Plus size={15} />Add</button>}>
            {projects.length ? (
              <table className="table"><thead><tr><th>Project</th><th>Status</th><th>Dates</th></tr></thead><tbody>
                {projects.map((p) => (
                  <tr key={p.id} className="click" onClick={() => nav(`/projects/${p.id}`)}>
                    <td><b>{p.name}</b><div className="muted small">{p.address}</div></td><td><Badge>{p.status}</Badge></td><td className="nowrap">{fmtDate(p.startDate)} – {fmtDate(p.endDate)}</td>
                  </tr>
                ))}
              </tbody></table>
            ) : <div className="card-body muted">No projects yet.</div>}
          </Card>
          <Card title="Estimates" pad={false}>
            {estimates.length ? (
              <table className="table"><thead><tr><th>Estimate</th><th>Status</th><th className="num">Total</th></tr></thead><tbody>
                {estimates.map((e) => (
                  <tr key={e.id} className="click" onClick={() => nav(`/estimates/${e.id}`)}><td><b>{e.number}</b><div className="muted small">{e.title}</div></td><td><Badge>{e.status}</Badge></td><td className="num">{money(estimateTotals(e).total)}</td></tr>
                ))}
              </tbody></table>
            ) : <div className="card-body muted">No estimates yet.</div>}
          </Card>
          <Card title="Invoices" pad={false}>
            {invoices.length ? (
              <table className="table"><thead><tr><th>Invoice</th><th>Status</th><th>Due</th><th className="num">Amount</th></tr></thead><tbody>
                {invoices.map((i) => (
                  <tr key={i.id} className="click" onClick={() => nav(`/billing/${i.id}`)}><td><b>{i.number}</b></td><td><Badge>{i.status}</Badge></td><td>{fmtDate(i.dueDate)}</td><td className="num">{money(invoiceTotals(i).total)}</td></tr>
                ))}
              </tbody></table>
            ) : <div className="card-body muted">No invoices yet.</div>}
          </Card>
        </div>
        <Card title="Contact">
          <Kv cols1 items={[
            ['Primary contact', client.contactName],
            [<span className="row" style={{ gap: 5 }}><Mail size={12} />Email</span>, <a href={`mailto:${client.email}`}>{client.email}</a>],
            [<span className="row" style={{ gap: 5 }}><Phone size={12} />Phone</span>, <a href={`tel:${client.phone}`}>{client.phone}</a>],
            [<span className="row" style={{ gap: 5 }}><MapPin size={12} />Address</span>, client.address],
            ['Notes', client.notes || '—'],
          ]} />
        </Card>
      </div>
      <ClientForm open={edit} onClose={() => setEdit(false)} client={client} />
      <ProjectForm open={newProject} onClose={() => setNewProject(false)} clientId={client.id} onSaved={(p) => nav(`/projects/${p.id}`)} />
    </div>
  );
}
