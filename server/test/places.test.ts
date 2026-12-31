// The browser's address lookup helpers (src/lib/places.ts): request shapes and turning Google's answer into our fields.
import { describe, expect, it, vi } from 'vitest';
import { fetchPlaceAddress, fetchSuggestions, newSessionToken, parseAddressComponents } from '@/lib/places';

const columbus = [
  { longText: '123', shortText: '123', types: ['street_number'] },
  { longText: 'North High Street', shortText: 'N High St', types: ['route'] },
  { longText: 'Columbus', shortText: 'Columbus', types: ['locality', 'political'] },
  { longText: 'Franklin County', shortText: 'Franklin County', types: ['administrative_area_level_2', 'political'] },
  { longText: 'Ohio', shortText: 'OH', types: ['administrative_area_level_1', 'political'] },
  { longText: 'United States', shortText: 'US', types: ['country', 'political'] },
  { longText: '43215', shortText: '43215', types: ['postal_code'] },
  { longText: '1234', shortText: '1234', types: ['postal_code_suffix'] },
];

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

describe('parseAddressComponents', () => {
  it('splits a street address into street, city, state and ZIP', () => {
    const a = parseAddressComponents(columbus, '123 N High St, Columbus, OH 43215, USA');
    expect(a).toEqual({
      formatted: '123 N High St, Columbus, OH 43215, USA', oneLine: '123 N High St, Columbus, OH 43215',
      street: '123 N High St', city: 'Columbus', state: 'OH', zip: '43215', country: 'US',
    });
  });

  it('keeps a suite number with the street', () => {
    expect(parseAddressComponents([...columbus, { longText: '200', types: ['subpremise'] }]).street).toBe('123 N High St #200');
    expect(parseAddressComponents([...columbus, { longText: 'Suite B', types: ['subpremise'] }]).street).toBe('123 N High St Suite B');
  });

  it('falls back sensibly when parts are missing', () => {
    const township = parseAddressComponents([
      { longText: 'Plain Township', types: ['administrative_area_level_3'] },
      { longText: 'Ohio', shortText: 'OH', types: ['administrative_area_level_1'] },
    ], 'Easton Town Center, Plain Township, OH, USA');
    expect(township).toMatchObject({ street: 'Easton Town Center', city: 'Plain Township', state: 'OH', zip: '' });
    expect(parseAddressComponents(undefined, 'Somewhere').oneLine).toBe('Somewhere');
  });
});

describe('fetchSuggestions', () => {
  it('asks Google with the key and session token and returns the suggestions', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => json({
      suggestions: [
        { placePrediction: { placeId: 'p1', text: { text: '123 N High St, Columbus, OH, USA' }, structuredFormat: { mainText: { text: '123 N High St' }, secondaryText: { text: 'Columbus, OH, USA' } } } },
        { queryPrediction: { text: { text: 'high street' } } },
      ],
    }));
    const list = await fetchSuggestions(' 123 N High ', { key: 'k', sessionToken: 't', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(list).toEqual([{ placeId: 'p1', text: '123 N High St, Columbus, OH, USA', main: '123 N High St', secondary: 'Columbus, OH, USA' }]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect((init!.headers as Record<string, string>)['X-Goog-Api-Key']).toBe('k');
    expect(JSON.parse(init!.body as string)).toMatchObject({ input: '123 N High', sessionToken: 't', includedRegionCodes: ['us'] });
  });

  it('does not call Google for short input or without a key', async () => {
    const fetchImpl = vi.fn();
    expect(await fetchSuggestions('12', { key: 'k', sessionToken: 't', fetchImpl })).toEqual([]);
    expect(await fetchSuggestions('123 Main', { key: '', sessionToken: 't', fetchImpl })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws with the status when Google refuses, so the field can fall back to plain text', async () => {
    const fetchImpl = vi.fn(async () => json({ error: {} }, 403));
    await expect(fetchSuggestions('123 Main', { key: 'k', sessionToken: 't', fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow('(403)');
  });
});

describe('fetchPlaceAddress', () => {
  it('asks only for the address fields and ends the session', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => json({ formattedAddress: '123 N High St, Columbus, OH 43215, USA', addressComponents: columbus }));
    const a = await fetchPlaceAddress('p 1', { key: 'k', sessionToken: 't', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(a).toMatchObject({ street: '123 N High St', city: 'Columbus', state: 'OH', zip: '43215' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places/p%201?sessionToken=t');
    expect((init!.headers as Record<string, string>)['X-Goog-FieldMask']).toBe('formattedAddress,addressComponents');
  });
});

describe('newSessionToken', () => {
  it('makes a different token each time', () => {
    expect(newSessionToken()).not.toBe(newSessionToken());
  });
});
