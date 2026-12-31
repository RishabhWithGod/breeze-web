// Address lookup through Google Places (the "Places API (New)" web service).
// Pure functions only (no build-time settings here) so the API's test suite can check them.
// The key comes from VITE_GOOGLE_PLACES_KEY, read in components/ui/AddressInput.tsx. Restrict the key to your site's address (HTTP referrer) and to the Places API (New) in Google Cloud.

export interface PlaceSuggestion {
  placeId: string;
  /** Full text, e.g. "123 Main St, Columbus, OH, USA" */
  text: string;
  /** Street part, e.g. "123 Main St" */
  main: string;
  /** City/state part, e.g. "Columbus, OH, USA" */
  secondary: string;
}

export interface PlaceAddress {
  /** One-line address as Google formats it, e.g. "123 Main St, Columbus, OH 43215, USA" */
  formatted: string;
  /** Short one-line address without the country, e.g. "123 Main St, Columbus, OH 43215" */
  oneLine: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  country: string;
}

export interface AddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

type Fetch = typeof fetch;

const BASE = 'https://places.googleapis.com/v1';

/** A fresh session token. Google bills the suggestions and the final details lookup as one session when they share it. */
export function newSessionToken(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Turns Google's address components into the street / city / state / ZIP fields the app stores. */
export function parseAddressComponents(components: AddressComponent[] | undefined, formatted = ''): PlaceAddress {
  const find = (type: string, short = false) => {
    const c = (components ?? []).find((x) => x.types?.includes(type));
    return (short ? c?.shortText ?? c?.longText : c?.longText ?? c?.shortText) ?? '';
  };
  const number = find('street_number');
  const route = find('route', true);
  const sub = find('subpremise');
  let street = [number, route].filter(Boolean).join(' ');
  if (sub) street += ` ${/^\d/.test(sub) ? '#' : ''}${sub}`;
  if (!street) street = find('premise') || find('point_of_interest') || find('establishment') || formatted.split(',')[0]?.trim() || '';
  const city = find('locality') || find('postal_town') || find('sublocality_level_1') || find('sublocality') || find('administrative_area_level_3') || find('administrative_area_level_2');
  const state = find('administrative_area_level_1', true);
  const zip = find('postal_code');
  const country = find('country', true);
  const oneLine = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') || formatted;
  return { formatted: formatted || oneLine, oneLine, street, city, state, zip, country };
}

interface AutocompleteResponse {
  suggestions?: Array<{
    placePrediction?: {
      placeId?: string;
      text?: { text?: string };
      structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
    };
  }>;
}

/** Address suggestions for what the user has typed so far. Returns [] for short input. */
export async function fetchSuggestions(
  input: string,
  opts: { key: string; sessionToken: string; regions?: string[]; signal?: AbortSignal; fetchImpl?: Fetch },
): Promise<PlaceSuggestion[]> {
  const q = input.trim();
  if (q.length < 3 || !opts.key) return [];
  const res = await (opts.fetchImpl ?? fetch)(`${BASE}/places:autocomplete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': opts.key },
    body: JSON.stringify({
      input: q,
      sessionToken: opts.sessionToken,
      includedRegionCodes: opts.regions ?? ['us'],
      includedPrimaryTypes: ['street_address', 'premise', 'subpremise', 'route', 'establishment'],
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`Address lookup failed (${res.status})`);
  const data = (await res.json()) as AutocompleteResponse;
  return (data.suggestions ?? [])
    .map((s) => s.placePrediction)
    .filter((p): p is NonNullable<typeof p> => !!p?.placeId)
    .map((p) => ({
      placeId: p.placeId!,
      text: p.text?.text ?? '',
      main: p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
      secondary: p.structuredFormat?.secondaryText?.text ?? '',
    }));
}

/** The full address of a chosen suggestion, split into street / city / state / ZIP. Ends the billing session. */
export async function fetchPlaceAddress(
  placeId: string,
  opts: { key: string; sessionToken: string; signal?: AbortSignal; fetchImpl?: Fetch },
): Promise<PlaceAddress> {
  const url = `${BASE}/places/${encodeURIComponent(placeId)}?sessionToken=${encodeURIComponent(opts.sessionToken)}`;
  const res = await (opts.fetchImpl ?? fetch)(url, {
    headers: { 'X-Goog-Api-Key': opts.key, 'X-Goog-FieldMask': 'formattedAddress,addressComponents' },
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`Address lookup failed (${res.status})`);
  const data = (await res.json()) as { formattedAddress?: string; addressComponents?: AddressComponent[] };
  return parseAddressComponents(data.addressComponents, data.formattedAddress ?? '');
}
