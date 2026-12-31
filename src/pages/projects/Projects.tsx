import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FolderKanban, Plus } from 'lucide-react';
import { useList } from '@/api/hooks';
import { useLookup } from '@/lib/useLookup';
import type { ProjectStatus } from '@/api/types';
import { AvatarStack, Badge, Card, Empty, PageHeader, SearchInput, Tabs, useSort } from '@/components/ui';
import { fmtDate } from '@/lib/format';
import ProjectForm from './ProjectForm';

type Filter = 'all' | ProjectStatus;

export default function Projects() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<Filter>('all');
  const nav = useNavigate();
  const L = useLookup();
  const takeoffs = useList('takeoffs').data;
  const estimates = useList('estimates').data;

  const base = L.projects.filter((p) => !q || [p.name, p.address, L.client(p.clientId)?.name ?? ''].some((x) => x.toLowerCase().includes(q.toLowerCase())));
  const rows = base.filter((p) => tab === 'all' || p.status === tab);
  const { sorted, th } = useSort(rows, { name: (p) => p.name.toLowerCase(), client: (p) => L.client(p.clientId)?.name ?? '', start: (p) => p.startDate }, { key: 'start', dir: -1 });
  const count = (s: ProjectStatus) => base.filter((p) => p.status === s).length;

  return (
    <div className="page">
      <PageHeader title="Projects" sub="Each project ties a client and site to its drawings, estimates and job."
        actions={<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />Add project</button>} />
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'all', label: 'All', count: base.length }, { key: 'Bidding', label: 'Bidding', count: count('Bidding') }, { key: 'Active', label: 'Active', count: count('Active') }, { key: 'Completed', label: 'Completed', count: count('Completed') }]} />
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search projects" /></div>
        {sorted.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>{th('name', 'Project')}{th('client', 'Client')}<th>Status</th>{th('start', 'Dates')}<th className="hide-sm">Team</th><th className="num hide-sm">Drawings</th><th className="num hide-sm">Estimates</th></tr></thead>
            <tbody>
              {sorted.map((p) => (
                <tr key={p.id} className="click" onClick={() => nav(`/projects/${p.id}`)}>
                  <td><b>{p.name}</b><div className="muted small">{p.address}</div></td>
                  <td>{L.client(p.clientId)?.name}</td>
                  <td><Badge>{p.status}</Badge></td>
                  <td className="nowrap">{fmtDate(p.startDate)} – {fmtDate(p.endDate)}</td>
                  <td className="hide-sm"><AvatarStack names={p.memberIds.map((id) => L.member(id)?.name ?? '?')} /></td>
                  <td className="num hide-sm">{takeoffs.filter((t) => t.projectId === p.id).length}</td>
                  <td className="num hide-sm">{estimates.filter((e) => e.projectId === p.id).length}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        ) : <Empty icon={<FolderKanban />} title="No projects here" action={<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}>Add a project</button>}>Projects hold the drawings, estimates and job for one site.</Empty>}
      </Card>
      <ProjectForm open={params.get('new') === '1'} onClose={() => setParams({})} onSaved={(p) => nav(`/projects/${p.id}`)} />
    </div>
  );
}
