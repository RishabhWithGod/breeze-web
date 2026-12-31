import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCheck, Inbox, Settings as SettingsIcon } from 'lucide-react';
import api from '@/api';
import { useNotifications } from '@/api/hooks';
import { notificationLink, type NotificationFeed, type NotificationItem } from '@/api/notifications';
import { Menu } from '@/components/ui';
import { timeAgo } from '@/lib/format';

/** Opens a notification: marks it read, then goes to what it's about. Shared by the top bar and the full page. */
export function useOpenNotification() {
  const nav = useNavigate();
  const qc = useQueryClient();
  return async (n: NotificationItem) => {
    if (!n.read) {
      // Show it read straight away; the server's answer replaces this.
      qc.setQueryData<NotificationFeed>(['notifications'], (f) => f && { ...f, unread: Math.max(0, f.unread - 1), items: f.items.map((x) => (x.id === n.id ? { ...x, read: true } : x)) });
      api.notifications.markRead([n.id]).then((f) => qc.setQueryData(['notifications'], f)).catch(() => qc.invalidateQueries({ queryKey: ['notifications'] }));
    }
    const to = notificationLink(n);
    if (to) nav(to);
  };
}

export function useMarkAllRead() {
  const qc = useQueryClient();
  return async () => {
    qc.setQueryData<NotificationFeed>(['notifications'], (f) => f && { ...f, unread: 0, items: f.items.map((x) => ({ ...x, read: true })) });
    try { qc.setQueryData(['notifications'], await api.notifications.markAllRead()); } catch { qc.invalidateQueries({ queryKey: ['notifications'] }); }
  };
}

/** The top bar's notification center: unread count, the latest updates, mark all read, and a link to the full list. */
export default function NotificationCenter() {
  const nav = useNavigate();
  const { data } = useNotifications();
  const open = useOpenNotification();
  const markAll = useMarkAllRead();
  const unread = data?.unread ?? 0;
  const recent = data?.items.slice(0, 8) ?? [];

  return (
    <Menu trigger={
      <button className="btn btn-ghost btn-icon bell" aria-label={unread ? `${unread} unread notifications` : 'Notifications'} title="Notifications">
        <Inbox size={18} />{unread > 0 && <span className="bell-dot">{unread > 9 ? '9+' : unread}</span>}
      </button>
    }>
      <div className="crew-alerts notif-menu">
        <div className="row" style={{ padding: '6px 10px', justifyContent: 'space-between' }}>
          <span className="strong">Notifications</span>
          {unread > 0 && <span className="muted small">{unread} unread</span>}
        </div>
        {recent.length ? recent.map((n) => (
          <button key={n.id} onClick={() => open(n)} className={n.read ? '' : 'unread'}>
            <span className={`notif-dot ${n.read ? 'read' : ''}`} aria-hidden />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', whiteSpace: 'normal' }}>{n.text}</span>
              <span className="muted small">{n.by} · {timeAgo(n.at)}</span>
            </span>
          </button>
        )) : <div className="muted small" style={{ padding: '6px 10px 10px' }}>You're all caught up. Updates from your team show up here.</div>}
        <div className="sep" />
        {unread > 0 && <button onClick={markAll}><CheckCheck size={16} />Mark all as read</button>}
        <button onClick={() => nav('/notifications')}><Inbox size={16} />See all notifications</button>
        <button onClick={() => nav('/notifications?tab=preferences')}><SettingsIcon size={16} />Notification preferences</button>
      </div>
    </Menu>
  );
}
