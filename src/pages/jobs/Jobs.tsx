import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { HardHat, Plus } from 'lucide-react';
import { useSnapshot } from '@/api/hooks';
import { jobFinancials } from '@/api/calc';
import type { JobStatus } from '@/api/types';
import { AvatarStack, Badge, Card, Empty, PageHeader, Progress, SearchInput, Spinner, Tabs, useSort } from '@/components/ui';
import { fmtShort, money } from '@/lib/format';
import { useRole } from '@/lib/role';

export default function Jobs() {
  const { data: db } = useSnapshot();
  const [tab, setTab] = useState<'all' | JobStatus>('all');
  const [q, setQ] = useState('');
  const nav = useNavigate();
  const { field, me } = useRole();
  const rows = (db?.jobs ?? []).filter((j) => !field || (me && j.memberIds.includes(me.id))).map((j) => {
    const p = db!.projects.find((x) => x.id === j.projectId);
    const c = db!.clients.find((x) => x.id === p?.clientId);
    return { ...j, client: c?.name ?? '', f: jobFinancials(db!, j), open: db!.tasks.filter((t) => t.jobId === j.id && t.status !== 'Done').length };
  });
  const base = rows.filter((j) => !q || [j.name, j.number, j.client, j.siteAddress].some((x) => x.toLowerCase().includes(q.toLowerCase())));
  const list = base.filter((j) => tab === 'all' || j.status === tab);
  const { sorted, th } = useSort(list, { name: (j) => j.name, start: (j) => j.startDate, end: (j) => j.endDate, value: (j) => j.f.value, progress: (j) => j.f.progress }, { key: 'start', dir: -1 });
  if (!db) return <div className="page"><Spinner /></div>;
  const c = (s: JobStatus) => base.filter((j) => j.status === s).length;
  return (
    <div className="page">
      <PageHeader title={field ? 'My jobs' : 'Jobs'} sub={field ? 'Jobs you are crewed on.' : 'Every job with its status, progress, crew, schedule and money.'}
        actions={!field && <Link className="btn btn-primary" to="/jobs/new"><Plus size={16} />Create job</Link>} />
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'all', label: 'All', count: base.length }, { key: 'Scheduled', label: 'Scheduled', count: c('Scheduled') }, { key: 'In Progress', label: 'In progress', count: c('In Progress') }, { key: 'On Hold', label: 'On hold', count: c('On Hold') }, { key: 'Completed', label: 'Completed', count: c('Completed') }]} />
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search jobs, clients, addresses" /></div>
        {sorted.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>{th('name', 'Job')}<th>Status</th>{th('progress', 'Progress')}<th className="hide-sm">Crew</th>{th('start', 'Start')}{th('end', 'End')}<th className="num hide-sm">Open tasks</th>{!field && th('value', 'Value', 'num')}</tr></thead>
            <tbody>{sorted.map((j) => (
              <tr key={j.id} className="click" onClick={() => nav(`/jobs/${j.id}`)}>
                <td><b>{j.name}</b><div className="muted small">{j.number} · {j.client}</div></td>
                <td><Badge>{j.status}</Badge></td>
                <td style={{ minWidth: 130 }}><div className="row"><Progress value={j.f.progress} tone={j.f.progress === 100 ? 'ok' : undefined} /><span className="small mono">{j.f.progress}%</span></div></td>
                <td className="hide-sm"><AvatarStack names={j.memberIds.map((id) => db.members.find((m) => m.id === id)?.name ?? '?')} /></td>
                <td className="nowrap">{fmtShort(j.startDate)}</td>
                <td className="nowrap">{fmtShort(j.endDate)}</td>
                <td className="num hide-sm">{j.open}</td>
                {!field && <td className="num strong">{money(j.f.value, 0)}</td>}
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon={<HardHat />} title="No jobs here" action={<Link className="btn btn-primary" to="/jobs/new">Create a job</Link>}>Turn an approved estimate into a job.</Empty>}
      </Card>
    </div>
  );
}
