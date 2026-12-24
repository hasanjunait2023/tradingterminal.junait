// Multi-window persistence guard (Vela Dec 2026 behaviour, host-side):
// an OLDER window must not overwrite drawings saved by a NEWER window.
//
// The chart document (Vela `persist`), the chart tabs (which carry captured
// workspace documents with their drawings), link toggles and drawing
// favourites all live in localStorage, shared by every window of the app.
// Without a guard, a window opened earlier holds a stale document in memory
// and its next debounced save silently replaces whatever a newer window
// drew. This guard stamps every write with {savedAt, writer} in an envelope
// around the raw value and refuses a write when storage already holds a
// NEWER save from ANOTHER window that this instance never loaded. The
// refused window keeps working in memory; reloading it adopts the newer
// document and writes flow again. There is deliberately no merge: the
// document is opaque, and a union would resurrect deleted drawings.
//
// Same-window instances (main chart panel + grid panel) share one writer id,
// so their long-standing last-writer-wins behaviour inside one window is
// unchanged. Legacy raw values (pre-guard) read back as-is with savedAt 0,
// so the first guarded write migrates them. Storage failures fail closed
// on write (never overwrite blind) and never throw to the caller.

export interface GuardStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** One id per app window (module load), shared by every panel in it. */
export const persistWriterId = Math.random().toString(36).slice(2)
  + Date.now().toString(36);

/** Vela's default persist key for a workspace; pinned explicitly in
 *  ChartPanel so the storage-event listener can watch the same key. */
export const VELA_PERSIST_KEY = 'vela-workspace';

interface GuardEnvelope {
  ttGuard: 1;
  savedAt: number;
  writer: string;
  value: string;
}

export interface UnwrappedValue {
  /** The raw stored value (envelope stripped), null when absent. */
  value: string | null;
  /** Envelope save time; 0 for legacy/absent values. */
  savedAt: number;
  /** Envelope writer id; null for legacy/absent values. */
  writer: string | null;
}

/** Strip the guard envelope if present; anything else is a legacy raw value. */
export function unwrapGuarded(raw: string | null): UnwrappedValue {
  if (raw == null) return { value: null, savedAt: 0, writer: null };
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === 'object') {
      const e = v as Partial<GuardEnvelope>;
      if (e.ttGuard === 1 && typeof e.value === 'string'
        && typeof e.writer === 'string' && e.writer
        && typeof e.savedAt === 'number' && Number.isFinite(e.savedAt)) {
        return { value: e.value, savedAt: e.savedAt, writer: e.writer };
      }
    }
  } catch { /* not JSON: legacy raw value */ }
  return { value: raw, savedAt: 0, writer: null };
}

export type PersistBlockReason = 'newer-window' | 'storage-error';

export class PersistGuard {
  private storage: GuardStorageLike;
  private writerId: string;
  private now: () => number;
  private onBlocked?: (key: string, reason: PersistBlockReason) => void;
  /** savedAt this instance loaded (first read) or last wrote, per key. */
  private baseline = new Map<string, number>();
  private notified = new Set<string>();

  constructor(
    storage: GuardStorageLike,
    writerId: string = persistWriterId,
    now: () => number = () => Date.now(),
    onBlocked?: (key: string, reason: PersistBlockReason) => void,
  ) {
    this.storage = storage;
    this.writerId = writerId;
    this.now = now;
    this.onBlocked = onBlocked;
  }

  private notify(key: string, reason: PersistBlockReason): void {
    if (this.notified.has(key)) return; // once per key: no toast spam
    this.notified.add(key);
    try { this.onBlocked?.(key, reason); } catch { /* toast must not break saving */ }
  }

  private isNewerExternal(key: string, current: UnwrappedValue): boolean {
    return current.writer !== null && current.writer !== this.writerId
      && current.savedAt > (this.baseline.get(key) ?? 0);
  }

  /**
   * Read the raw value, remembering the save time this instance loaded.
   * Only the FIRST read sets the baseline: re-reading a newer document
   * without adopting it must not authorise overwriting it from stale
   * in-memory state. Returns null when absent or storage throws.
   */
  read(key: string): string | null {
    let current: UnwrappedValue;
    try {
      current = unwrapGuarded(this.storage.getItem(key));
    } catch {
      if (!this.baseline.has(key)) this.baseline.set(key, 0);
      return null;
    }
    if (!this.baseline.has(key)) this.baseline.set(key, current.savedAt);
    return current.value;
  }

  /**
   * Write unless a newer window has saved since this instance loaded.
   * Returns false (writing nothing) when blocked or storage fails.
   */
  write(key: string, value: string): boolean {
    let current: UnwrappedValue;
    try {
      current = unwrapGuarded(this.storage.getItem(key));
    } catch {
      this.notify(key, 'storage-error');
      return false; // fail closed: never overwrite what we cannot see
    }
    if (this.isNewerExternal(key, current)) {
      this.notify(key, 'newer-window');
      return false;
    }
    // Monotonic even within one millisecond, so a window that loaded the
    // previous save is always strictly older than this one.
    const savedAt = Math.max(
      this.now(), (this.baseline.get(key) ?? 0) + 1, current.savedAt + 1);
    const envelope: GuardEnvelope = {
      ttGuard: 1, savedAt, writer: this.writerId, value,
    };
    try {
      this.storage.setItem(key, JSON.stringify(envelope));
    } catch {
      this.notify(key, 'storage-error');
      return false;
    }
    this.baseline.set(key, savedAt);
    return true;
  }

  /** Remove under the same rule: an older window cannot delete newer saves. */
  remove(key: string): boolean {
    let current: UnwrappedValue;
    try {
      current = unwrapGuarded(this.storage.getItem(key));
    } catch {
      this.notify(key, 'storage-error');
      return false;
    }
    if (this.isNewerExternal(key, current)) {
      this.notify(key, 'newer-window');
      return false;
    }
    try {
      this.storage.removeItem?.(key);
    } catch {
      this.notify(key, 'storage-error');
      return false;
    }
    this.baseline.set(key, current.savedAt);
    return true;
  }

  /**
   * A `storage` event from another window: warn (once per key) as soon as a
   * newer save lands, before this window draws into a document it can no
   * longer persist. Returns true when the external save is newer.
   */
  noteExternal(key: string, raw: string | null): boolean {
    const current = unwrapGuarded(raw);
    if (!this.isNewerExternal(key, current)) return false;
    this.notify(key, 'newer-window');
    return true;
  }

  /** VelaStorage adapter (`get`/`set`/`remove`) for VelaWorkspace `storage`. */
  velaStorage(): {
    get(key: string): string | null;
    set(key: string, value: string): void;
    remove(key: string): void;
  } {
    return {
      get: (key) => this.read(key),
      set: (key, value) => { this.write(key, value); },
      remove: (key) => { this.remove(key); },
    };
  }
}
