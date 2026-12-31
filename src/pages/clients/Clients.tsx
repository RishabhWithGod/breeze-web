import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Building2, Plus } from 'lucide-react';
import { useList } from '@/api/hooks';
import { invoiceTotals } from '@/api/calc';
import { Card, Empty, PageHeader, SearchInput, useSort } from '@/components/ui';
import { money } from '@/lib/format';
import ClientForm from './ClientForm';

export default function Clients() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState('');
  const nav = useNavigate();
  const clients = useList('clients').data;
  const projects = useList('projects').data;
  const invoices = useList('invoices').data;
  const open = params.get('new') === '1';

  const rows = clients
    .filter((c) => !q || [c.name, c.contactName, c.email, c.address].some((x) => x.toLowerCase().includes(q.toLowerCase())))
    .map((c) => ({
      ...c,
      projects: projects.filter((p) => p.clientId === c.id).length,
      balance: invoices.filter((i) => i.clientId === c.id && i.status === 'Sent').reduce((a, i) => a + invoiceTotals(i).total, 0),
    }));
  const { sorted, th } = useSort(rows, { name: (r) => r.name.toLowerCase(), rate: (r) => r.laborRate, projects: (r) => r.projects, balance: (r) => r.balance }, { key: 'name', dir: 1 });

  return (
    <div className="page">
      <PageHeader title="Clients" sub="The companies you build for, with their contacts and labor rates."
        actions={<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />Add client</button>} />
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search clients" /><span className="muted small ml-auto">{sorted.length} client{sorted.length === 1 ? '' : 's'}</span></div>
        {sorted.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead><tr>{th('name', 'Client')}<th className="hide-sm">Contact</th>{th('rate', 'Labor rate', 'num')}{th('projects', 'Projects', 'num')}{th('balance', 'Open balance', 'num')}</tr></thead>
              <tbody>
                {sorted.map((c) => (
                  <tr key={c.id} className="click" onClick={() => nav(`/clients/${c.id}`)}>
                    <td><b>{c.name}</b><div className="muted small">{c.address}</div></td>
                    <td className="hide-sm">{c.contactName}<div className="muted small">{c.email}</div></td>
                    <td className="num">{money(c.laborRate)}/hr</td>
                    <td className="num">{c.projects}</td>
                    <td className="num">{c.balance ? money(c.balance) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon={<Building2 />} title={q ? 'No matching clients' : 'No clients yet'} action={!q && <button className="btn btn-primary" onClick={() => setParams({ new: '1' })}>Add your first client</button>}>
            {q ? 'Try a different search.' : 'Add a client to start projects and estimates for them.'}
          </Empty>
        )}
      </Card>
      <ClientForm open={open} onClose={() => setParams({})} onSaved={(c) => nav(`/clients/${c.id}`)} />
    </div>
  );
}
