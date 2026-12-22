// Optional sounds for big prints (off by default). planSounds is pure and unit-tested; TradeSounder
// plays the plan with WebAudio. Buys sound high, sells low; louder for bigger prints; at most a few per second.

export interface SoundNote { freq: number; gain: number; buy: boolean; qty: number }
export interface SoundState { windowStart: number; played: number }

/** Notes to play for one push of trades ([t, price, qty, buy] rows). */
export function planSounds(trades: number[][], threshold: number, st: SoundState, now: number, maxPerSec = 6): SoundNote[] {
  if (!(threshold > 0)) return [];
  if (now - st.windowStart >= 1000) { st.windowStart = now; st.played = 0; }
  const big = trades.filter((t) => t[2] >= threshold).sort((a, b) => b[2] - a[2]);
  const out: SoundNote[] = [];
  for (const [, , qty, buy] of big) {
    if (st.played >= maxPerSec) break;
    const x = Math.min(1, Math.log10(qty / threshold + 1) / 1.3); // 1x -> 0.23, 10x -> 0.8, 20x+ -> 1
    out.push({ freq: buy ? 880 + 220 * x : 330 - 110 * x, gain: 0.05 + 0.25 * x, buy: !!buy, qty });
    st.played++;
  }
  return out;
}

export class TradeSounder {
  private ctx: AudioContext | null = null;
  private st: SoundState = { windowStart: 0, played: 0 };

  /** Must run from a click (browsers allow audio after a user gesture). */
  enable() {
    if (!this.ctx) {
      const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    void this.ctx?.resume?.();
  }

  disable() { void this.ctx?.suspend?.(); }

  play(trades: number[][], threshold: number) {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const notes = planSounds(trades, threshold, this.st, performance.now());
    let at = ctx.currentTime;
    for (const n of notes) {
      const osc = ctx.createOscillator(), g = ctx.createGain();
      osc.type = n.buy ? 'triangle' : 'sine';
      osc.frequency.value = n.freq;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(n.gain, at + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
      osc.connect(g).connect(ctx.destination);
      osc.start(at); osc.stop(at + 0.13);
      at += 0.04;
    }
  }
}
