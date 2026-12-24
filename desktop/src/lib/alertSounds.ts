// Alert sound library (Boss 2026-12-24): a reserve of many sounds to choose from —
// minimal, important, order (filled / failed), alert, success, warning. Every sound is
// GENERATED with WebAudio oscillators at play time: no audio files, no copyrighted assets.
// Sound stays OFF by default; Boss enables it (app menu) and picks per alert / as default.
export type SoundCategory = 'Minimal' | 'Important' | 'Order' | 'Alert' | 'Success' | 'Warning';
export interface SoundNoteSpec { f: number; at: number; dur: number; type?: OscillatorType; gain?: number }
export interface AlertSound { id: string; name: string; category: SoundCategory; hint: string; notes: SoundNoteSpec[] }

const n = (f: number, at: number, dur = 0.16, type: OscillatorType = 'sine', gain = 1): SoundNoteSpec => ({ f, at, dur, type, gain });
export const ALERT_SOUNDS: AlertSound[] = [
  // Minimal — soft, short, easy to live with all day
  { id: 'min-soft-ping', name: 'Soft Ping', category: 'Minimal', hint: 'one gentle tone', notes: [n(880, 0, 0.22)] },
  { id: 'min-two-tap', name: 'Two Tap', category: 'Minimal', hint: 'two quiet taps', notes: [n(740, 0, 0.09, 'triangle'), n(740, 0.14, 0.09, 'triangle')] },
  { id: 'min-glass', name: 'Glass', category: 'Minimal', hint: 'bright glass note', notes: [n(1568, 0, 0.3, 'sine', 0.7), n(2093, 0, 0.22, 'sine', 0.35)] },
  { id: 'min-wood', name: 'Wood Block', category: 'Minimal', hint: 'short wooden knock', notes: [n(392, 0, 0.08, 'triangle', 0.9)] },
  { id: 'min-breath', name: 'Breath', category: 'Minimal', hint: 'slow low swell', notes: [n(523, 0, 0.45, 'sine', 0.6)] },
  { id: 'min-dot', name: 'Dot', category: 'Minimal', hint: 'barely-there blip', notes: [n(1046, 0, 0.06, 'sine', 0.5)] },
  // Important — cannot be missed
  { id: 'imp-boss-alert', name: 'Boss Alert', category: 'Important', hint: 'rising three-note call', notes: [n(659, 0, 0.16, 'triangle'), n(880, 0.16, 0.16, 'triangle'), n(1318, 0.32, 0.3, 'triangle')] },
  { id: 'imp-siren-soft', name: 'Soft Siren', category: 'Important', hint: 'two-tone, not harsh', notes: [n(784, 0, 0.2, 'triangle'), n(587, 0.2, 0.2, 'triangle'), n(784, 0.4, 0.2, 'triangle'), n(587, 0.6, 0.28, 'triangle')] },
  { id: 'imp-triple', name: 'Triple Call', category: 'Important', hint: 'three firm calls', notes: [n(988, 0, 0.14, 'square', 0.45), n(988, 0.2, 0.14, 'square', 0.45), n(988, 0.4, 0.22, 'square', 0.45)] },
  { id: 'imp-deep-bell', name: 'Deep Bell', category: 'Important', hint: 'low bell, carries far', notes: [n(330, 0, 0.7, 'sine'), n(495, 0, 0.5, 'sine', 0.5), n(660, 0, 0.35, 'sine', 0.3)] },
  { id: 'imp-urgent-rise', name: 'Urgent Rise', category: 'Important', hint: 'fast rising steps', notes: [n(523, 0, 0.1, 'sawtooth', 0.3), n(659, 0.1, 0.1, 'sawtooth', 0.3), n(784, 0.2, 0.1, 'sawtooth', 0.3), n(1046, 0.3, 0.28, 'sawtooth', 0.3)] },
  // Order — execution outcomes
  { id: 'ord-filled', name: 'Order Filled', category: 'Order', hint: 'confident up-chime', notes: [n(784, 0, 0.12, 'triangle'), n(1046, 0.12, 0.24, 'triangle')] },
  { id: 'ord-failed', name: 'Order Failed', category: 'Order', hint: 'clear falling refusal', notes: [n(440, 0, 0.18, 'square', 0.4), n(330, 0.18, 0.18, 'square', 0.4), n(220, 0.36, 0.34, 'square', 0.4)] },
  { id: 'ord-rejected', name: 'Order Rejected', category: 'Order', hint: 'double low buzz', notes: [n(185, 0, 0.2, 'sawtooth', 0.35), n(185, 0.28, 0.28, 'sawtooth', 0.35)] },
  { id: 'ord-partial', name: 'Partial Fill', category: 'Order', hint: 'half-done, listen', notes: [n(784, 0, 0.12, 'triangle'), n(659, 0.14, 0.12, 'triangle'), n(784, 0.28, 0.2, 'triangle')] },
  { id: 'ord-closed-win', name: 'Closed in Profit', category: 'Order', hint: 'warm win arpeggio', notes: [n(523, 0, 0.12, 'triangle'), n(659, 0.11, 0.12, 'triangle'), n(784, 0.22, 0.12, 'triangle'), n(1046, 0.33, 0.3, 'triangle')] },
  { id: 'ord-closed-loss', name: 'Closed in Loss', category: 'Order', hint: 'sober falling pair', notes: [n(392, 0, 0.2), n(311, 0.2, 0.36)] },
  // Alert — chart / signal situations
  { id: 'al-classic', name: 'Classic Alert', category: 'Alert', hint: 'the familiar two-tone', notes: [n(880, 0, 0.16), n(1320, 0.18, 0.2)] },
  { id: 'al-signal-go', name: 'Signal GO', category: 'Alert', hint: 'go — bright and quick', notes: [n(988, 0, 0.1, 'triangle'), n(1318, 0.1, 0.22, 'triangle')] },
  { id: 'al-price-touch', name: 'Price Touch', category: 'Alert', hint: 'line touched', notes: [n(1175, 0, 0.12, 'sine', 0.8), n(1175, 0.18, 0.12, 'sine', 0.8)] },
  { id: 'al-breakout', name: 'Breakout', category: 'Alert', hint: 'breaking through', notes: [n(587, 0, 0.1, 'triangle'), n(880, 0.1, 0.1, 'triangle'), n(1175, 0.2, 0.26, 'triangle')] },
  { id: 'al-session', name: 'Session Open', category: 'Alert', hint: 'market waking up', notes: [n(440, 0, 0.16), n(554, 0.16, 0.16), n(659, 0.32, 0.28)] },
  { id: 'al-news', name: 'News Soon', category: 'Alert', hint: 'heads-up, careful', notes: [n(698, 0, 0.14, 'triangle'), n(698, 0.2, 0.14, 'triangle'), n(932, 0.4, 0.26, 'triangle')] },
  // Success / Warning
  { id: 'ok-done', name: 'Done', category: 'Success', hint: 'task complete', notes: [n(659, 0, 0.12, 'triangle'), n(988, 0.12, 0.26, 'triangle')] },
  { id: 'ok-saved', name: 'Saved', category: 'Success', hint: 'quiet confirmation', notes: [n(831, 0, 0.1, 'sine', 0.7), n(1109, 0.1, 0.18, 'sine', 0.7)] },
  { id: 'warn-caution', name: 'Caution', category: 'Warning', hint: 'check before acting', notes: [n(554, 0, 0.16, 'triangle'), n(466, 0.18, 0.26, 'triangle')] },
  { id: 'warn-risk', name: 'Risk Warning', category: 'Warning', hint: 'risk limit near', notes: [n(466, 0, 0.14, 'square', 0.35), n(466, 0.2, 0.14, 'square', 0.35), n(622, 0.4, 0.3, 'square', 0.35)] },
  { id: 'warn-disconnect', name: 'Disconnected', category: 'Warning', hint: 'connection lost', notes: [n(622, 0, 0.16), n(466, 0.16, 0.16), n(311, 0.32, 0.4)] },
];
export const SOUND_CATEGORIES: SoundCategory[] = ['Minimal', 'Important', 'Order', 'Alert', 'Success', 'Warning'];
export const DEFAULT_SOUND_ID = 'al-classic';
export function soundById(id?: string | null): AlertSound {
  return ALERT_SOUNDS.find((s) => s.id === id) ?? ALERT_SOUNDS.find((s) => s.id === DEFAULT_SOUND_ID)!;
}
export function isSoundId(id: unknown): id is string {
  return typeof id === 'string' && (id === '' || ALERT_SOUNDS.some((s) => s.id === id));
}

