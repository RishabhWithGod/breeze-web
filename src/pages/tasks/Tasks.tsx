import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus, ListChecks, CalendarDays, Clock } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { TaskStatus } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { Avatar, Badge, Card, Empty, PageHeader, Seg, useToast } from '@/components/ui';
import { fmtShort, today } from '@/lib/format';
import TaskForm from './TaskForm';
import { useRole } from '@/lib/role';

const COLS: TaskStatus[] = ['To do', 'In progress', 'Done'];

export default function Tasks() {
  const [params, setParams] = useSearchParams();
  const L = useLookup();
  const { field, me, can } = useRole();
  const toast = useToast();
  const jobsList = useList('jobs').data;
  const all = useList('tasks').data;
  // Field roles see their own tasks; a foreman (anyone with seeCrew) sees every task on the jobs they're crewed on.
  const tasks = !field ? all : all.filter((x) => x.assigneeId === me?.id || (can('seeCrew') && jobsList.some((j) => j.id === x.jobId && !!me && j.memberIds.includes(me.id))));
  const [view, setView] = useState<'board' | 'list'>('board');
  const [job, setJob] = useState('');
  const [who, setWho] = useState('');
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const move = useAction(api.tasks.update);
  const t = today();

  const rows = tasks.filter((x) => (!job || x.jobId === job) && (!who || x.assigneeId === who));
  const openTask = params.get('task');
  const formOpen = params.get('new') === '1' || !!openTask;

  const Card_ = ({ id }: { id: string }) => {
    const x = tasks.find((y) => y.id === id)!;
    const m = L.member(x.assigneeId);
    const late = x.status !== 'Done' && x.dueDate < t;
    return (
      <div className="tcard" draggable onDragStart={(e) => { e.dataTransfer.setData('text/plain', id); e.dataTransfer.effectAllowed = 'move'; setDragging(id); }} onDragEnd={() => { setDragging(null); setOver(null); }} onClick={() => setParams({ task: id })}>
        <div className="t">{x.title}</div>
        <div className="muted small">{L.job(x.jobId)?.name}</div>
        <div className="row mt8" style={{ gap: 8 }}>
          <span className="small row" style={{ gap: 3, color: late ? 'var(--danger)' : 'var(--text-3)' }}><CalendarDays size={12} />{fmtShort(x.dueDate)}</span>
          <span className="small muted row" style={{ gap: 3 }}><Clock size={12} />{x.plannedHours}h</span>
          {x.checklist.length > 0 && <span className="small muted row" style={{ gap: 3 }}><ListChecks size={12} />{x.checklist.filter((c) => c.done).length}/{x.checklist.length}</span>}
          <span className="ml-auto">{m ? <Avatar name={m.name} /> : <span className="muted small">Unassigned</span>}</span>
        </div>
      </div>
    );
  };

  return (
    <div className="page">
      <PageHeader title="Tasks" sub="Drag cards between columns to update status. The crew sees changes instantly in the app."
        actions={can('manageTasks') && <button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />Add task</button>} />
      <div className="row wrap mb16" style={{ marginBottom: 16 }}>
        <Seg options={[{ key: 'board', label: 'Board' }, { key: 'list', label: 'List' }]} value={view} onChange={setView} />
        <select className="select" style={{ width: 220 }} value={job} onChange={(e) => setJob(e.target.value)} aria-label="Filter by job"><option value="">All jobs</option>{L.jobs.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}</select>
        <select className="select" style={{ width: 200 }} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Filter by person"><option value="">Everyone</option>{L.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
        <span className="muted small ml-auto">{rows.length} task{rows.length === 1 ? '' : 's'}</span>
      </div>
      {!tasks.length ? (
        <Card><Empty icon={<ListChecks />} title="No tasks yet" action={<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}>Add a task</button>}>Tasks are created on a job and handed to the crew.</Empty></Card>
      ) : view === 'board' ? (
        <div className="board">
          {COLS.map((c) => {
            const list = rows.filter((x) => x.status === c);
            return (
              <div key={c} className={`col ${over === c && dragging ? 'drop' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setOver(c); }}
                onDrop={() => { const x = tasks.find((y) => y.id === dragging); if (x && x.status !== c) { if (c === 'Done' && !can('completeTask')) toast.error('Your foreman closes out tasks.'); else move.run(x.id, { status: c }); } setDragging(null); setOver(null); }}>
                <div className="col-head"><Badge>{c}</Badge><span className="muted">{list.length}</span></div>
                {list.map((x) => <Card_ key={x.id} id={x.id} />)}
                {!list.length && <div className="muted small" style={{ padding: 10, textAlign: 'center' }}>Drop tasks here</div>}
              </div>
            );
          })}
        </div>
      ) : (
        <Card pad={false}>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Task</th><th>Job</th><th>Assigned</th><th>Start</th><th>Due</th><th className="num">Planned</th><th>Status</th></tr></thead>
            <tbody>{[...rows].sort((a, b) => a.dueDate.localeCompare(b.dueDate)).map((x) => (
              <tr key={x.id} className="click" onClick={() => setParams({ task: x.id })}>
                <td><b>{x.title}</b></td><td>{L.job(x.jobId)?.name}</td><td>{L.member(x.assigneeId)?.name ?? '—'}</td>
                <td>{fmtShort(x.startDate)}</td><td style={{ color: x.status !== 'Done' && x.dueDate < t ? 'var(--danger)' : undefined }}>{fmtShort(x.dueDate)}</td>
                <td className="num">{x.plannedHours}h</td><td><Badge>{x.status}</Badge></td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      )}
      <TaskForm open={formOpen} onClose={() => setParams({})} task={tasks.find((x) => x.id === openTask)} jobId={params.get('job') ?? undefined} />
    </div>
  );
}
