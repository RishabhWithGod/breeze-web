import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { isDemoTakeoff } from '@/api/demoTakeoff';
import { Minus, X, Send, Mic, BellOff, Bell, Image as ImageIcon, Box, ChevronDown, ChevronUp, MousePointerClick } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '@/api';
import { useList } from '@/api/hooks';
import { quickApprovable, timeSplit } from '@/api/calc';
import { useRole } from '@/lib/role';
import { today } from '@/lib/format';
import { STATES, BreezyBot, webglAvailable, type BreezyState } from './bot';
import { PAGES, pageFor, type Chip } from './guide';
import { amberItems, calcAnswer, coFollowUp, jobWarnings, missingTime, parseChangeOrder, reminderText, staleChangeOrders, stalePrices } from './actions';
import { setBreezyDots } from './dots';
import { HOW_TO, MENU, WALKS, findTarget, matchWalk, onStepPage, type Walk } from './walks';
import logo from '@/assets/breeze-logo.png';
import './breezy.css';

type Prefs = { hidden: boolean; seen: Record<string, true>; muted: Record<string, true>; still: boolean; learned: Record<string, number> };
const KEY = 'breeze.breezy';
/** The guide's earlier name; read once so saved settings carry over. */
const OLD_KEY = 'breeze.sparky';
function loadPrefs(): Prefs {
  try { const v = JSON.parse(localStorage.getItem(KEY) || localStorage.getItem(OLD_KEY) || ''); return { hidden: !!v.hidden, seen: v.seen ?? {}, muted: v.muted ?? {}, still: !!v.still, learned: v.learned ?? {} }; } catch { return { hidden: false, seen: {}, muted: {}, still: false, learned: {} }; }
}
function savePrefs(p: Prefs) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* storage blocked */ } }

