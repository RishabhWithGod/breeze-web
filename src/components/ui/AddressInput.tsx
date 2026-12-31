// An address text field that suggests real addresses as you type (Google Places).
// Turned on by VITE_GOOGLE_PLACES_KEY at build time. Without a key, or if the lookup fails, it is a plain text input,
// so typing an address by hand always works. Drop-in for <input>: works with react-hook-form's register().
import { forwardRef, useEffect, useId, useRef, useState, type InputHTMLAttributes, type KeyboardEvent } from 'react';
import { MapPin } from 'lucide-react';
import { fetchPlaceAddress, fetchSuggestions, newSessionToken, type PlaceAddress, type PlaceSuggestion } from '@/lib/places';
import { request, useServer } from '@/api/http';

const KEY = ((import.meta.env.VITE_GOOGLE_PLACES_KEY as string | undefined) ?? '').trim();
export const addressLookupOn = KEY !== '';

// After the key is refused (bad key, billing off, over quota), stop asking for the rest of the visit and tell the operator once.
let lookupBroken = false;
function reportFailure(err: unknown) {
  const status = Number(/\((\d{3})\)/.exec(String((err as Error)?.message ?? ''))?.[1] ?? 0);
  if (status !== 400 && status !== 401 && status !== 403 && status !== 429) return; // network blips and aborts: keep trying
  if (lookupBroken) return;
  lookupBroken = true;
  if (useServer) request('POST', '/ops/client-alert', { kind: 'address-lookup', status }).catch(() => undefined);
}

export interface AddressInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** Called with the street, city, state and ZIP after the user picks a suggestion. */
  onPlace?: (address: PlaceAddress) => void;
  /** What goes in this field after a pick: the one-line address (default) or just the street, for forms with separate city/state/ZIP. */
  fill?: 'oneLine' | 'street';
}

function setNativeValue(input: HTMLInputElement, value: string) {
  // Set the value the way typing does, so React and react-hook-form see the change.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const AddressLookupInput = forwardRef<HTMLInputElement, AddressInputProps>(function AddressLookupInput({ onPlace, fill = 'oneLine', className, onChange, onBlur, onKeyDown, ...rest }, ref) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const [items, setItems] = useState<PlaceSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const token = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const inflight = useRef<AbortController>();
  const picking = useRef(false);

  useEffect(() => () => { clearTimeout(timer.current); inflight.current?.abort(); }, []);

  const lookup = (text: string) => {
    clearTimeout(timer.current);
    inflight.current?.abort();
    if (lookupBroken || text.trim().length < 3) { setItems([]); setOpen(false); return; }
    timer.current = setTimeout(async () => {
      const ctl = new AbortController();
      inflight.current = ctl;
      if (!token.current) token.current = newSessionToken();
      try {
        const list = await fetchSuggestions(text, { key: KEY, sessionToken: token.current, signal: ctl.signal });
        if (ctl.signal.aborted) return;
        setItems(list.slice(0, 5));
        setActive(-1);
        setOpen(list.length > 0 && document.activeElement === inputRef.current);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') { reportFailure(e); setItems([]); setOpen(false); }
      }
    }, 250);
  };

  const pick = async (s: PlaceSuggestion) => {
    const input = inputRef.current;
    setOpen(false);
    setItems([]);
    clearTimeout(timer.current);
    inflight.current?.abort();
    if (!input) return;
    picking.current = true;
    let address: PlaceAddress | null = null;
    try {
      address = await fetchPlaceAddress(s.placeId, { key: KEY, sessionToken: token.current || newSessionToken() });
    } catch (e) {
      reportFailure(e);
    }
    token.current = '';
    const fallback = s.text.replace(/,\s*(USA|United States)$/i, '');
    setNativeValue(input, address ? (fill === 'street' ? address.street : address.oneLine) || fallback : fill === 'street' ? s.main : fallback);
    picking.current = false;
    if (address) onPlace?.(address);
  };

  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (open && items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % items.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i <= 0 ? items.length - 1 : i - 1)); return; }
      if (e.key === 'Enter' && active >= 0) { e.preventDefault(); void pick(items[active]); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); return; }
    }
    onKeyDown?.(e);
  };

  return (
    <div className="addr-wrap">
      <input
        {...rest}
        ref={(el) => { inputRef.current = el; if (typeof ref === 'function') ref(el); else if (ref) ref.current = el; }}
        type="text"
        className={className}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        onChange={(e) => { onChange?.(e); if (!picking.current) lookup(e.target.value); }}
        onBlur={(e) => { setOpen(false); onBlur?.(e); }}
        onFocus={(e) => { if (items.length) setOpen(true); rest.onFocus?.(e); }}
        onKeyDown={keys}
      />
      {open && (
        <div className="addr-menu" role="listbox" id={listId} onMouseDown={(e) => e.preventDefault()}>
          {items.map((s, i) => (
            <div key={s.placeId} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={`addr-opt${i === active ? ' on' : ''}`} onMouseEnter={() => setActive(i)} onClick={() => void pick(s)}>
              <MapPin size={14} className="addr-pin" aria-hidden />
              <span><b>{s.main}</b>{s.secondary && <span className="muted"> {s.secondary}</span>}</span>
            </div>
          ))}
          <div className="addr-attr">Powered by Google</div>
        </div>
      )}
    </div>
  );
});

/** Text input for a street address, with address suggestions when address lookup is set up. */
export const AddressInput = forwardRef<HTMLInputElement, AddressInputProps>(function AddressInput({ onPlace, fill, ...props }, ref) {
  if (!addressLookupOn) return <input ref={ref} type="text" {...props} />;
  return <AddressLookupInput ref={ref} onPlace={onPlace} fill={fill} {...props} />;
});
