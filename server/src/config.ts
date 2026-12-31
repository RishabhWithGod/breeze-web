// Settings come from the environment (see .env.example). Missing secrets fail fast in production.
import { readFileSync, existsSync } from 'node:fs';

// Minimal .env loader so `npm run dev` works without extra tooling. Real env vars win.
for (const file of ['.env', '.env.local']) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const env = process.env;
const isProd = env.NODE_ENV === 'production';
const str = (k: string, dev: string) => {
  const v = env[k];
  if (v) return v;
  if (isProd && !dev.startsWith('optional:')) throw new Error(`${k} must be set in production`);
  return dev.replace(/^optional:/, '');
};
const bool = (k: string, d: boolean) => (env[k] === undefined ? d : /^(1|true|yes)$/i.test(env[k]!));

export const config = {
  isProd,
  port: Number(env.PORT ?? 4000),
  host: env.HOST ?? '127.0.0.1',
  /** The web app's public URL. Used for links in emails and for CORS. */
  appUrl: env.APP_URL ?? 'http://localhost:5173',
  /** This API's public URL (signed file links, PDF links). Behind Nginx this is usually APP_URL + /api. */
  apiUrl: env.API_URL ?? `http://localhost:${env.PORT ?? 4000}`,
  corsOrigins: (env.CORS_ORIGINS ?? env.APP_URL ?? 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
  databaseUrl: str('DATABASE_URL', 'postgres://breeze:breeze@localhost:5432/breeze'),
  /** Signs file links, PDF share links and anything else the API hands out. 32+ random bytes. */
  secret: str('APP_SECRET', 'dev-secret-change-me-dev-secret-change-me'),
  /** Shared with the Python AI service. Requests to /internal must carry an HMAC made with it. */
  internalSecret: str('AI_INTERNAL_SECRET', 'dev-internal-secret'),
  sessionDays: Number(env.SESSION_DAYS ?? 30),
  cookieSecure: bool('COOKIE_SECURE', isProd),
  storage: {
    driver: (env.STORAGE_DRIVER ?? (env.S3_ENDPOINT ? 's3' : 'local')) as 's3' | 'local',
    localDir: env.STORAGE_DIR ?? './storage',
    /** MinIO: http://127.0.0.1:9000. Leave unset with STORAGE_DRIVER=s3 to use Amazon S3 in S3_REGION. */
    endpoint: env.S3_ENDPOINT ?? '',
    region: env.S3_REGION ?? 'us-east-1',
    accessKey: env.S3_ACCESS_KEY ?? '',
    secretKey: env.S3_SECRET_KEY ?? '',
    /** Drawings and AI results (shared with the Python service). */
    bucketDrawings: env.S3_BUCKET ?? 'drawings',
    bucketField: env.S3_BUCKET_FIELD ?? 'field',
  },
  maxUploadMb: Number(env.MAX_UPLOAD_MB ?? 250),
  mail: {
    /** e.g. smtp://user:pass@smtp.postmarkapp.com:587. Unset: emails are printed to the log instead of sent. */
    smtpUrl: env.SMTP_URL ?? '',
    from: env.MAIL_FROM ?? 'Breeze.Ai <no-reply@breeze.ai>',
  },
  /** Where problems with the outside AI service are emailed (they are never shown in the app). */
  ops: { alertEmail: env.OPS_ALERT_EMAIL ?? '' },
  ai: {
    /** The Python service's sync helpers (measure). Unset: measuring stays in the browser. */
    serviceUrl: env.AI_SERVICE_URL ?? '',
    /** Runs the built-in takeoff simulator inside the API until the Python service is live. */
    simulator: bool('AI_SIMULATOR', !isProd),
    staleAfterMin: Number(env.AI_STALE_AFTER_MIN ?? 30),
    /** Custom AI over HTTP: base URL of the Python extraction API (POST /api/v1/electrical/extract). Unset in production: Custom AI jobs
     * are left for the services/custom-ai queue worker. In development it defaults to the local Python API. */
    customApiUrl: (env.AI_CUSTOM_API_URL ?? (isProd ? '' : 'http://127.0.0.1:8000')).replace(/\/+$/, ''),
    /** Optional key for that API, sent as a Bearer token. */
    customApiKey: env.AI_CUSTOM_API_KEY ?? '',
    /** Where the Python API's raw answer is saved when a Custom AI run succeeds (and printed in the terminal). Default: the
     * repo's `response/` folder outside production; in production nothing is saved unless this is set. Set to `off` to disable. */
    responseDir: (env.AI_RESPONSE_DIR ?? (isProd ? '' : '../response')).trim(),
    /** How long one Custom AI run may take end to end. */
    customApiTimeoutMin: Number(env.AI_CUSTOM_API_TIMEOUT_MIN ?? 30),
    /** Which takeoff AIs this server offers: 'prebuilt' (services/ai) and/or 'custom' (services/custom-ai). Live runs prebuilt only. */
    engines: (env.AI_ENGINES ?? 'prebuilt,custom').split(',').map((s) => s.trim()).filter(Boolean),
  },
  quickbooks: {
    clientId: env.QBO_CLIENT_ID ?? '',
    clientSecret: env.QBO_CLIENT_SECRET ?? '',
    redirectUri: env.QBO_REDIRECT_URI ?? '',
    environment: (env.QBO_ENVIRONMENT ?? 'sandbox') as 'sandbox' | 'production',
  },
  payments: {
    /** Post-launch: set to 'stripe' with STRIPE_SECRET_KEY to take card payments. */
    provider: (env.PAYMENT_PROVIDER ?? 'manual') as 'manual' | 'stripe',
    stripeSecretKey: env.STRIPE_SECRET_KEY ?? '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
    /** Signing secret of the second webhook in Stripe, the one for events on connected accounts (clients paying invoices). Payments are still recorded without it, a few minutes later. */
    stripeConnectWebhookSecret: env.STRIPE_CONNECT_WEBHOOK_SECRET ?? '',
    /** Clients paying invoices online. Off until ONLINE_PAYMENTS=on, so it stays hidden until Stripe Connect is turned on and tested. */
    onlineInvoices: env.ONLINE_PAYMENTS === 'on',
    /** Breeze's share of each invoice payment, in percent. 0: the contractor keeps it all, less Stripe's own fee. */
    platformFeePct: Math.min(20, Math.max(0, Number(env.STRIPE_PLATFORM_FEE_PCT ?? 0) || 0)),
  },
  /** Phone notifications to managers (crew alerts) through Expo's push service. Off in tests. */
  push: {
    enabled: bool('PUSH_NOTIFICATIONS', env.NODE_ENV !== 'test' && !env.VITEST),
    url: env.EXPO_PUSH_URL ?? 'https://exp.host/--/api/v2/push/send',
    /** Only needed when "enhanced push security" is on for the Expo project. */
    accessToken: env.EXPO_ACCESS_TOKEN ?? '',
    /** For the Flutter Admin app: the Firebase service account JSON (or base64 of it). Without it, Firebase phones get no push. */
    fcmServiceAccount: env.FCM_SERVICE_ACCOUNT ?? '',
  },
  logLevel: env.LOG_LEVEL ?? (isProd ? 'info' : 'debug'),
};
export type Config = typeof config;
