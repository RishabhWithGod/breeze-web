import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRightLeft, Bell, LogOut, MapPin, MapPinOff } from 'lucide-react';
import { useList } from '@/api/hooks';
import { unseenAlerts } from '@/api/crew';
import type { CrewAlert } from '@/api/types';
import { Menu } from '@/components/ui';
import { timeAgo } from '@/lib/format';

const SEEN_KEY = 'breeze.crewAlerts.seen';
const readSeen = () => { try { return localStorage.getItem(SEEN_KEY); } catch { return null; } };
const writeSeen = (v: string) => { try { localStorage.setItem(SEEN_KEY, v); } catch { /* private mode */ } };

export const alertIcon = (k: CrewAlert['kind'], size = 16) =>
  k === 'Switched job' ? <ArrowRightLeft size={size} /> : k === 'Left site' ? <LogOut size={size} /> : k === 'Arrived' ? <MapPin size={size} /> : <MapPinOff size={size} />;
export const alertTone = (k: CrewAlert['kind']) => (k === 'Unscheduled' ? 'warn' : k === 'Left site' ? 'gray' : 'info');

/**
 * The office's bell: crew moves since they last looked (a switch between jobs, an automatic check-out, a check-in off
 * the schedule). Checks every 30 seconds; the browser also shows a notification when the tab is in the background
 * and the person allowed it.
 */
export default function CrewAlerts() {
  const nav = useNavigate();
  const { data: alerts } = useList('crewAlerts', { refetchInterval: 30_000 });
  const [seen, setSeen] = useState(readSeen);
  // What was already seen when the menu opened, so the new ones stay highlighted while it's open.
  const [before, setBefore] = useState(seen);
  const fresh = unseenAlerts(alerts, seen);
  const recent = [...alerts].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);

  // Show a browser notification for each new alert while the tab is hidden (once per alert).
  const [told, setTold] = useState<string | null>(null);
  useEffect(() => {
    const newest = fresh[0]?.at ?? null;
    if (!newest || newest === told) return;
    if (told !== null && typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      for (const a of fresh.filter((x) => x.at > told).slice(0, 3)) new Notification('Breeze · Crew on Site', { body: a.text, tag: a.id });
    }
    setTold(newest);
  }, [fresh, told]);

  const open = () => {
    const newest = recent[0]?.at;
    setBefore(seen);
    if (newest) { writeSeen(newest); setSeen(newest); }
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission().catch(() => undefined);
  };

  return (
    <Menu trigger={
        <button onClick={open} className="btn btn-ghost btn-icon bell" aria-label={fresh.length ? `${fresh.length} new crew alerts` : 'Crew alerts'} title="Crew alerts">
          <Bell size={18} />{fresh.length > 0 && <span className="bell-dot">{fresh.length > 9 ? '9+' : fresh.length}</span>}
        </button>
      }>
        <div className="crew-alerts">
          <div className="strong" style={{ padding: '6px 10px' }}>Crew alerts</div>
          {recent.length ? recent.map((a) => (
            <button key={a.id} onClick={() => nav(`/field?job=${a.jobId}`)} className={before && a.at <= before ? '' : 'unread'}>
              <span className={`alert-ic tone-${alertTone(a.kind)}`}>{alertIcon(a.kind)}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', whiteSpace: 'normal' }}>{a.text}</span>
                <span className="muted small">{a.kind} · {timeAgo(a.at)}</span>
              </span>
            </button>
          )) : <div className="muted small" style={{ padding: '6px 10px 10px' }}>Nothing yet. You'll see here when someone switches jobs, leaves a site or checks in off the schedule.</div>}
          <div className="sep" />
          <button onClick={() => nav('/field')}><MapPin size={16} />Open Crew on Site</button>
        </div>
    </Menu>
  );
}
