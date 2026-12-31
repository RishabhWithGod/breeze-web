import { ArrowLeft, ArrowRight, Check, X } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import './flow.css';

const STEPS = ['Upload drawing', 'AI reads it', 'Check items', 'Get estimate'];

/** A navigation button: a link when it has `to`, else a button. */
export interface FlowAction { label: ReactNode; to?: string; onClick?: () => void; disabled?: boolean; icon?: ReactNode }

function Act({ a, className, lead, trail }: { a: FlowAction; className: string; lead?: ReactNode; trail?: ReactNode }) {
  const body = <>{a.icon ?? lead}<span>{a.label}</span>{trail}</>;
  if (a.to && !a.disabled) return <Link className={className} to={a.to}>{body}</Link>;
  return <button type="button" className={className} onClick={a.onClick} disabled={a.disabled}>{body}</button>;
}

/**
 * The takeoff wizard header: where you are (Upload, AI reads it, Check items, Get estimate),
 * what to do now in plain words, and big Back / Cancel / Next buttons.
 */
export default function TakeoffFlow({ current, hint, back, next, cancel }: {
  current: 0 | 1 | 2 | 3 | 4;
  /** One plain sentence: what to do on this page. */
  hint?: ReactNode;
  back?: FlowAction;
  next?: FlowAction;
  cancel?: FlowAction;
}) {
  const step = Math.min(current, STEPS.length - 1) + 1;
  const nav = back || next || cancel || hint;
  return (
    <section className="flow-card" aria-label="Takeoff steps">
      <nav className="flow-steps" aria-label="Takeoff progress">
        {STEPS.map((s, i) => {
          const state = i < current ? 'done' : i === current ? 'on' : '';
          return (
            <Fragment key={s}>
              <div className={`fs ${state}`} aria-current={i === current ? 'step' : undefined}>
                <i>{i < current ? <Check size={15} strokeWidth={3} /> : i + 1}</i><span>{s}</span>
              </div>
              {i < STEPS.length - 1 && <div className={`ln ${i < current ? 'done' : ''}`} />}
            </Fragment>
          );
        })}
      </nav>
      {nav && (
        <div className="flow-nav">
          <div className="flow-back">
            {back && <Act a={back} className="btn btn-secondary btn-lg flow-btn" lead={<ArrowLeft size={18} />} />}
          </div>
          <div className="flow-hint">
            <span className="flow-k">{current >= STEPS.length ? 'All steps done' : `Step ${step} of ${STEPS.length}`}</span>
            {hint && <span className="flow-t">{hint}</span>}
          </div>
          <div className="flow-fwd">
            {cancel && <Act a={cancel} className="btn btn-ghost btn-lg flow-btn flow-cancel" lead={<X size={18} />} />}
            {next && <Act a={next} className="btn btn-primary btn-lg flow-btn flow-next" trail={<ArrowRight size={18} />} />}
          </div>
        </div>
      )}
    </section>
  );
}
