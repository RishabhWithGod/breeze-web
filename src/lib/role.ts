// Who is using the app, and what they should see. Field roles get their tasks, time and reports; money stays with the office.
// Owners and admins can preview another role's view, which is kept per browser.
import { useSyncExternalStore } from 'react';
import { useAccount, useList } from '@/api/hooks';
import { can as canDo, isFieldRole, type FieldPermission } from '@/api/calc';
import type { Member, Role } from '@/api/types';

const KEY = 'breeze.viewAs';
/** "Preview the app as" another role: the browser-storage demo and staging (VITE_ROLE_PREVIEW=on) only. On a live
 *  server everyone sees their own role's app and nothing else; the server always acts as the signed-in member. */
export const ROLE_PREVIEW = !import.meta.env.VITE_API_URL || import.meta.env.VITE_ROLE_PREVIEW === 'on';
let viewAs: Role | null = (() => { if (!ROLE_PREVIEW) { try { localStorage.removeItem(KEY); } catch { /* storage off */ } return null; } try { return (localStorage.getItem(KEY) as Role) || null; } catch { return null; } })();
const subs = new Set<() => void>();
export function setViewAs(r: Role | null) {
  viewAs = r;
  try { if (r) localStorage.setItem(KEY, r); else localStorage.removeItem(KEY); } catch { /* storage off */ }
  subs.forEach((f) => f());
}
const subscribe = (f: () => void) => { subs.add(f); return () => subs.delete(f); };

/** Routes field roles can't open. Everything with prices, costs or billing. */
export const OFFICE_ONLY = ['/clients', '/projects', '/takeoffs', '/estimates', '/billing', '/purchasing', '/commodities', '/team', '/settings', '/change-orders'];

export function useRole(): { role: Role; real: Role; field: boolean; previewing: boolean; me: Member | undefined; canPreview: boolean; can: (p: FieldPermission) => boolean } {
  const { data: account } = useAccount();
  const members = useList('members').data;
  const preview = useSyncExternalStore(subscribe, () => viewAs);
  const self = members.find((m) => m.email.toLowerCase() === account?.user.email.toLowerCase());
  const real: Role = self?.role ?? 'Owner';
  const canPreview = ROLE_PREVIEW && (real === 'Owner' || real === 'Admin');
  const role = canPreview && preview ? preview : real;
  const me = role === real ? self : members.find((m) => m.role === role && m.status === 'Active') ?? members.find((m) => m.role === role) ?? self;
  return { role, real, field: isFieldRole(role), previewing: role !== real, me, canPreview, can: (p) => canDo(role, p, account?.company.permissions) };
}
