import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  sub?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'narrow' | 'wide';
}

export function Modal({ open, onClose, title, sub, children, footer, size }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Callers often pass a new onClose on every render. Keep it in a ref so the effect below runs only when the dialog
  // opens or closes; re-running it on every render moved focus back to the first field and the opener, which shut an
  // open dropdown (Safari) the moment anything on the page re-rendered.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    // Escape closes; Tab stays inside the dialog; focus goes back to what opened it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      if (e.key !== 'Tab' || !ref.current) return;
      const f = [...ref.current.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')];
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector<HTMLElement>('input:not([type=hidden]):not([readonly]), select, textarea') ?? ref.current;
    first?.focus();
    return () => { document.removeEventListener('keydown', onKey); back?.focus?.(); };
  }, [open]);
  if (!open) return null;
  return createPortal(
    // A click outside closes only dialogs with nothing to type in. A form keeps what was typed until Cancel, the X or Esc.
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !ref.current?.querySelector('input:not([type=hidden]), textarea, select')) onClose(); }}>
      <div className={`modal ${size ?? ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={ref}>
        <div className="modal-head">
          <div style={{ flex: 1 }}>
            <h2 id={titleId}>{title}</h2>
            {sub && <div className="sub">{sub}</div>}
          </div>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/* Promise-based confirm dialog: `if (await confirm({...})) doIt()` */
interface ConfirmOpts { title: string; body?: ReactNode; confirmLabel?: string; cancelLabel?: string; danger?: boolean }
const ConfirmCtx = createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setState({ ...o, resolve })), []);
  const close = (v: boolean) => { state?.resolve(v); setState(null); };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      <Modal
        open={!!state}
        onClose={() => close(false)}
        title={state?.title}
        size="narrow"
        footer={<>
          <button className="btn btn-secondary" onClick={() => close(false)} autoFocus={!!state?.danger}>{state?.cancelLabel ?? 'Cancel'}</button>
          <button className={`btn ${state?.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => close(true)} autoFocus={!state?.danger}>{state?.confirmLabel ?? 'Confirm'}</button>
        </>}
      >
        <div className="muted">{state?.body}</div>
      </Modal>
    </ConfirmCtx.Provider>
  );
}