/** Boss's choices, kept on this PC. Volume/default only — on/off lives in store.sounds. */
export const soundPrefs = {
  get volume(): number { const v = Number(localStorage.getItem('tt.sound.volume')); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.7; },
  set volume(v: number) { localStorage.setItem('tt.sound.volume', String(Math.min(1, Math.max(0, v)))); },
  get defaultId(): string { const id = localStorage.getItem('tt.sound.default'); return isSoundId(id) && id ? id : DEFAULT_SOUND_ID; },
  set defaultId(id: string) { if (isSoundId(id) && id) localStorage.setItem('tt.sound.default', id); },
};

let ctx: AudioContext | null = null;
/** Play a library sound now. Preview clicks call this directly (explicit Boss action);
 *  automatic playback is gated by the caller on sounds.alerts / sounds.closes (off by default). */
export function playAlertSound(id?: string | null, volume = soundPrefs.volume): boolean {
  try {
    ctx = ctx || new AudioContext();
    void ctx.resume?.();
    const t0 = ctx.currentTime + 0.01;
    const master = Math.min(1, Math.max(0, volume)) * 0.25;
    for (const note of soundById(id).notes) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = note.type ?? 'sine'; o.frequency.value = note.f;
      const at = t0 + note.at, peak = Math.max(0.0002, master * (note.gain ?? 1));
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(peak, at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, at + note.dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(at); o.stop(at + note.dur + 0.02);
    }
    return true;
  } catch { return false; /* audio blocked until first click */ }
}
