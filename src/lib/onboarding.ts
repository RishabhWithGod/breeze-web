// First-run setup: who sees the welcome steps, and checking what was typed in them.
// Kept free of React so the rules can be tested on their own.
import type { Account, Member, Role } from '@/api/types';

export const ONBOARDING_STEPS = ['Company profile', 'Invite your team', 'First project'] as const;

/** Roles someone can be invited as from the setup steps (the owner already exists). */
export const INVITE_ROLES: Role[] = ['Admin', 'Project Manager', 'Estimator', 'Foreman', 'Journeyman', 'Apprentice'];

/**
 * The steps show once per company, to an owner or admin, until they finish or skip them.
 * `onboardedAt` is null only for companies that signed up after the steps existed; older
 * workspaces (undefined) never see them.
 */
export function needsOnboarding(account: Account | null | undefined, me: Pick<Member, 'role'> | undefined, previewing = false): boolean {
  if (!account || account.onboardedAt !== null) return false;
  if (!me || previewing) return false;
  return me.role === 'Owner' || me.role === 'Admin';
}

export interface InviteRow { name: string; email: string; role: Role }
export interface InviteCheck {
  /** Rows ready to send, in order. */
  ready: InviteRow[];
  /** Problems by row index; a row with any problem is not sent. */
  errors: Record<number, { name?: string; email?: string }>;
  /** Set when there are more people than open seats. */
  seatsError?: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Checks the invite rows. Fully blank rows are ignored, so a person can leave the spare line empty.
 * `taken` is every email already on the team; `openSeats` is how many more people the plan allows.
 */
export function checkInvites(rows: InviteRow[], taken: string[], openSeats: number): InviteCheck {
  const seen = new Set(taken.map((e) => e.trim().toLowerCase()));
  const ready: InviteRow[] = [];
  const errors: InviteCheck['errors'] = {};
  rows.forEach((r, i) => {
    const name = r.name.trim();
    const email = r.email.trim().toLowerCase();
    if (!name && !email) return;
    const err: { name?: string; email?: string } = {};
    if (name.length < 2) err.name = 'Enter a name';
    if (!EMAIL.test(email)) err.email = 'Enter a valid email';
    else if (seen.has(email)) err.email = 'Already on the team';
    if (err.name || err.email) { errors[i] = err; return; }
    seen.add(email);
    ready.push({ name, email, role: r.role });
  });
  const seatsError = ready.length > openSeats
    ? openSeats <= 0
      ? 'All seats on your plan are in use. You can add seats later in Settings.'
      : `Your plan has ${openSeats} open seat${openSeats === 1 ? '' : 's'}. Remove ${ready.length - openSeats} or add seats later in Settings.`
    : undefined;
  return { ready, errors, seatsError };
}

export interface FirstProjectInput { clientId: string; newClientName: string; name: string; address: string }

/** Checks the first project step: a project name and either an existing client or a new client's name. */
export function checkFirstProject(v: FirstProjectInput): Partial<Record<'client' | 'name', string>> {
  const out: Partial<Record<'client' | 'name', string>> = {};
  if (v.name.trim().length < 2) out.name = 'Enter a project name';
  if (!v.clientId && v.newClientName.trim().length < 2) out.client = 'Enter the client or general contractor';
  return out;
}
