import { describe, expect, it } from 'vitest';
import { clientIp, countryGate, ipListed } from '../src/lib/geo';

const countries: Record<string, string> = { '8.8.8.8': 'US', '77.90.185.243': 'LT', '77.90.185.244': 'LT', '49.36.0.1': 'IN' };
const gate = countryGate((ip) => countries[ip], ['US'], 2);
const req = (xff: string | undefined, peer = '10.88.0.1') => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: peer } }) as never;

describe('country gate', () => {
  it('takes the visitor address the outer proxy added, not one the visitor made up', () => {
    expect(clientIp('8.8.8.8, 77.90.185.243, 10.88.0.1', 'x', 2)).toBe('77.90.185.243');
    expect(clientIp('77.90.185.243, 10.88.0.1', 'x', 2)).toBe('77.90.185.243');
    expect(clientIp('77.90.185.243', 'x', 2)).toBe('77.90.185.243');
    expect(clientIp(undefined, '1.2.3.4', 2)).toBe('1.2.3.4');
  });
  it('lets US visitors in and turns others away', () => {
    expect(gate(req('8.8.8.8, 10.88.0.1'))).toBe(true);
    expect(gate(req('77.90.185.243, 10.88.0.1'))).toBe(false);
    expect(gate(req('8.8.8.8, 77.90.185.243, 10.88.0.1'))).toBe(false); // a faked US address doesn't help
  });
  it('lets through addresses with no country (inside Docker, private ranges)', () => {
    expect(gate(req(undefined, '10.88.0.5'))).toBe(true);
    expect(gate(req('192.168.1.5, 10.88.0.1'))).toBe(true);
  });
  it('lets listed addresses in from any country, and only those', () => {
    const open = countryGate((ip) => countries[ip], ['US'], 2, ['77.90.185.243']);
    expect(open(req('77.90.185.243, 10.88.0.1'))).toBe(true);
    expect(open(req('77.90.185.244, 10.88.0.1'))).toBe(false);
    expect(open(req('77.90.185.243, 49.36.0.1, 10.88.0.1'))).toBe(false); // a faked listed address doesn't help
  });
  it('matches exact addresses and IPv4 ranges', () => {
    expect(ipListed('49.36.10.20', ['49.36.0.0/16'])).toBe(true);
    expect(ipListed('49.37.10.20', ['49.36.0.0/16'])).toBe(false);
    expect(ipListed('2401:4900::1', ['2401:4900::1'])).toBe(true);
    expect(ipListed('49.36.10.20', ['nonsense/99', ''])).toBe(false);
  });
});
