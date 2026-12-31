import { Suspense, lazy, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { isDemoTakeoff } from '@/api/demoTakeoff';
import { useQueryClient } from '@tanstack/react-query';
import {
  LayoutDashboard, Building2, FolderKanban, ScanLine, Calculator, HardHat, ListChecks, CalendarDays, Smartphone,
  FileDiff, Clock, Receipt, Package, Users, Settings as SettingsIcon, User as UserIcon, Menu as MenuIcon, Search, Plus, Moon, Sun, LogOut,
  ShoppingCart, Eye, Lock, Sparkles, Radio, FolderOpen,
  Wrench, HelpCircle,
} from 'lucide-react';
import logo from '@/assets/breeze-logo.png';
import api from '@/api';
import { useAccount, useList } from '@/api/hooks';
import { Avatar, Empty, Menu, Spinner } from '@/components/ui';
import { OFFICE_ONLY, setViewAs, useRole } from '@/lib/role';
import type { Role } from '@/api/types';
import { daysBetween, today } from '@/lib/format';
import { PLANS } from '@/api/calc';
import { getTheme, setTheme, type Theme } from '@/lib/theme';
import CommandPalette from './CommandPalette';
import CrewAlerts from './CrewAlerts';
import NotificationCenter from './NotificationCenter';
import { useBreezyDots } from '@/components/breezy/dots';

// Loaded after the page so the 3D guide never slows down the first paint.
const BreezyDock = lazy(() => import('@/components/breezy/BreezyDock'));
// First-run setup for new companies; loaded on its own so everyone else never downloads it.
const OnboardingWizard = lazy(() => import('@/components/onboarding/OnboardingWizard'));

// The search shortcut (Cmd/Ctrl+K) shows the key that's actually on the user's keyboard.
const SHORTCUT_KBD = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';

export default function AppLayout() {
  const { data: account } = useAccount();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [theme, setT] = useState<Theme>(getTheme());
  const loc = useLocation();
  const nav = useNavigate();
  const dots = useBreezyDots();
  const qc = useQueryClient();
  const time = useList('timeEntries').data;
  const cos = useList('changeOrders').data;
  const tos = useList('takeoffs', { refetchInterval: 3000 }).data;
  const pos = useList('purchaseOrders').data;
  const svc = useList('serviceCalls').data;
  const rfis = useList('fieldQuestions').data;
  const { role, real, field, previewing, me, canPreview, can } = useRole();
  // Mount the first-run setup while it is due, and keep it mounted so its last screen stays up after it is marked done.
  const [setup, setSetup] = useState(false);
  useEffect(() => { if (account?.onboardedAt === null) setSetup(true); }, [account?.onboardedAt]);

  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); }
    };
    document.addEventListener('keydown', h);
    return () => document.removeEventListener('keydown', h);
  }, []);

  const pendingTime = time.filter((t) => t.status === 'Submitted').length;
  const pendingCO = cos.filter((c) => c.status === 'Submitted').length;
  const reviewTO = tos.filter((t) => t.status === 'Ready for review' && !isDemoTakeoff(t.id)).length;

  const groups: { label?: string; links: { to: string; label: string; icon: JSX.Element; count?: number; end?: boolean }[] }[] = [
    { links: [{ to: '/', label: 'Dashboard', icon: <LayoutDashboard size={18} />, end: true }] },
    { label: 'Preconstruction', links: [
      { to: '/clients', label: 'Clients', icon: <Building2 size={18} /> },
      { to: '/projects', label: 'Projects', icon: <FolderKanban size={18} /> },
      { to: '/takeoffs', label: 'AI Takeoff', icon: <ScanLine size={18} />, count: reviewTO },
      { to: '/estimates', label: 'Estimates', icon: <Calculator size={18} /> },
    ] },
    { label: 'Field operations', links: [
      { to: '/jobs', label: 'Jobs', icon: <HardHat size={18} /> },
      { to: '/tasks', label: 'Tasks', icon: <ListChecks size={18} /> },
      { to: '/schedule', label: 'Schedule', icon: <CalendarDays size={18} /> },
      { to: '/field', label: field ? 'Field App' : 'Crew on Site', icon: field ? <Smartphone size={18} /> : <Radio size={18} /> },
      { to: '/change-orders', label: 'Change orders', icon: <FileDiff size={18} />, count: pendingCO },
      { to: '/time', label: 'Time', icon: <Clock size={18} />, count: pendingTime },
      { to: '/service', label: 'Service calls', icon: <Wrench size={18} />, count: field ? undefined : svc.filter((c) => c.status === 'Done').length },
      { to: '/questions', label: 'Field questions', icon: <HelpCircle size={18} />, count: rfis.filter((q) => q.status === 'Open').length },
    ] },
    { label: 'Finance', links: [
      { to: '/billing', label: 'Billing', icon: <Receipt size={18} /> },
      { to: '/purchasing', label: 'Purchasing', icon: <ShoppingCart size={18} />, count: pos.filter((p) => p.status === 'Draft').length },
    ] },
    { label: 'Resources', links: [
      { to: '/documents', label: 'Documents', icon: <FolderOpen size={18} /> },
      { to: '/commodities', label: 'Price list', icon: <Package size={18} /> },
    ] },
    { label: 'Company', links: [
      { to: '/team', label: 'Team', icon: <Users size={18} /> },
      { to: '/settings', label: 'Settings', icon: <SettingsIcon size={18} /> },
    ] },
  ];

  // Field roles see the work, not the money: no preconstruction, finance, price list or company settings.
  const visible = field
    ? groups.map((g) => ({ ...g, links: g.links.filter((l) => l.to === '/' || !OFFICE_ONLY.some((o) => l.to.startsWith(o))) })).filter((g) => g.links.length)
    : groups;
  const blocked = field && (OFFICE_ONLY.some((o) => loc.pathname === o || loc.pathname.startsWith(o + '/')) || (loc.pathname === '/tm/new' && !can('writeTM')));
  const sub = account?.subscription;
  const trialLeft = sub?.status === 'trialing' && sub.trialEndsAt ? Math.max(0, daysBetween(today(), sub.trialEndsAt)) : null;
  const PREVIEW_ROLES: Role[] = ['Project Manager', 'Estimator', 'Foreman', 'Journeyman', 'Apprentice'];

  const toggleTheme = () => { const t = theme === 'light' ? 'dark' : 'light'; setTheme(t); setT(t); };
  const logout = async () => { await api.auth.logout(); qc.clear(); nav('/login'); };

  if (!account) return null;
  return (
    <div className="app">
      <aside className={`sidebar ${open ? 'open' : ''}`}>
        <div className="brand"><img src={logo} alt="Breeze.Ai" /></div>
        <div className="company">
          <span className="avatar" style={{ background: '#1d4ed8' }}>{account.company.name.slice(0, 2).toUpperCase()}</span>
          <div style={{ minWidth: 0 }}>
            <b className="truncate">{account.company.name}</b>
            <small>{PLANS[account.subscription.plan].name} · {account.subscription.seats} seats</small>
          </div>
        </div>
        <nav>
          {visible.map((g, i) => (
            <div className="nav-group" key={i} data-group={g.label ?? 'Dashboard'}>
              {g.label && <span>{g.label}</span>}
              {g.links.map((l) => (
                <NavLink key={l.to} to={l.to} end={l.end} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                  {l.icon}{l.label}{!!l.count && <span className="count">{l.count}</span>}{dots.includes(l.to) && <i className="breezy-navdot" aria-label="Breezy has something here" />}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="foot small" style={{ color: 'var(--sidebar-muted)' }}>Breeze.Ai · Smarter Software. Stronger Projects.</div>
      </aside>
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost btn-icon menu-btn" onClick={() => setOpen(true)} aria-label="Open menu"><MenuIcon size={20} /></button>
          <div className="search" onClick={() => setPalette(true)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPalette(true); } }} role="button" tabIndex={0} aria-label="Search jobs, clients, estimates…">
            <Search size={16} /><span className="lbl">Search jobs, clients, estimates…</span><kbd>{SHORTCUT_KBD}</kbd>
          </div>
          <div className="spacer" />
          {field ? <Menu trigger={<button className="btn btn-primary btn-sm" aria-label="New"><Plus size={16} /><span className="hide-sm">New</span></button>}>
            <button onClick={() => nav('/time?new=1')}><Clock size={16} />Time entry</button>
            {can('writeTM') && <button onClick={() => nav('/tm/new')}><FileDiff size={16} />T&amp;M ticket</button>}
            {can('dailyReport') && <button onClick={() => nav('/field?tab=report')}><Smartphone size={16} />Daily report</button>}
          </Menu> : <Menu trigger={<button className="btn btn-primary btn-sm" aria-label="New"><Plus size={16} /><span className="hide-sm">New</span></button>}>
            <button onClick={() => nav('/takeoffs?new=1')}><ScanLine size={16} />AI takeoff</button>
            <button onClick={() => nav('/estimates?new=1')}><Calculator size={16} />Estimate</button>
            <button onClick={() => nav('/jobs/new')}><HardHat size={16} />Job</button>
            <button onClick={() => nav('/tasks?new=1')}><ListChecks size={16} />Task</button>
            <button onClick={() => nav('/change-orders/new')}><FileDiff size={16} />Change order</button>
            <button onClick={() => nav('/time?new=1')}><Clock size={16} />Time entry</button>
            <button onClick={() => nav('/billing/new')}><Receipt size={16} />Invoice</button>
            <button onClick={() => nav('/purchasing/new')}><ShoppingCart size={16} />Purchase order</button>
            <div className="sep" />
            <button onClick={() => nav('/clients?new=1')}><Building2 size={16} />Client</button>
            <button onClick={() => nav('/projects?new=1')}><FolderKanban size={16} />Project</button>
          </Menu>}
          <NotificationCenter />
          {!field && <CrewAlerts />}
          <button className="btn btn-ghost btn-sm theme-toggle" onClick={toggleTheme} aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'} title={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}>
            {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}<span className="hide-sm">{theme === 'light' ? 'Dark' : 'Light'}</span>
          </button>
          <Menu trigger={<button className="btn btn-ghost" style={{ padding: '0 4px' }} aria-label="Account"><Avatar name={account.user.name} /></button>}>
            <div style={{ padding: '8px 10px' }}>
              <b>{account.user.name}</b>
              <div className="muted small">{account.user.email} · {real}</div>
            </div>
            {canPreview && <>
              <div className="sep" />
              <div className="muted small" style={{ padding: '4px 10px' }}>Preview the app as</div>
              {PREVIEW_ROLES.map((r) => <button key={r} onClick={() => { setViewAs(r); nav('/'); }}><Eye size={16} />{r}{role === r ? ' ✓' : ''}</button>)}
              {previewing && <button onClick={() => setViewAs(null)}><Eye size={16} />Back to my view</button>}
            </>}
            <div className="sep" />
            <button onClick={() => nav(field ? '/profile' : '/settings?tab=profile')}><UserIcon size={16} />My profile</button>
            {!field && <button onClick={() => nav('/settings')}><SettingsIcon size={16} />Settings</button>}
            <button onClick={logout} className="danger"><LogOut size={16} />Sign out</button>
          </Menu>
        </header>
        {previewing && <div className="role-banner"><Eye size={15} />Previewing the {role} view{me ? ` as ${me.name}` : ''}.{field ? ' Prices, costs and billing are hidden.' : ''}<button className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setViewAs(null)}>Back to {real} view</button></div>}
        {trialLeft !== null && !field && <div className="trial-banner"><Sparkles size={15} />Free trial: {trialLeft} day{trialLeft === 1 ? '' : 's'} left on {PLANS[sub!.plan].name}.<button className="btn btn-primary btn-sm" style={{ marginLeft: 'auto' }} onClick={() => nav('/settings?tab=subscription')}>Add a card</button></div>}
        <AppErrorBoundary inline resetKey={loc.pathname}><Suspense fallback={<div className="page"><Spinner /></div>}>{blocked
          ? <div className="page"><Empty icon={<Lock />} title="Not available in the field view" action={<button className="btn btn-secondary" onClick={() => nav('/')}>Go to my day</button>}>Your role doesn't have access to this. Ask your foreman or the office.</Empty></div>
          : <Outlet />}</Suspense></AppErrorBoundary>
      </div>
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      <Suspense fallback={null}><BreezyDock /></Suspense>
      {!field && setup && <Suspense fallback={null}><OnboardingWizard /></Suspense>}
    </div>
  );
}
