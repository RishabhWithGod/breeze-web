// Two-step sign-in: the second step at sign-in and the settings card. Only the Node API (server/) does this; the
// browser-storage demo has nothing to protect, so these calls explain that instead.
import type { Account } from './types';
import { ApiError } from './errors';
import { request, useServer } from './http';

export type TwoFactorMethod = 'totp' | 'email';
export interface TwoFactorStatus { enabled: boolean; method: TwoFactorMethod | null; enabledAt: string | null; backupCodesLeft: number }
export interface TwoFactorPrompt { twoFactorRequired: true; challenge: string; method: TwoFactorMethod; emailHint: string }
export interface BackupCodes { backupCodes: string[]; status: TwoFactorStatus }

/** The prompt api.auth.login throws when a second step is needed, or null for any other error. */
export const twoFactorPrompt = (e: unknown): TwoFactorPrompt | null => (e as { twoFactor?: TwoFactorPrompt } | null)?.twoFactor ?? null;

export const twoFactorAvailable = useServer;
const server = <T,>(method: string, path: string, body?: unknown): Promise<T> =>
  useServer ? request<T>(method, path, body) : Promise.reject(new ApiError('Two-step sign-in is available once your workspace is on the Breeze server.'));

export const twoFactor = {
  verify: (challenge: string, code: string) => server<Account>('POST', '/auth/2fa/verify', { challenge, code }),
  emailCode: (challenge: string) => server<{ sent: true; emailHint: string }>('POST', '/auth/2fa/email', { challenge }),
  status: () => server<TwoFactorStatus>('GET', '/account/2fa'),
  startTotp: () => server<{ secret: string; uri: string; qrSvg: string }>('POST', '/account/2fa/totp/start'),
  confirmTotp: (code: string) => server<BackupCodes>('POST', '/account/2fa/totp/confirm', { code }),
  startEmail: () => server<{ sent: true; emailHint: string }>('POST', '/account/2fa/email/start'),
  confirmEmail: (code: string) => server<BackupCodes>('POST', '/account/2fa/email/confirm', { code }),
  regenerateBackupCodes: (password: string) => server<BackupCodes>('POST', '/account/2fa/backup-codes', { password }),
  disable: (password: string) => server<TwoFactorStatus>('POST', '/account/2fa/disable', { password }),
};
