// Shared modal focus behaviour (UI/UX follow-through P1): every aria-modal
// dialog traps Tab, closes on Escape, and returns focus to the control that
// opened it. Before this each dialog hand-rolled Escape (or nothing) and
// keyboard focus could walk out behind the backdrop, then land on <body>.
//
// Nested dialogs (P2 repair): open dialogs register on a shared stack and
// only the topmost one answers Escape/Tab. Without this, Escape in the
// Journal screenshot lightbox also closed the Journal modal underneath
// (both window listeners fired), and Tab was trapped twice, once per layer.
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

/**
 * Insert `entry` into the dialog stack (bottom -> top). The newest dialog is
 * topmost, except it must sit below any already-open dialog nested inside
 * it: effects run child-first when a whole tree mounts at once, so plain
 * registration order would put the outer dialog on top. `contains(outer,
 * inner)` decides nesting (DOM containment in the hook, faked in tests).
 */
export function insertDialogEntry<T>(stack: T[], entry: T, contains: (outer: T, inner: T) => boolean): void {
  let i = stack.length;
  while (i > 0 && contains(entry, stack[i - 1]!)) i--;
  stack.splice(i, 0, entry);
}

/** Only the topmost open dialog handles Escape/Tab; the rest stay silent. */
export function isTopmostDialog<T>(stack: T[], entry: T): boolean {
  return stack.length > 0 && stack[stack.length - 1] === entry;
}

interface DialogEntry { root: HTMLElement }
const dialogStack: DialogEntry[] = [];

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
 * When dialogs nest, only the topmost layer's handler acts; closing it
 * hands Escape/Tab back to the layer below.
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
    const entry: DialogEntry = { root };
    insertDialogEntry(dialogStack, entry, (outer, inner) => outer.root !== inner.root && outer.root.contains(inner.root));
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!root.contains(document.activeElement)) {
      const first = root.querySelector<HTMLElement>('[data-dialog-autofocus]') ?? focusables(root)[0] ?? root;
      first.focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      // A dialog underneath another one never answers: one Escape closes
      // one layer, and Tab is trapped by the top layer alone.
      if (!isTopmostDialog(dialogStack, entry)) return;
      if (e.key === 'Escape' && escape) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        close.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables(root);
      const next = wrapFocusIndex(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      // Always claim Tab while modal: focus must never leave behind the backdrop.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      (next >= 0 ? items[next] : root).focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const i = dialogStack.indexOf(entry);
      if (i >= 0) dialogStack.splice(i, 1);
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
