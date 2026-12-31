// QuickBooks Online live sync. Off until the keys are set.
// Every invoice, pay app, payment and bill change is queued in sync_outbox (so nothing is missed), and
// Settings > Integrations keeps offering the export files. To switch live sync on:
//   1. Create an Intuit developer app, set QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI (…/api/integrations/quickbooks/callback)
//      and QBO_ENVIRONMENT (sandbox until it has been tried).
//   2. An admin clicks Connect: /connect returns Intuit's consent URL; /callback stores the tokens encrypted.
//   3. processOutbox() then drains the queue every 5 minutes, oldest first, through the pushers in quickbooksSync.ts.
import { config } from '../config';
import { systemTx, withCompany } from '../db/pool';
import { decrypt, encrypt, sign, verify } from '../lib/crypto';
import { bad, forbidden } from '../lib/errors';
import type { Ctx } from '../services/ctx';
import { pushOne, qboHttp, type SyncEntity } from './quickbooksSync';

export type { SyncEntity };

const PROVIDER = 'quickbooks';
const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const SCOPE = 'com.intuit.quickbooks.accounting';

export async function queueSync(ctx: Pick<Ctx, 'c'>, entityType: SyncEntity, entityId: string, action: 'upsert' | 'payment' | 'void' | 'delete') {
  await ctx.c.query(`insert into sync_outbox (company_id, provider, entity_type, entity_id, action) values (my_company(), $1, $2, $3, $4)`, [PROVIDER, entityType, entityId, action]);
}

export const configured = () => !!(config.quickbooks.clientId && config.quickbooks.clientSecret && config.quickbooks.redirectUri);

export async function status(ctx: Ctx) {
  // Accounting connection details are for the office, not field crews.
  if (ctx.field) throw forbidden('QuickBooks is managed by the office');
  const r = (await ctx.c.query(`select status, realm_id, connected_at, last_sync_at from integration_connections where company_id = my_company() and provider = $1`, [PROVIDER])).rows[0];
  const pending = (await ctx.c.query(`select count(*)::int n from sync_outbox where company_id = my_company() and provider = $1 and status = 'pending'`, [PROVIDER])).rows[0].n;
  return { available: configured(), connected: r?.status === 'connected', realmId: r?.realm_id ?? null, connectedAt: r?.connected_at ?? null, lastSyncAt: r?.last_sync_at ?? null, pending };
}

export function connectUrl(ctx: Ctx) {
  if (!configured()) throw bad('QuickBooks live sync is coming after launch. Use the export files in Settings > Integrations for now.');
  const state = sign({ c: ctx.companyId, u: ctx.userId }, 900);
  const q = new URLSearchParams({ client_id: config.quickbooks.clientId, response_type: 'code', scope: SCOPE, redirect_uri: config.quickbooks.redirectUri, state });
  return { url: `${AUTH_URL}?${q}` };
}

async function tokenRequest(form: Record<string, string>) {
  const r = await qboHttp.fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${config.quickbooks.clientId}:${config.quickbooks.clientSecret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form),
  });
  if (!r.ok) throw bad('QuickBooks did not accept the connection. Try again.');
  return (await r.json()) as { access_token: string; refresh_token: string; expires_in: number; x_refresh_token_expires_in: number };
}

/** OAuth redirect target. Returns the company id it connected. */
export async function callback(code: string, state: string, realmId: string) {
  const s = verify<{ c: string }>(state);
  if (!s) throw bad('This QuickBooks link expired. Start the connection again.');
  const tok = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: config.quickbooks.redirectUri });
  const enc = encrypt(JSON.stringify({ ...tok, obtainedAt: Date.now() }));
  await withCompany(s.c, (c) => c.query(
    `insert into integration_connections (company_id, provider, status, realm_id, tokens_encrypted, connected_at) values (my_company(), $1, 'connected', $2, $3, now())
     on conflict (company_id, provider) do update set status = 'connected', realm_id = excluded.realm_id, tokens_encrypted = excluded.tokens_encrypted, connected_at = now()`,
    [PROVIDER, realmId, enc]));
  return s.c;
}

export async function disconnect(ctx: Ctx) {
  await ctx.c.query(`update integration_connections set status = 'disconnected', tokens_encrypted = null where company_id = my_company() and provider = $1`, [PROVIDER]);
  return true;
}

/** Fresh access token for a company (refreshes and re-stores when close to expiry). */
export async function accessToken(companyId: string) {
  return withCompany(companyId, async (c) => {
    const r = (await c.query(`select tokens_encrypted, realm_id from integration_connections where company_id = my_company() and provider = $1 and status = 'connected' for update`, [PROVIDER])).rows[0];
    if (!r?.tokens_encrypted) return null;
    const t = JSON.parse(decrypt(r.tokens_encrypted)) as { access_token: string; refresh_token: string; expires_in: number; obtainedAt: number };
    if (Date.now() < t.obtainedAt + (t.expires_in - 300) * 1000) return { token: t.access_token, realmId: r.realm_id as string };
    const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    await c.query(`update integration_connections set tokens_encrypted = $2 where company_id = my_company() and provider = $1`, [PROVIDER, encrypt(JSON.stringify({ ...fresh, obtainedAt: Date.now() }))]);
    return { token: fresh.access_token, realmId: r.realm_id as string };
  });
}

export async function processOutbox(limit = 50) {
  if (!configured()) return 0;
  const rows = (await systemTx((c) => c.query(
    `select o.id, o.company_id, o.entity_type, o.entity_id, o.action from sync_outbox o
     join integration_connections ic on ic.company_id = o.company_id and ic.provider = o.provider and ic.status = 'connected'
     where o.provider = $1 and o.status = 'pending' order by o.id limit $2`, [PROVIDER, limit]))).rows;
  let done = 0;
  for (const row of rows) {
    try {
      const auth = await accessToken(row.company_id);
      if (!auth) continue;
      const result = await pushOne(row.company_id, row.entity_type as SyncEntity, row.entity_id, row.action, auth);
      await withCompany(row.company_id, async (c) => {
        await c.query(`update sync_outbox set status = $2, processed_at = now(), attempts = attempts + 1, last_error = null where id = $1`, [row.id, result]);
        await c.query(`update integration_connections set last_sync_at = now() where company_id = my_company() and provider = $1`, [PROVIDER]);
      });
      done++;
    } catch (e) {
      await withCompany(row.company_id, (c) => c.query(`update sync_outbox set attempts = attempts + 1, last_error = $2, status = case when attempts >= 9 then 'failed' else status end where id = $1`, [row.id, (e as Error).message]));
    }
  }
  return done;
}
