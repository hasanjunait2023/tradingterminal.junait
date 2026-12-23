// Error boundary (robustness audit 2026-12-23): one malformed engine payload
// or lazy-chunk failure used to throw during render and blank the whole app.
// Every dock panel, the mobile tabs, the AI column and the app root now sit
// behind this boundary: the failing surface stops with a calm, honest card
// (design system: muted placeholder, no warning colour, no banner over the
// chart, nothing blinks) and the rest of the terminal keeps working.
// Recovery is explicit: Retry remounts the surface (fresh fetch on mount);
// if the payload is still unreadable it stops again and says so — no silent
// auto-retry loop. The app-level card offers Reload instead.
import { Component, type ReactNode } from 'react';
import { boundaryCopy, errorDetail } from '../lib/payload';

interface Props {
  /** Human panel name, e.g. "Positions". Shown in the stopped card. */
  name: string;
  /** App root: full-screen card + Reload instead of panel Retry. */
  appLevel?: boolean;
  children: ReactNode;
}
interface State { error: unknown; attempt: number }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error };
  }

  componentDidCatch(error: unknown) {
    // Console only: the card in place is the user signal. No toast, no
    // warnings-centre entry per render throw, no sound (alerts stay OFF).
    console.error(`[error-boundary] ${this.props.name} stopped drawing:`, error);
  }

  private retry = () => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  render() {
    const { error, attempt } = this.state;
    if (error === null) {
      // key by attempt so Retry is a true remount (effects refetch), not a
      // re-render of the same broken state.
      return <div key={attempt} className="error-boundary-host">{this.props.children}</div>;
    }
    const copy = boundaryCopy(this.props.name, !!this.props.appLevel);
    return (
      <div className={this.props.appLevel ? 'error-boundary app-level' : 'error-boundary'} role="alert">
        <div className="error-boundary-card">
          <b>{copy.title}</b>
          <p>{copy.body}</p>
          {attempt > 0 && !this.props.appLevel && (
            <p className="muted">Retry {attempt} stopped the same way — the data behind this panel is still unreadable.</p>
          )}
          <div className="error-boundary-actions">
            {this.props.appLevel
              ? <button type="button" className="primary" onClick={() => location.reload()}>Reload the app</button>
              : <button type="button" onClick={this.retry}>Retry {this.props.name}</button>}
          </div>
          <details className="error-boundary-detail">
            <summary>Error detail</summary>
            <code>{errorDetail(error)}</code>
          </details>
        </div>
      </div>
    );
  }
}
