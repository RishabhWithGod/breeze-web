import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCheck, Inbox } from 'lucide-react';
import api from '@/api';
import { useNotifications } from '@/api/hooks';
import { NOTIFICATION_CATEGORIES, isOn, type NotificationCategory, type NotificationFeed, type NotificationPrefs } from '@/api/notifications';
import { Card, Empty, PageHeader, Seg, Spinner, Tabs, useToast } from '@/components/ui';
import { useMarkAllRead, useOpenNotification } from '@/components/layout/NotificationCenter';
import { useRole } from '@/lib/role';
import { timeAgo } from '@/lib/format';

type Tab = 'all' | 'preferences';
type Show = 'all' | 'unread';

export default function Notifications() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) ?? 'all';
  const { data, isLoading } = useNotifications();
  const markAll = useMarkAllRead();
  const unread = data?.unread ?? 0;
  return (
    <div className="page">
      <PageHeader title="Notifications" sub="Updates from your team on the work you can see."
        actions={tab === 'all' && unread > 0 && <button className="btn btn-secondary" onClick={markAll}><CheckCheck size={15} />Mark all as read</button>} />
      <Tabs value={tab} onChange={(t) => setParams(t === 'all' ? {} : { tab: t })} tabs={[{ key: 'all', label: 'Notifications', count: unread || undefined }, { key: 'preferences', label: 'Preferences' }]} />
      {isLoading || !data ? <Spinner /> : tab === 'all' ? <List /> : <Preferences prefs={data.prefs} />}
    </div>
  );
}

function List() {
  const { data } = useNotifications();
  const open = useOpenNotification();
  const [show, setShow] = useState<Show>('all');
  const items = (data?.items ?? []).filter((n) => show === 'all' || !n.read);
  return (
    <Card title={<Seg value={show} onChange={setShow} options={[{ key: 'all', label: 'All' }, { key: 'unread', label: `Unread (${data?.unread ?? 0})` }]} />}>
      {items.length ? (
        <div className="notif-list">
          {items.map((n) => (
            <button key={n.id} className={`notif-row ${n.read ? '' : 'unread'}`} onClick={() => open(n)}>
              <span className={`notif-dot ${n.read ? 'read' : ''}`} aria-label={n.read ? 'Read' : 'Unread'} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block' }}>{n.text}</span>
                <span className="muted small">{n.by} · {timeAgo(n.at)} · {NOTIFICATION_CATEGORIES.find((c) => c.key === n.category)?.label}</span>
              </span>
            </button>
          ))}
        </div>
      ) : <Empty icon={<Inbox />} title={show === 'unread' ? 'No unread notifications' : 'No notifications yet'}>
        {show === 'unread' ? "You're all caught up." : 'When your team creates, sends or approves something, you will see it here.'}
      </Empty>}
    </Card>
  );
}

function Preferences({ prefs }: { prefs: NotificationPrefs }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { field } = useRole();
  const [saving, setSaving] = useState<NotificationCategory | null>(null);
  const cats = NOTIFICATION_CATEGORIES.filter((c) => !field || !c.office);
  const toggle = async (key: NotificationCategory, on: boolean) => {
    const next = { ...prefs, [key]: on };
    setSaving(key);
    // Show the change straight away; the saved feed replaces it (or the old one comes back if saving fails).
    qc.setQueryData<NotificationFeed>(['notifications'], (f) => f && { ...f, prefs: next });
    try {
      qc.setQueryData(['notifications'], await api.notifications.setPreferences(next));
    } catch {
      qc.invalidateQueries({ queryKey: ['notifications'] });
      toast.error("We couldn't save that change. Please try again.");
    } finally { setSaving(null); }
  };
  return (
    <Card title="What to show" sub="Turn off the kinds of updates you don't need. Your own changes never show up as notifications.">
      <div className="stack" style={{ gap: 0 }}>
        {cats.map((c) => (
          <label key={c.key} className="list-row check" style={{ display: 'flex' }}>
            <input type="checkbox" checked={isOn(prefs, c.key)} disabled={saving === c.key} onChange={(e) => toggle(c.key, e.target.checked)} />
            <span style={{ flex: 1 }}><b>{c.label}</b><div className="muted small">{c.hint}</div></span>
          </label>
        ))}
      </div>
    </Card>
  );
}
