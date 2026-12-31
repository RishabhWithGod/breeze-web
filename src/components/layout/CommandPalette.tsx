import { useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Building2, FolderKanban, HardHat, Calculator, Receipt, FileDiff, User, ArrowRight, ListChecks } from 'lucide-react';
import { useList } from '@/api/hooks';

interface Hit { group: string; label: string; detail?: string; to: string; icon: ReactNode }

const PAGES: [string, string][] = [
  ['Dashboard', '/'], ['Clients', '/clients'], ['Projects', '/projects'], ['AI Takeoff', '/takeoffs'], ['Estimates', '/estimates'],
  ['Jobs', '/jobs'], ['Tasks', '/tasks'], ['Schedule', '/schedule'], ['Crew on Site', '/field'], ['Field App', '/field'], ['Change orders', '/change-orders'], ['Service calls', '/service'], ['Field questions', '/questions'], ['RFIs', '/questions'], ['Payroll export', '/time/payroll'], ['Reconcile with QuickBooks', '/billing/reconcile'],
  ['Time', '/time'], ['Billing', '/billing'], ['Price list', '/commodities'], ['Electrical tools', '/tools'], ['Team', '/team'],
  ['Settings', '/settings'], ['Conduit fill calculator', '/tools/conduit'], ['Voltage drop calculator', '/tools/voltage'],
  ['Panel schedule & circuit colors', '/tools/circuit'], ['Measurement converter', '/tools/measure'],
];

export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const nav = useNavigate();
  const clients = useList('clients').data;
  const projects = useList('projects').data;
  const jobs = useList('jobs').data;
  const estimates = useList('estimates').data;
  const invoices = useList('invoices').data;
  const cos = useList('changeOrders').data;
  const members = useList('members').data;
  const tasks = useList('tasks').data;

  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    const m = (...t: string[]) => !s || t.some((x) => x.toLowerCase().includes(s));
    const out: Hit[] = [];
    PAGES.filter(([l]) => m(l)).slice(0, s ? 6 : 8).forEach(([label, to]) => out.push({ group: 'Go to', label, to, icon: <ArrowRight size={16} /> }));
    if (s) {
      jobs.filter((j) => m(j.name, j.number, j.siteAddress)).forEach((j) => out.push({ group: 'Jobs', label: j.name, detail: j.number, to: `/jobs/${j.id}`, icon: <HardHat size={16} /> }));
      clients.filter((c) => m(c.name, c.contactName)).forEach((c) => out.push({ group: 'Clients', label: c.name, detail: c.contactName, to: `/clients/${c.id}`, icon: <Building2 size={16} /> }));
      projects.filter((p) => m(p.name, p.address)).forEach((p) => out.push({ group: 'Projects', label: p.name, detail: p.address, to: `/projects/${p.id}`, icon: <FolderKanban size={16} /> }));
      estimates.filter((e) => m(e.number, e.title)).forEach((e) => out.push({ group: 'Estimates', label: e.number, detail: e.title, to: `/estimates/${e.id}`, icon: <Calculator size={16} /> }));
      cos.filter((c) => m(c.number, c.title)).forEach((c) => out.push({ group: 'Change orders', label: c.number, detail: c.title, to: `/change-orders/${c.id}`, icon: <FileDiff size={16} /> }));
      invoices.filter((i) => m(i.number)).forEach((i) => out.push({ group: 'Invoices', label: i.number, to: `/billing/${i.id}`, icon: <Receipt size={16} /> }));
      tasks.filter((t) => m(t.title)).slice(0, 5).forEach((t) => out.push({ group: 'Tasks', label: t.title, to: `/tasks?task=${t.id}`, icon: <ListChecks size={16} /> }));
      members.filter((x) => m(x.name, x.email, x.role)).forEach((x) => out.push({ group: 'Team', label: x.name, detail: x.role, to: '/team', icon: <User size={16} /> }));
    }
    return out.slice(0, 30);
  }, [q, jobs, clients, projects, estimates, cos, invoices, tasks, members]);

  const go = (h?: Hit) => { if (h) { nav(h.to); onClose(); } };
  let lastGroup = '';
  return createPortal(
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal palette">
        <input
          autoFocus
          placeholder="Search or jump to…"
          value={q}
          onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, hits.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
            if (e.key === 'Enter') go(hits[sel]);
          }}
        />
        <div className="res">
          {!hits.length && <div className="empty small">No results for “{q}”</div>}
          {hits.map((h, i) => {
            const header = h.group !== lastGroup ? <div className="grp">{h.group}</div> : null;
            lastGroup = h.group;
            return (
              <div key={i}>
                {header}
                <button className={i === sel ? 'on' : ''} onMouseEnter={() => setSel(i)} onClick={() => go(h)}>
                  <span className="muted">{h.icon}</span>
                  <span className="truncate">{h.label}</span>
                  {h.detail && <span className="kind truncate" style={{ maxWidth: 220 }}>{h.detail}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
