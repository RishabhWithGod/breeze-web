// Country gate: with ALLOW_COUNTRIES set (e.g. "US"), the site doesn't exist for visitors from anywhere else: every
// page, file and API call answers 404. Caddy asks GET /internal/gate before serving anything (forward_auth).
// Production sets it; other servers leave it empty and nothing is checked. The country comes from a GeoLite2
// Country database (GEOIP_DB). Addresses the database doesn't know (private ranges, Docker) are let through.
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Reader, type CountryResponse } from 'mmdb-lib';

/** The visitor's address. Each proxy in front of the API appends the address it saw to X-Forwarded-For, so with
 *  `hops` proxies (Apache, then Caddy) the visitor is `hops` from the end. Anything further left was sent by the
 *  visitor and can be made up. With fewer entries than that, the first one is the best there is. */
export function clientIp(xff: string | string[] | undefined, peer: string, hops: number): string {
  const list = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return peer;
  return list[Math.max(0, list.length - hops)];
}

export type CountryOf = (ip: string) => string | undefined;

/** True when `ip` matches one of `list`: an exact address, or an IPv4 range like 49.36.0.0/16. */
export function ipListed(ip: string, list: string[]): boolean {
  const v4 = (s: string) => {
    const p = s.split('.').map(Number);
    return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : undefined;
  };
  const a = v4(ip);
  return list.some((entry) => {
    const [base, bits] = entry.split('/');
    if (bits === undefined) return base.toLowerCase() === ip.toLowerCase();
    const b = v4(base), n = Number(bits);
    if (a === undefined || b === undefined || !Number.isInteger(n) || n < 0 || n > 32) return false;
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return ((a & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

/** `allowIps` (ALLOW_IPS) lets particular visitors in from anywhere, e.g. one developer abroad. */
export function countryGate(countryOf: CountryOf, allow: string[], hops: number, allowIps: string[] = []) {
  return (req: Pick<FastifyRequest, 'headers' | 'socket'>): boolean => {
    const ip = clientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress ?? '', hops).replace(/^::ffff:/, '');
    if (allowIps.length && ipListed(ip, allowIps)) return true;
    const cc = countryOf(ip);
    return !cc || allow.includes(cc);
  };
}

export function registerCountryGate(app: FastifyInstance) {
  const allow = (process.env.ALLOW_COUNTRIES ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  let allowed: (req: Pick<FastifyRequest, 'headers' | 'socket'>) => boolean = () => true;
  // Caddy's question for every request (2xx lets it through); with the gate off, everyone gets in.
  app.get('/internal/gate', async (req, reply) => reply.status(allowed(req) ? 204 : 404).send(allowed(req) ? undefined : 'Not found'));
  if (!allow.length) return;
  const file = process.env.GEOIP_DB || '/geoip/GeoLite2-Country.mmdb';
  let reader: Reader<CountryResponse>;
  try {
    reader = new Reader<CountryResponse>(readFileSync(file));
  } catch (err) {
    // Without the database the gate can't tell, and shutting everyone out would take the site down.
    app.log.error({ err, file }, 'country gate is OFF: the GeoIP database could not be read');
    return;
  }
  const hops = Math.max(1, Number(process.env.PROXY_HOPS ?? 2) || 2);
  const allowIps = (process.env.ALLOW_IPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  allowed = countryGate((ip) => {
    try { return reader.get(ip)?.country?.iso_code; } catch { return undefined; }
  }, allow, hops, allowIps);
  app.log.info({ allow, allowIps: allowIps.length, file, hops }, 'country gate on');
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/internal/') || req.url === '/api/health') return;
    if (!allowed(req)) return reply.status(404).send({ error: 'Not found' });
  });
}
