import { useRef, useState } from 'react';
import { useDialogFocus } from './dialogFocus';
import {
  ONBOARDING_KEY, TOUR_STEPS, isLastStep, serializeDismissed, shouldShowTour, stepTo,
} from './onboarding';
import './onboarding.css';

// First-run tour (dismissible): shows once until dismissed, then never again
// for this tour version. Every exit — Skip, ×, Esc, backdrop click, Done on
// the last step — persists the dismissal. It is a plain modal card, not a
// spotlight overlay: no measuring or chasing panels, so it cannot lag, blink
// or break when a layout does not contain the panel a step talks about.
export function OnboardingTour() {
  const [show, setShow] = useState(() => {
    try { return shouldShowTour(localStorage.getItem(ONBOARDING_KEY)); }
    catch { return false; } // storage unavailable: never block the terminal
  });
  const [step, setStep] = useState(0);

  const dismiss = () => {
    try { localStorage.setItem(ONBOARDING_KEY, serializeDismissed(Date.now())); } catch { /* session-only */ }
    setShow(false);
  };

  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, dismiss, { active: show });

  if (!show) return null;
  const s = TOUR_STEPS[step];
  const last = isLastStep(step);
  return (
    <div className="modal onboarding" onClick={dismiss}>
      <div ref={cardRef} tabIndex={-1} className="modal-card onboarding-card" role="dialog" aria-modal="true"
        aria-labelledby="onboarding-title" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar">
          <b id="onboarding-title">{s.title}</b>
          <button aria-label="Dismiss tour" title="Dismiss tour" onClick={dismiss}>✕</button>
        </div>
        <p className="onboarding-body">{s.body}</p>
        <div className="onboarding-dots" aria-label={`Step ${step + 1} of ${TOUR_STEPS.length}`}>
          {TOUR_STEPS.map((t, i) => (
            <button key={t.id} type="button" className={i === step ? 'on' : ''}
              aria-label={`Go to step ${i + 1}: ${t.title}`} aria-current={i === step || undefined}
              onClick={() => setStep(i)} />
          ))}
        </div>
        <div className="modal-actions onboarding-actions">
          <span className="muted">Step {step + 1} of {TOUR_STEPS.length}</span>
          <span className="spacer" />
          {!last && <button onClick={dismiss}>Skip tour</button>}
          {step > 0 && <button onClick={() => setStep(stepTo(step, -1))}>Back</button>}
          {last
            ? <button className="primary" autoFocus onClick={dismiss}>Done</button>
            : <button className="primary" autoFocus onClick={() => setStep(stepTo(step, 1))}>Next</button>}
        </div>
      </div>
    </div>
  );
}