/** Something Breezy does for you, only after you say yes in the bubble. */
type Act = { kind: 'act'; label: string; confirm: string; yes: string; keywords?: string; run: () => Promise<{ say: string; to?: string }> };
type WalkChip = { kind: 'walk'; label: string; walk: Walk; keywords?: string };
type DockChip = Chip | Act | WalkChip;
type Alert = { page: string; text: string; chips: DockChip[] };
type Mode = { kind: 'chips' } | { kind: 'confirm'; act: Act };
/** The speech callout Breezy shows outside the chat box, beside whatever he's pointing at. */
type Callout = { text: string; kind: 'click' | 'next' | 'done' | 'hint' | 'info' | 'lost'; step?: [number, number]; foot?: string; walk?: Walk };
/** Chips shown before "All topics". */
const TOP = 4;

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const STOP = new Set('what how why when which who where can could should would will the for and you with does are this that have has from into your about there their them they does did was were get got need want'.split(' '));
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Breezy, the 3D guide docked in the corner of every portal page. */
export default function BreezyDock() {
  const loc = useLocation();
  const nav = useNavigate();
  const { field } = useRole();
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [open, setOpen] = useState(false);
  const [say, setSay] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'chips' });
  const [spot, setSpot] = useState<string | null>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  // His state, for the caption beside him that says what it means and what to do.
  const [botState, setBotState] = useState<BreezyState>('idle');
  const [hover, setHover] = useState(false);
  const [justArrived, setJustArrived] = useState(true);
  // Guided walkthrough in progress, and the callout he shows outside the chat.
  const [walk, setWalk] = useState<{ w: Walk; i: number } | null>(null);
  const walkRef = useRef(walk); walkRef.current = walk;
  const walkEl = useRef<HTMLElement | null>(null);
  const tagSeq = useRef(0);
  const [callout, setCallout] = useState<Callout | null>(null);
  const calloutRef = useRef<HTMLDivElement>(null);
  const calloutTimer = useRef(0);
  const pendingCallout = useRef<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const offset = useRef({ x: 0, y: 0 });
  const flying = useRef(false);
  const flyTimer = useRef(0);
  const openRef = useRef(false); openRef.current = open;
  const spotRef = useRef<string | null>(null);
  const restRef = useRef<BreezyState>('idle');
  const botRef = useRef<BreezyBot | null>(null);
  const timers = useRef<number[]>([]);
  const pending = useRef<string | null>(null);
  const [gl] = useState(webglAvailable);
  const [ai, setAi] = useState(false);
  const aiOff = useRef(false);
  const qc = useQueryClient();

  const page = pageFor(loc.pathname);
  const pages = useMemo(() => PAGES.filter((p) => !(field && p.officeOnly)), [field]);
  const walks = useMemo(() => WALKS.filter((w) => !(field && w.officeOnly)), [field]);

  // Things worth flagging, from data the portal already loads.
  const takeoffs = useList('takeoffs').data;
  const invoices = useList('invoices').data;
  const cos = useList('changeOrders').data;
  const time = useList('timeEntries').data;
  const tasks = useList('tasks').data;
  const payApps = useList('payApps').data;
  const jobs = useList('jobs').data;
  // Job costs and pricing are office-only, so field roles never load the snapshot here.
  const db = useQuery({ queryKey: ['snapshot'], queryFn: api.snapshot, enabled: !field }).data;
  const done = (msg: string) => { qc.invalidateQueries(); return msg; };
  const alerts = useMemo<Alert[]>(() => {
    const out: Alert[] = [];
    const d = today();
    const review = takeoffs.filter((t) => t.status === 'Ready for review' && !isDemoTakeoff(t.id));
    const late = invoices.filter((i) => i.status === 'Sent' && i.dueDate < d);
    const pendingCO = cos.filter((c) => c.status === 'Submitted');
    // A timecard with an open change request waits for that decision on the Approvals tab, so a quick approve skips it.
    const pendingTime = quickApprovable(time);
    const overdue = tasks.filter((t) => t.status !== 'Done' && t.dueDate && t.dueDate < d);
    if (!field && review.length) out.push({ page: 'takeoffs', text: `${plural(review.length, 'takeoff')} ${review.length === 1 ? 'is' : 'are'} ready for you to review.`,
      chips: [{ kind: 'go', label: 'Review the takeoff', to: `/takeoffs/${review[0].id}`, say: `Opening ${review[0].fileName}. Start with the amber items; those are the ones the AI is least sure about.` }] });
    if (!field && late.length) out.push({ page: 'billing', text: `${plural(late.length, 'invoice')} ${late.length === 1 ? 'is' : 'are'} past due. #${late[0].number} is the oldest.`,
      chips: [{ kind: 'go', label: `Open invoice #${late[0].number}`, to: `/billing/${late[0].id}`, say: 'Here it is. A friendly reminder usually does it.' },
        ...(db ? [{ kind: 'act' as const, label: `Draft a reminder for #${late[0].number}`, keywords: 'payment reminder email past due late collect', yes: 'Copy reminder',
          confirm: reminderText(db, late[0]),
          run: async () => { await navigator.clipboard?.writeText(reminderText(db, late[0])); return { say: 'Copied. Paste it into an email to your client. I didn’t send anything.' }; } }] : [])] });
    if (!field && pendingCO.length) out.push({ page: 'changeorders', text: `${plural(pendingCO.length, 'change order')} waiting on approval.`,
      chips: [{ kind: 'go', label: 'See change orders', to: '/change-orders', say: 'Here they are. Attaching the RFI or photos helps them get approved.' }] });
    if (!field && pendingTime.length) out.push({ page: 'time', text: `${plural(pendingTime.length, 'timecard')} ready to approve.`,
      chips: [{ kind: 'act', label: `Approve ${plural(pendingTime.length, 'timecard')}`, keywords: 'approve timecards time hours', yes: 'Approve them',
        confirm: `Approve ${plural(pendingTime.length, 'submitted timecard')} (${(pendingTime.reduce((a, t) => a + timeSplit(t).total, 0) / 60).toFixed(1)} h)? The hours go into job cost right away.`,
        run: async () => { await api.time.setStatus(pendingTime.map((t) => t.id), 'Approved'); return { say: done(`Done. ${plural(pendingTime.length, 'timecard')} approved and posted to job cost.`) }; } },
        { kind: 'go', label: 'Review them first', to: '/time', say: 'Here. Approved hours go straight into job cost.' }] });
    if (overdue.length) out.push({ page: 'tasks', text: `${plural(overdue.length, 'task')} overdue: ${overdue[0].title}.`,
      chips: [{ kind: 'go', label: 'See overdue tasks', to: '/tasks', say: 'Here’s the list.' }] });
    if (!field) {
      // Pay app jobs with nothing drafted for this month yet.
      const month = d.slice(0, 7);
      const due = jobs.filter((j) => j.billing === 'payapp' && j.sov?.length && j.status === 'In Progress'
        && !payApps.some((p) => p.jobId === j.id && (p.status === 'Draft' || p.periodTo.slice(0, 7) === month)));
      if (due.length) {
        const j = due[0];
        out.push({ page: 'billing', text: `Job ${j.number} has no pay application for this month yet.`,
          chips: [{ kind: 'act', label: `Draft pay app for ${j.number}`, keywords: 'pay app application billing aia g702 draft', yes: 'Draft it',
            confirm: `Draft this month’s pay application for ${j.name}? It starts from the schedule of values as a draft. Nothing goes to the GC until you submit it.`,
            run: async () => { const p = await api.payApps.create(j.id); return { say: done('Drafted. Fill in this period’s work on each line, then submit.'), to: `/billing/payapps/${p.id}` }; } }] });
      }
      for (const w of db ? jobWarnings(db) : []) out.push({ page: w.page, text: w.text, chips: [{ kind: 'go', label: w.label, to: w.to, say: w.say }] });
      if (db) {
        const sp = stalePrices(db)[0];
        if (sp) out.push({ page: 'estimates', text: `${sp.est.number} has ${plural(sp.changed, 'line')} priced differently from today’s price list.`,
          chips: [{ kind: 'act', label: `Update ${sp.est.number} prices`, keywords: 'price list update material prices estimate', yes: 'Update prices',
            confirm: `Update ${plural(sp.changed, 'line')} on ${sp.est.number} to today’s price list? Only material prices change; quantities and labor stay as they are.`,
            run: async () => { await api.estimates.update(sp.est.id, { lines: sp.lines }); return { say: done(`Done. ${sp.est.number} now uses today’s prices.`), to: `/estimates/${sp.est.id}` }; } }] });
        const sc = staleChangeOrders(db)[0];
        if (sc) out.push({ page: 'changeorders', text: `${sc.co.number} has been waiting on the client for ${sc.days} days.`,
          chips: [{ kind: 'act', label: `Draft a follow-up for ${sc.co.number}`, keywords: 'follow up change order client approval waiting reminder', yes: 'Copy follow-up',
            confirm: coFollowUp(db, sc.co, sc.days),
            run: async () => { await navigator.clipboard?.writeText(coFollowUp(db, sc.co, sc.days)); return { say: 'Copied. Paste it into an email to the GC. I didn’t send anything.' }; } }] });
        const mt = missingTime(db);
        if (mt) out.push({ page: 'time', text: `No time logged on ${mt.day} for ${mt.names.slice(0, 3).join(', ')}${mt.names.length > 3 ? ` and ${mt.names.length - 3} more` : ''}.`,
          chips: [{ kind: 'go', label: 'Open timecards', to: '/time', say: 'Here. A quick text to the crew usually fills the gap; they can log it from the Field app.' }] });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeoffs, invoices, cos, time, tasks, payApps, jobs, db, field]);
  const live = alerts.filter((a) => !prefs.muted[a.page]);
  const pageAlerts = prefs.muted[page.key] ? [] : page.key === 'dashboard' ? live : live.filter((a) => a.page === page.key);
  // Yellow dots on the menu links for pages with something waiting.
  useEffect(() => { setBreezyDots(prefs.hidden ? [] : [...new Set(live.map((a) => pathFor(a.page)))]); }, [live.map((a) => a.page).join(), prefs.hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setBreezyDots([]), []);
  // On a takeoff under review, explain the amber items.
  const takeoffId = loc.pathname.match(/^\/takeoffs\/([^/]+)/)?.[1];
  const openTakeoff = takeoffId ? takeoffs.find((t) => t.id === takeoffId && t.status === 'Ready for review') : undefined;
  const fresh = !prefs.seen[page.key];
  // Alerts load after the page: keep his resting face in step with them.
  useEffect(() => {
    const next: BreezyState = pageAlerts.length ? 'alert' : 'idle';
    if (restRef.current === next) return;
    restRef.current = next;
    if (botState === 'idle' || botState === 'alert') botRef.current?.setState(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageAlerts.length]);

  const later = (fn: () => void, ms: number) => { timers.current.push(window.setTimeout(fn, ms)); };
  const clearTimers = () => { timers.current.forEach(clearTimeout); timers.current = []; };
  const setBot = (s: BreezyState) => botRef.current?.setState(s);

  // Typewriter reply; Breezy "talks" while it types.
  const speak = useCallback((text: string, after: BreezyState = 'idle') => {
    clearTimers(); setSay(''); setBot('speak');
    if (reducedMotion()) { setSay(text); later(() => setBot(after), 600); return; }
    let i = 0;
    const tick = () => { i += 2; setSay(text.slice(0, i)); if (i < text.length) later(tick, 16); else later(() => setBot(after), 700); };
    tick();
  }, []);

  /** Fly the character to a screen point (top-left of where he should land), or home with null. */
  const flyTo = useCallback((pt: { x: number; y: number } | null, after?: () => void) => {
    const el = btnRef.current; if (!el) return;
    const r = el.getBoundingClientRect();
    const home = { x: r.left - offset.current.x, y: r.top - offset.current.y };
    const next = pt ? { x: pt.x - home.x, y: pt.y - home.y } : { x: 0, y: 0 };
    const dx = next.x - offset.current.x, dy = next.y - offset.current.y, dist = Math.hypot(dx, dy);
    if (dist < 4) { after?.(); return; }
    const instant = reducedMotion();
    const dur = instant ? 0 : Math.min(1.5, 0.55 + dist / 1300);
    el.style.transition = instant ? 'none' : `transform ${dur}s cubic-bezier(.45,.05,.3,1)`;
    el.style.transform = next.x || next.y ? `translate(${next.x}px, ${next.y}px)` : '';
    offset.current = next;
    flying.current = !instant;
    if (!instant) botRef.current?.setFlying(true, Math.abs(dx) > 30 ? Math.sign(dx) : 0);
    clearTimeout(flyTimer.current);
    flyTimer.current = window.setTimeout(() => { flying.current = false; botRef.current?.setFlying(false); after?.(); }, dur * 1000 + 30);
  }, []);

  /** Where to land next to an element: beside it, or under it when there's no room at the sides. */
  const landBy = (r: DOMRect) => {
    const el = btnRef.current; if (!el) return null;
    const W = el.offsetWidth, H = el.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    let x = r.left - W - 10, y = r.top + r.height / 2 - H * 0.45;
    if (x < 8) x = r.right + 10;
    if (x + W > vw - 8) { x = Math.min(vw - W - 8, Math.max(8, r.left + r.width / 2 - W / 2)); y = r.bottom + 10; }
    return { x, y: Math.min(vh - H - 8, Math.max(8, y)) };
  };

  // 3D character, and everything that makes him feel alive.
  useEffect(() => {
    if (!gl || prefs.still || prefs.hidden || !canvasRef.current) return;
    let bot: BreezyBot | null = null;
    try { bot = new BreezyBot(canvasRef.current, { logoUrl: logo, dist: 6.7, camY: 0.45, lookY: 0.35, reduceMotion: reducedMotion(), onState: setBotState }); } catch { return; }
    botRef.current = bot;
    const b = bot;
    b.setState(restRef.current);
    const timers: number[] = [];
    const later2 = (fn: () => void, ms: number) => timers.push(window.setTimeout(fn, ms));
    let lastInput = Date.now();
    let lastReact = 0;
    const react = (fn: () => void, gap = 2500) => { const n = Date.now(); if (n - lastReact < gap || b.busy || openRef.current) return; lastReact = n; fn(); };

    // Entrance: the first time in a session he flies in from the edge; otherwise a wave.
    let entered = false;
    try { entered = !!sessionStorage.getItem('breeze.breezy.in'); sessionStorage.setItem('breeze.breezy.in', '1'); } catch { /* storage blocked */ }
    const el = btnRef.current;
    if (!entered && el && !reducedMotion()) {
      el.style.transition = 'none'; el.style.transform = 'translate(180px, -60px)'; offset.current = { x: 180, y: -60 };
      later2(() => flyTo(null, () => b.wave()), 500);
    } else later2(() => b.wave(), 600);

    // Eyes follow the cursor.
    const onMove = (e: PointerEvent) => {
      lastInput = Date.now();
      const r = canvasRef.current?.getBoundingClientRect(); if (!r) return;
      b.glance((e.clientX - (r.left + r.width / 2)) / 600, -(e.clientY - (r.top + r.height * 0.3)) / 600);
    };
    // A nod when you press a main button; a glance toward what you clicked.
    const onDown = (e: PointerEvent) => {
      lastInput = Date.now(); wake();
      const t = e.target as HTMLElement;
      if (t.closest('.breezy, .breezy-spot')) return;
      if (t.closest('.btn-primary')) react(() => b.perform('nod'), 1800);
    };
    // Typing: he leans in and listens.
    // Only fields you type in; a file picker or checkbox isn't something he'd listen to.
    const TYPING = 'textarea, select, input:not([type=file]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=range]):not([type=color])';
    let typingIn: HTMLElement | null = null;
    let typingCheck = 0;
    const stopListening = () => { typingIn = null; clearInterval(typingCheck); if (!openRef.current) b.setState(restRef.current); };
    const onFocus = (e: FocusEvent) => {
      const t = e.target as HTMLElement;
      if (openRef.current || t.closest('.breezy') || !t.matches(TYPING)) return;
      const r = t.getBoundingClientRect(), c = canvasRef.current?.getBoundingClientRect();
      if (c) b.glance((r.left + r.width / 2 - (c.left + c.width / 2)) / 500, -(r.top - c.top) / 500);
      b.setState('listen');
      // A field that disappears (a dialog closing) never sends a blur, so check it's still there.
      typingIn = t; clearInterval(typingCheck);
      typingCheck = window.setInterval(() => { if (!typingIn || !typingIn.isConnected || document.activeElement !== typingIn) stopListening(); }, 1000);
    };
    const onBlur = (e: FocusEvent) => { if (typingIn && e.target === typingIn) stopListening(); };
    const onKey = () => { lastInput = Date.now(); wake(); };
    const onScroll = () => { lastInput = Date.now(); };
    // Asleep after two quiet minutes; a little jump when you come back.
    let asleep = false;
    function wake() { if (!asleep) return; asleep = false; b.setState(restRef.current); b.perform('startle'); }
    const tick = window.setInterval(() => {
      const quiet = Date.now() - lastInput;
      if (!asleep && quiet > 120_000 && !openRef.current) { asleep = true; b.setState('sleep'); b.setAutoIdle(false); return; }
      if (asleep) return;
      b.setAutoIdle(!openRef.current);
      // Now and then, when you're not busy, he flies over to whatever has a yellow dot and points at it.
      if (!openRef.current && !spotRef.current && !walkRef.current && !flying.current && quiet > 8000 && Math.random() < 0.18 && !reducedMotion()) {
        const dot = [...document.querySelectorAll<HTMLElement>('.breezy-navdot')].find((d) => d.offsetParent);
        const link = dot?.closest('a') as HTMLElement | null;
        if (link) {
          const r = link.getBoundingClientRect(), H = btnRef.current?.offsetHeight ?? 150;
          flyTo({ x: r.right + 14, y: Math.min(window.innerHeight - H - 8, Math.max(8, r.top + r.height / 2 - H * 0.45)) }, () => {
            const c = canvasRef.current?.getBoundingClientRect();
            if (c) b.pointAt(r.left + r.width / 2 - (c.left + c.width / 2), -(r.top + r.height / 2 - (c.top + c.height * 0.3)), 2.6);
            later2(() => { if (!spotRef.current) flyTo(null); }, 2800);
          });
        } else b.perform('twirl');
      }
    }, 9000);
    // Toasts: celebrates what you saved, shrugs at errors.
    const toasts = document.querySelector('.toasts');
    const mo = toasts && new MutationObserver((list) => {
      for (const m of list) m.addedNodes.forEach((n) => {
        if (!(n instanceof HTMLElement) || !n.classList.contains('toast')) return;
        if (n.classList.contains('error')) react(() => { b.perform('shrug'); b.setState('alert'); later2(() => b.setState(restRef.current), 2500); }, 1000);
        else react(() => { const m2 = (['celebrate', 'thumbsUp', 'zap'] as const)[Math.floor(Math.random() * 3)]; b.perform(m2); }, 1500);
      });
    });
    if (mo && toasts) mo.observe(toasts, { childList: true });
    // Hover: a quick hello.
    const onEnter = () => react(() => b.perform('wave', 1.3), 8000);
    el?.addEventListener('pointerenter', onEnter);

    window.addEventListener('pointermove', onMove);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      timers.forEach(clearTimeout); clearInterval(tick); clearInterval(typingCheck); mo?.disconnect(); clearTimeout(flyTimer.current);
      el?.removeEventListener('pointerenter', onEnter);
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, { capture: true });
      if (el) { el.style.transition = 'none'; el.style.transform = ''; } offset.current = { x: 0, y: 0 };
      bot?.dispose(); botRef.current = null;
    };
  }, [gl, prefs.still, prefs.hidden, flyTo]);

  // He holds still while you read the bubble, and goes back to his own business when you close it.
  useEffect(() => { botRef.current?.setAutoIdle(!open); }, [open]);

  // New page: reset the bubble to that page's intro, and wave the first time.
  useEffect(() => {
    if (!walkRef.current) setSpot(null);
    setJustArrived(true);
    const arrived = window.setTimeout(() => setJustArrived(false), 6000);
    setMode({ kind: 'chips' }); setAll(false); clearTimers();
    if (pendingCallout.current) { const p = pendingCallout.current; pendingCallout.current = null; later(() => showInfo(p), 450); }
    else if (!walkRef.current && callout?.kind === 'info') setCallout(null);
    if (pending.current) { const p = pending.current; pending.current = null; speak(p); return () => clearTimeout(arrived); }
    setSay(field && page.fieldIntro ? page.fieldIntro : page.intro);
    const a = alerts.filter((x) => page.key === 'dashboard' || x.page === page.key);
    restRef.current = a.length ? 'alert' : 'idle';
    setBot(restRef.current);
    if (!prefs.seen[page.key]) botRef.current?.wave(1.8); else botRef.current?.perform('hop');
    return () => clearTimeout(arrived);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.key]);

  useEffect(() => {
    if (!open) return;
    if (fresh) { const p = { ...prefs, seen: { ...prefs.seen, [page.key]: true as const } }; setPrefs(p); savePrefs(p); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, page.key]);

  // Spotlight follows its target while the page scrolls or resizes, and Breezy flies over to point at it.
  useEffect(() => {
    spotRef.current = spot;
    if (!spot) { setRect(null); botRef.current?.clearPoint(); if (!walkRef.current && (offset.current.x || offset.current.y)) flyTo(null); return; }
    const el = document.querySelector(spot) as HTMLElement | null;
    if (!el) { setRect(null); return; }
    el.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    let raf = 0;
    const loop = () => {
      const r = el.getBoundingClientRect(); setRect(r);
      const b = canvasRef.current?.getBoundingClientRect();
      if (b && !flying.current) botRef.current?.pointAt(r.left + r.width / 2 - (b.left + b.width / 2), -(r.top + r.height / 2 - (b.top + b.height * 0.3)), 1);
      raf = requestAnimationFrame(loop);
    };
    loop();
    // Fly next to it when it's far from his corner (after any scroll settles).
    const go = window.setTimeout(() => {
      const r = el.getBoundingClientRect(), home = btnRef.current?.getBoundingClientRect();
      if (!home || !botRef.current) return;
      const far = Math.hypot(r.left + r.width / 2 - (home.left - offset.current.x + home.width / 2), r.top + r.height / 2 - (home.top - offset.current.y + home.height / 2)) > 200;
      const pt = far ? landBy(r) : null;
      if (pt) flyTo(pt);
    }, 350);
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { if (walkRef.current) endWalk(); else setSpot(null); } };
    document.addEventListener('keydown', esc);
    return () => { clearTimeout(go); cancelAnimationFrame(raf); document.removeEventListener('keydown', esc); botRef.current?.clearPoint(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spot]);

  // ---- Callouts: what he says outside the chat box, next to where he is ----
  const showCallout = (c: Callout | null, hideAfter = 0) => {
    clearTimeout(calloutTimer.current);
    setCallout(c);
    if (c && hideAfter) calloutTimer.current = window.setTimeout(() => setCallout((x) => (x === c ? null : x)), hideAfter);
  };
  const showInfo = (text: string) => { botRef.current?.setState('speak'); later(() => setBot(restRef.current), 1600); showCallout({ text, kind: 'info' }, 8000); };

  // ---- Guided walkthroughs ----
  const startWalk = (w: Walk, force = false) => {
    if (!w.steps.length) { speak('That isn’t on this screen right now.'); return; }
    setOpen(false); setMode({ kind: 'chips' }); clearTimers();
    // Done it twice already: offer the short version, so people learn the way instead of leaning on him.
    if (!force && (prefs.learned[w.id] ?? 0) >= 2) {
      botRef.current?.perform('nod');
      showCallout({ text: `You’ve done this before: ${w.route}.`, kind: 'hint', walk: w });
      return;
    }
    const i = Math.max(0, w.steps.findIndex((st) => onStepPage(st.at, loc.pathname)));
    botRef.current?.perform('thumbsUp');
    setWalk({ w, i });
  };
  const endWalk = () => { walkRef.current = null; setWalk(null); walkEl.current = null; setSpot(null); showCallout(null); };
  const finishWalk = (w: Walk) => {
    const learned = { ...prefs.learned, [w.id]: (prefs.learned[w.id] ?? 0) + 1 };
    update({ ...prefs, learned });
    walkRef.current = null; setWalk(null); walkEl.current = null; setSpot(null);
    botRef.current?.celebrate();
    if (w.done) showCallout({ text: w.done, kind: 'done', foot: w.steps.length > 1 || w.route.includes('→') ? `Next time: ${w.route}` : undefined }, 10000);
    else showCallout(null);
  };
  const stepBy = (d: number) => {
    const cur = walkRef.current; if (!cur) return;
    const i = cur.i + d;
    if (i >= cur.w.steps.length) { finishWalk(cur.w); return; }
    if (i < 0) return;
    const next = { w: cur.w, i };
    walkRef.current = next; setWalk(next);
  };

  // Each step: get to the right page (via the menu, so they learn where it lives), find the target, fly there, say what to do.
  useEffect(() => {
    if (!walk) return;
    const { w } = walk;
    let i = walk.i;
    // If they navigated somewhere a different step belongs, follow them.
    if (!onStepPage(w.steps[i].at, loc.pathname)) {
      const j = w.steps.findIndex((st) => onStepPage(st.at, loc.pathname));
      if (j >= 0 && j !== i) { const next = { w, i: j }; walkRef.current = next; setWalk(next); return; }
    }
    const step = w.steps[i];
    const total = w.steps.length;
    let lost = false;
    const started = Date.now();
    const point = (el: HTMLElement, c: Callout) => {
      if (walkEl.current === el) return;
      walkEl.current = el; lost = false;
      tagSeq.current += 1;
      const id = `${w.id}-${tagSeq.current}`;
      el.setAttribute('data-breezy-walk', id);
      setSpot(`[data-breezy-walk="${id}"]`);
      showCallout(c);
    };
    const mine = walk;
    const resolve = () => {
      // The walk moved on (or ended) since this effect ran; a late poll must not bring back an old step.
      if (walkRef.current !== mine) return;
      if (!onStepPage(step.at, loc.pathname)) {
        const base = step.at.replace(/\/\*$/, '');
        const m = MENU[base];
        const link = findTarget(`.sidebar a.nav-link[href="${base}"]`);
        if (link && m) point(link, { text: `${m.label} is in the menu${m.group ? ` under ${m.group}` : ''}. Click it.`, kind: 'click', step: [i + 1, total] });
        else {
          const menu = findTarget('.menu-btn');
          if (menu) point(menu, { text: 'Open the menu.', kind: 'click', step: [i + 1, total] });
        }
        return;
      }
      const el = findTarget(step.target);
      if (el) { point(el, { text: step.say, kind: step.advance === 'next' ? 'next' : 'click', step: [i + 1, total] }); return; }
      if (Date.now() - started > 3500 && !lost) {
        lost = true; walkEl.current = null; setSpot(null);
        showCallout({ text: 'I can’t see it on this screen. It may need a record first, or it’s further down the page.', kind: 'lost', step: [i + 1, total] });
      }
    };
    walkEl.current = null;
    setCallout(null);
    resolve();
    const poll = window.setInterval(resolve, 300);
    // The user does the clicking. A click on what he's pointing at moves to the next step.
    const onClick = (e: MouseEvent) => {
      const el = walkEl.current;
      if (!el || !el.contains(e.target as Node)) return;
      const onPage = onStepPage(step.at, loc.pathname);
      // Only if the click didn't already move things on (a link that changes page does that by itself).
      const at = walkRef.current;
      if (onPage && step.advance !== 'next') window.setTimeout(() => { if (walkRef.current === at) stepBy(1); }, 120);
    };
    document.addEventListener('click', onClick, true);
    return () => { clearInterval(poll); document.removeEventListener('click', onClick, true); document.querySelectorAll('[data-breezy-walk]').forEach((n) => n.removeAttribute('data-breezy-walk')); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walk, loc.pathname]);

  // Keep the callout beside Breezy, on whichever side doesn't cover what he's pointing at.
  useEffect(() => {
    if (!callout) return;
    let raf = 0;
    const place = () => {
      const box = calloutRef.current, bot = btnRef.current?.getBoundingClientRect();
      if (box && bot) {
        const W = box.offsetWidth, H = box.offsetHeight, vw = window.innerWidth, vh = window.innerHeight, g = 10;
        const t = walkEl.current?.getBoundingClientRect();
        const clampX = (x: number) => Math.min(vw - W - 8, Math.max(8, x));
        const clampY = (y: number) => Math.min(vh - H - 8, Math.max(8, y));
        const cands: [string, number, number][] = [
          ['down', clampX(bot.left + bot.width / 2 - W / 2), bot.top - H - g + 14],
          ['left', bot.right + g - 6, clampY(bot.top + bot.height * 0.3 - H / 2)],
          ['right', bot.left - W - g + 6, clampY(bot.top + bot.height * 0.3 - H / 2)],
          ['up', clampX(bot.left + bot.width / 2 - W / 2), bot.bottom + g],
        ];
        const fits = ([, x, y]: [string, number, number]) => x >= 4 && y >= 4 && x + W <= vw - 4 && y + H <= vh - 4
          && !(t && x < t.right + 4 && x + W > t.left - 4 && y < t.bottom + 4 && y + H > t.top - 4);
        const [side, x, y] = cands.find(fits) ?? cands.find(([, x2, y2]) => x2 >= 4 && y2 >= 4 && x2 + W <= vw - 4 && y2 + H <= vh - 4) ?? cands[0];
        box.style.left = `${x}px`; box.style.top = `${y}px`; box.dataset.tail = side;
        const tail = side === 'down' || side === 'up' ? bot.left + bot.width / 2 - x : bot.top + bot.height * 0.3 - y;
        box.style.setProperty('--tail', `${Math.min((side === 'down' || side === 'up' ? W : H) - 22, Math.max(14, tail))}px`);
      }
      raf = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(raf);
  }, [callout]);

  const run = (c: DockChip) => {
    setMode({ kind: 'chips' });
    if (c.kind === 'walk') { startWalk(c.walk); return; }
    if (c.kind === 'act') { setSpot(null); setMode({ kind: 'confirm', act: c }); speak(c.confirm, 'listen'); return; }
    if (c.kind === 'say') { setSpot(null); setSay(''); setBot('think'); botRef.current?.perform('scan', 0.8); later(() => speak(c.say), reducedMotion() ? 0 : 800); }
    else if (c.kind === 'show') {
      startWalk({ id: `show-${c.label}`, area: '', label: c.label, route: '', keywords: '', done: '', steps: [{ at: '*', target: c.target, say: c.say, advance: 'next' }] }, true);
    }
    else if (c.kind === 'go') {
      setSpot(null); setOpen(false);
      botRef.current?.perform('thumbsUp');
      if (pageFor(c.to.split('?')[0]).key === page.key && loc.pathname === c.to.split('?')[0]) showInfo(c.say); else pendingCallout.current = c.say;
      nav(c.to);
    }
    else startWalk({ id: `tour-${page.key}-${c.label}`, area: '', label: c.label, route: '', keywords: '', done: 'That’s the tour. Click me anytime.', steps: c.steps.filter((st) => document.querySelector(st.target)).map((st) => ({ at: '*', target: st.target, say: st.say, advance: 'next' as const })) }, true);
  };
  const confirm = async (a: Act) => {
    setMode({ kind: 'chips' }); setSay(''); setBot('think');
    try {
      const r = await a.run(); botRef.current?.celebrate();
      if (r.to && pageFor(r.to).key !== page.key) { pending.current = r.say; nav(r.to); } else { if (r.to) nav(r.to); speak(r.say, 'happy'); }
    }
    catch (e) { botRef.current?.perform('shrug'); speak(e instanceof Error ? e.message : 'That didn’t work. Try it from the page instead.'); }
  };

  const ask = (e: FormEvent) => { e.preventDefault(); askText(q); };
  const askText = (input: string) => {
    const raw = input.trim(); const text = raw.toLowerCase(); if (!text) return;
    setQ(''); setSpot(null); setMode({ kind: 'chips' }); setBot('listen'); setSay('');
    const words = text.split(/\W+/).filter((w) => w.length > 2 && !STOP.has(w));
    // 1. Field calcs, answered right here.
    const calc = calcAnswer(text);
    if (calc) { later(() => { setBot('think'); botRef.current?.perform('scan', 0.8); later(() => speak(calc), reducedMotion() ? 0 : 700); }, reducedMotion() ? 0 : 300); return; }
    // 2. "Draft a change order for job 1042: add 4 receptacles, 6 hours"
    const co = !field && db ? parseChangeOrder(raw, db, loc.pathname.match(/^\/jobs\/([^/]+)/)?.[1] ?? null) : null;
    if (co) {
      run({ kind: 'act', label: 'Draft change order', yes: 'Draft it',
        confirm: `Draft a change order on job ${co.job.number}: “${co.data.title}”${co.data.laborHours ? `, ${co.data.laborHours} h labor` : ''}? I’ll save it as a draft and open it so you can add materials and the reason. Nothing goes to the client.`,
        run: async () => { const c = await api.changeOrders.create(co.data, false); return { say: done(`${c.number} drafted. Add materials, who asked for it and why, then submit.`), to: `/change-orders/${c.id}/edit` }; } });
      return;
    }
    // 3. "How do I…" / "where is…": go there together. Breezy flies to each menu link, tab and button.
    const how = HOW_TO.test(text);
    const mw = matchWalk(words, walks);
    if (mw && (mw.score >= 2 || (how && mw.score >= 1))) { later(() => { setBot('think'); botRef.current?.perform('scan', 0.6); later(() => startWalk(mw.walk), reducedMotion() ? 0 : 600); }, reducedMotion() ? 0 : 250); return; }
    // 4. Built-in guides, or the AI model when the guides don't cover it.
    let best: { chip: DockChip; score: number } | null = null;
    const consider = (chip: DockChip, extra: string, bonus: number) => {
      const hay = `${chip.label} ${chip.keywords ?? ''} ${'say' in chip ? chip.say : ''} ${extra}`.toLowerCase();
      const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) + bonus;
      if (score >= 1 && (!best || score > best.score)) best = { chip, score };
    };
    pages.forEach((p) => {
      p.chips.forEach((c) => consider(c, p.name, p.key === page.key ? 0.5 : 0));
      consider({ kind: 'go', label: `Open ${p.name}`, to: pathFor(p.key), say: p.intro }, p.name, 0);
    });
    alerts.forEach((a) => a.chips.forEach((c) => consider(c, a.text, 0)));
    const b = best as { chip: DockChip; score: number } | null;
    later(() => {
      setBot('think');
      // Commands ("approve time", "open billing") go to the guides; real questions go to the AI model first when it's on.
      const question = /\?$|^(what|how|why|when|which|who|where|can|could|should|is|are|does|do|will|would)\b/.test(text);
      if (b && (b.score >= 2 && !question || aiOff.current)) { later(() => run(b.chip), reducedMotion() ? 0 : 600); return; }
      botRef.current?.perform('scan', 1.2);
      api.assistant.ask({ question: raw, page: page.name, context: alerts.map((a) => a.text).join(' '), guides: walks.map((w) => ({ id: w.id, label: w.label })) })
        .catch(() => ({ available: false as const, reason: 'error' }))
        .then((r) => {
          if (r.available) {
            setAi(true);
            // The AI picked a walkthrough: answer in the chat, then show the way on the page.
            const g = r.guide ? walks.find((w) => w.id === r.guide) : undefined;
            if (g) { speak(r.text); later(() => startWalk(g), Math.min(4000, 900 + r.text.length * 12)); } else speak(r.text);
            return;
          }
          setAi(false);
          if (r.reason === 'demo' || r.reason === 'not_configured') aiOff.current = true;
          if (b && (b.score >= 2 || !question)) run(b.chip);
          else { botRef.current?.perform('shrug'); speak('I don’t have a guide for that yet. Once AI answers are switched on, I’ll be able to answer questions like this one.'); }
        });
    }, reducedMotion() ? 0 : 500);
  };

  const update = (p: Prefs) => { setPrefs(p); savePrefs(p); };
  const toggleMute = () => {
    const muted = { ...prefs.muted };
    if (muted[page.key]) delete muted[page.key]; else muted[page.key] = true;
    update({ ...prefs, muted });
    speak(muted[page.key] ? `Muted on ${page.name}. I won’t flag anything here until you unmute.` : `Unmuted. I’ll flag things on ${page.name} again.`);
  };
  const toggleStill = () => { update({ ...prefs, still: !prefs.still }); speak(prefs.still ? 'Back in 3D.' : 'Switched to a still picture. Easier on slow phones.'); };

  // Voice: browsers with speech recognition get a mic button.
  const [rec, setRec] = useState(false);
  const Speech = typeof window !== 'undefined' ? ((window as unknown as Record<string, unknown>).SpeechRecognition || (window as unknown as Record<string, unknown>).webkitSpeechRecognition) as (new () => SpeechRec) | undefined : undefined;
  const listen = () => {
    if (!Speech || rec) return;
    const r = new Speech(); r.lang = 'en-US'; r.interimResults = true; r.maxAlternatives = 1;
    let heard = '';
    r.onresult = (e) => { heard = Array.from(e.results).map((x) => x[0].transcript).join(' '); setQ(heard); };
    r.onerror = () => { setRec(false); setBot('idle'); };
    r.onend = () => { setRec(false); if (heard.trim()) askText(heard); else setBot('idle'); };
    setRec(true); setBot('listen'); setSay('Listening…'); r.start();
  };

  const hide = () => { const p = { ...prefs, hidden: true }; setPrefs(p); savePrefs(p); setOpen(false); endWalk(); };
  const show = () => { const p = { ...prefs, hidden: false }; setPrefs(p); savePrefs(p); setOpen(true); };


  // Walkthroughs that start on this page come first; "Show me" chips they replace are dropped.
  const pageWalks: DockChip[] = walks.filter((w) => w.steps[0].at !== '*' && onStepPage(w.steps[0].at, loc.pathname.replace(/\/$/, '') || '/'))
    .map((w) => ({ kind: 'walk', label: w.label, walk: w }));
  // The whole-app tour always comes first on the dashboard, so a new user finds it even when there are alerts.
  const appTour = page.chips.filter((c) => c.kind === 'tour' && /tour of Breeze/.test(c.label));
  const chips: DockChip[] = [
    ...appTour,
    ...pageAlerts.flatMap((a) => a.chips).filter((c) => !(c.kind === 'go' && c.to === loc.pathname)),
    ...(openTakeoff ? [{ kind: 'say' as const, label: 'Why are these items amber?', keywords: 'amber low confidence flagged why', say: amberItems(openTakeoff) }] : []),
    ...pageWalks,
    ...page.chips.filter((c) => !appTour.includes(c) && !(field && page.officeOnly) && !(openTakeoff && /amber/i.test(c.label)) && !(c.kind === 'show' && pageWalks.length)),
  ];
  // Everything he can show or answer, grouped, so nothing is ever out of reach.
  const catalog = useMemo(() => {
    const groups = new Map<string, DockChip[]>();
    for (const w of walks) { const g = groups.get(w.area) ?? []; g.push({ kind: 'walk', label: w.label, walk: w }); groups.set(w.area, g); }
    const qs: DockChip[] = pages.flatMap((p) => p.chips.filter((c) => c.kind === 'say'));
    if (qs.length) groups.set('Questions', qs);
    return [...groups.entries()];
  }, [walks, pages]);
  const badge = (c: DockChip) => (c.kind === 'walk' || c.kind === 'show' ? 'SHOW ME' : c.kind === 'go' ? 'GO' : c.kind === 'tour' ? 'TOUR' : c.kind === 'act' ? 'DO IT' : 'ASK');
  // Caption: what his state means, and what you can do about it.
  const shown: BreezyState = gl && !prefs.still ? botState : pageAlerts.length ? 'alert' : 'idle';
  const caption: { text: string; cta?: string; always: boolean } | null = (() => {
    if (open || callout || walk || rect) return null;
    switch (shown) {
      case 'alert': return { text: `${plural(pageAlerts.length || live.length || 1, 'thing')} for you`, cta: 'Tap me', always: true };
      case 'listen': return { text: 'Listening', cta: 'Stuck? Ask me', always: true };
      case 'think': return { text: 'Thinking…', always: true };
      case 'speak': return { text: 'Talking', cta: 'Tap to read', always: true };
      case 'happy': return { text: 'Done!', always: false };
      case 'sleep': return { text: 'Napping', cta: 'Move the mouse to wake me', always: true };
      default: return fresh ? { text: 'New page', cta: 'Tap me for a quick tour', always: true } : { text: 'Need a hand?', cta: 'Tap me', always: false };
    }
  })();
  const showCaption = !!caption && (caption.always || hover || justArrived);
  const message = pageAlerts.length && say === (field && page.fieldIntro ? page.fieldIntro : page.intro)
    ? pageAlerts.map((a) => a.text).join(' ')
    : say;

  // Only after every hook above: returning earlier changes the hook count when Breezy is shown again.
  if (prefs.hidden) return <button className="breezy-restore no-print" onClick={show} aria-label="Show Breezy, your guide">Breezy</button>;

  return (
    <>
      {rect && <div className={`breezy-spot ${walk ? 'is-walk' : ''}`} style={{ top: rect.top - 6, left: rect.left - 6, width: rect.width + 12, height: rect.height + 12 }} onClick={() => setSpot(null)} aria-hidden="true" />}
      {callout && (
        <div ref={calloutRef} className={`breezy-callout no-print is-${callout.kind}`} role="status" aria-live="polite">
          {callout.step && callout.step[1] > 1 && <span className="breezy-step">Step {callout.step[0]} of {callout.step[1]}</span>}
          <p>{callout.text}</p>
          {callout.kind === 'click' && <span className="breezy-cue"><MousePointerClick size={14} />Click the highlighted spot</span>}
          {callout.foot && <span className="breezy-cue">{callout.foot}</span>}
          <div className="breezy-callout-actions">
            {walk && walk.i > 0 && <button onClick={() => stepBy(-1)}>Back</button>}
            {callout.kind === 'next' && <button className="primary" onClick={() => stepBy(1)}>{walk && walk.i + 1 < walk.w.steps.length ? 'Next' : 'Got it'}</button>}
            {(callout.kind === 'click' || callout.kind === 'lost') && walk && <button onClick={() => stepBy(1)}>Skip step</button>}
            {callout.kind === 'hint' && callout.walk && <>
              <button className="primary" onClick={() => showCallout(null)}>Got it</button>
              <button onClick={() => startWalk(callout.walk!, true)}>Walk me through it</button>
            </>}
            {(callout.kind === 'done' || callout.kind === 'info') && <button className="primary" onClick={() => showCallout(null)}>Thanks</button>}
            {walk && <button className="breezy-x" onClick={endWalk} aria-label="Stop the walkthrough"><X size={14} /></button>}
          </div>
        </div>
      )}
      <div className={`breezy no-print ${open ? 'is-open' : ''}`}>
        {open && (
          <div className="breezy-bubble" role="dialog" aria-label="Breezy, your guide">
            <div className="breezy-head">
              <b>Breezy</b><span className="muted">on {page.name}</span>
              <span className={`breezy-mode ${ai ? 'is-ai' : ''}`} title={ai ? 'Questions the guides don’t cover are answered by Breeze AI.' : 'Answers come from built-in guides for now.'}>{ai ? 'AI on' : 'Guide mode'}</span>
              <button className="breezy-icon" onClick={toggleMute} aria-pressed={!!prefs.muted[page.key]} aria-label={prefs.muted[page.key] ? `Unmute Breezy on ${page.name}` : `Mute Breezy on ${page.name}`} title={prefs.muted[page.key] ? 'Unmute on this page' : 'Mute on this page'}>{prefs.muted[page.key] ? <BellOff size={15} /> : <Bell size={15} />}</button>
              {gl && <button className="breezy-icon" onClick={toggleStill} aria-pressed={prefs.still} aria-label={prefs.still ? 'Show Breezy in 3D' : 'Show Breezy as a still picture'} title={prefs.still ? 'Back to 3D' : 'Still picture'}>{prefs.still ? <Box size={15} /> : <ImageIcon size={15} />}</button>}
              <button className="breezy-icon" onClick={() => { setOpen(false); setSpot(null); }} aria-label="Minimize Breezy"><Minus size={15} /></button>
              <button className="breezy-icon" onClick={hide} aria-label="Hide Breezy"><X size={15} /></button>
            </div>
            <p className="breezy-say" aria-live="polite">{message}</p>
            {!ai && <p className="breezy-hint">Ask “how do I…” and I’ll show you on the page. Calcs work too: “voltage drop 20A 150ft #12”.</p>}
            <div className="breezy-chips">
              {mode.kind === 'confirm' ? <>
                <button className="primary" onClick={() => confirm(mode.act)}>{mode.act.yes}</button>
                <button onClick={() => { setMode({ kind: 'chips' }); speak('No problem. Nothing changed.'); }}>Cancel</button>
              </> : <>
                {(all ? chips : chips.slice(0, TOP)).map((c, i) => (
                  <button key={i} onClick={() => run(c)}><em>{badge(c)}</em>{c.label}</button>
                ))}
                <button className="breezy-more" onClick={() => setAll((x) => !x)} aria-expanded={all}>
                  {all ? <>Fewer<ChevronUp size={14} /></> : <>All topics<ChevronDown size={14} /></>}
                </button>
              </>}
            </div>
            {all && mode.kind === 'chips' && (
              <div className="breezy-catalog">
                {catalog.map(([g, list]) => (
                  <div key={g}>
                    <h4>{g}</h4>
                    <div className="breezy-chips">{list.map((c, i) => <button key={i} onClick={() => run(c)}><em>{badge(c)}</em>{c.label}</button>)}</div>
                  </div>
                ))}
              </div>
            )}
            <form className="breezy-ask" onSubmit={ask}>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask Breezy" aria-label="Ask Breezy a question" />
              {Speech && <button type="button" className={`breezy-mic ${rec ? 'is-on' : ''}`} onClick={listen} aria-label={rec ? 'Listening' : 'Ask by voice'} title="Ask by voice"><Mic size={15} /></button>}
              <button type="submit" aria-label="Ask"><Send size={15} /></button>
            </form>
          </div>
        )}
        <button ref={btnRef} className="breezy-bot" onClick={() => setOpen((o) => !o)} onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)} onFocus={() => setHover(true)} onBlur={() => setHover(false)}
          aria-label={open ? 'Close Breezy' : `Open Breezy, your guide${caption ? `. ${caption.text}${caption.cta ? `. ${caption.cta}` : ''}` : ''}`} aria-expanded={open}>
          {showCaption && caption && (
            <span className="breezy-caption" key={caption.text} aria-hidden="true" style={{ ['--state' as string]: STATES[shown].color }}>
              <i />{caption.text}{caption.cta && <em>{caption.cta}</em>}
            </span>
          )}
          {gl && !prefs.still ? <canvas ref={canvasRef} /> : <BreezyStill />}
          {!open && (pageAlerts.length > 0 || fresh) && <span className="breezy-dot" aria-hidden="true" />}
        </button>
      </div>
    </>
  );
}

/** The bits of the Web Speech API Breezy uses (not in TypeScript's DOM types). */
type SpeechRec = {
  lang: string; interimResults: boolean; maxAlternatives: number; start: () => void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null; onend: (() => void) | null;
};

function pathFor(key: string) {
  const map: Record<string, string> = { dashboard: '/', changeorders: '/change-orders', commodities: '/commodities', takeoffs: '/takeoffs' };
  return map[key] ?? `/${key}`;
}

/** Flat picture for browsers without WebGL. */
function BreezyStill() {
  return (
    <svg viewBox="0 0 100 120" className="breezy-still" aria-hidden="true">
      <ellipse cx="50" cy="114" rx="22" ry="4" fill="#3ee6ff" opacity=".35" />
      <rect x="31" y="62" width="38" height="40" rx="18" fill="#1d3fd6" />
      <rect x="38" y="70" width="4" height="18" fill="#cfe3f5" /><rect x="58" y="70" width="4" height="18" fill="#cfe3f5" />
      <circle cx="50" cy="44" r="22" fill="#f2f5fb" />
      <rect x="32" y="36" width="36" height="17" rx="8" fill="#0b1838" />
      <rect x="40" y="40" width="5" height="9" rx="2.5" fill="#3ee6ff" /><rect x="55" y="40" width="5" height="9" rx="2.5" fill="#3ee6ff" />
      <path d="M26 33a24 22 0 0 1 48 0z" fill="#ffb000" /><rect x="22" y="31" width="56" height="4" rx="2" fill="#ffb000" />
      <circle cx="50" cy="24" r="3.5" fill="#3ee6ff" />
    </svg>
  );
}
