// Shared modal focus behaviour (UI/UX follow-through P1): every aria-modal
// dialog traps Tab, closes on Escape, and returns focus to the control that
// opened it. Before this each dialog hand-rolled Escape (or nothing) and
// keyboard focus could walk out behind the backdrop, then land on <body>.
import { useEffect, useRef, type RefObject } from 'react';

export const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), ' +
  'textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Index Tab should move to, wrapping at both ends. -1 = nothing focusable.
 *  `current` is the index of the focused element, or -1 when focus is on the
 *  dialog shell / outside the list. */
export function wrapFocusIndex(count: number, current: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return shift ? count - 1 : 0;
  return (current + (shift ? -1 : 1) + count) % count;
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
}

/**
 * Wire a modal card: initial focus (an existing autoFocus inside wins, then
 * [data-dialog-autofocus], then the first control, then the card itself —
 * give the card tabIndex={-1}), Tab trap, Escape to close, focus returned
 * to the opener on unmount. The key handler sits on window in the bubble
 * phase, so an inner field that handles Escape itself (and stops
 * propagation, e.g. clearing a search box) still wins over closing.
 */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
  opts: { escape?: boolean; active?: boolean } = {},
): void {
  const close = useRef(onClose);
  close.current = onClose;
  const escape = opts.escape !== false;
  const active = opts.active !== false;
  useEffect(() => {
    if (!active) return;
    const root = ref.current;
    if (!root) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!root.contains(document.activeElement)) {
      const first = root.querySelector<HTMLElement>('[data-dialog-autofocus]') ?? focusables(root)[0] ?? root;
      first.focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && escape) {
        e.preventDefault();
        e.stopPropagation();
        close.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables(root);
      const next = wrapFocusIndex(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      // Always claim Tab while modal: focus must never leave behind the backdrop.
      e.preventDefault();
      (next >= 0 ? items[next] : root).focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      // Return focus to the opener, unless focus already moved somewhere
      // deliberate outside the (now closing) dialog.
      const active = document.activeElement;
      if (opener?.isConnected && (active === document.body || root.contains(active))) {
        opener.focus({ preventScroll: true });
      }
    };
    // Re-runs only when a toggled dialog opens/closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}
