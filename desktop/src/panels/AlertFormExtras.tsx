// Parts of the alert form: a timeframe per operand (multi-timeframe conditions), the watchlist target, and the
// message with placeholders and a live preview from the engine (POST /alerts/preview).
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import './alerts.css';
import { TF_LABEL, TIMEFRAMES, MAX_WATCH_SYMBOLS, insertAt, parseSymbols, unknownPlaceholders, type Target } from './alertForm';

export function TfSelect({ label, value, alertTf, onChange }: { label: string; value: string; alertTf: string; onChange: (v: string) => void }) {
  return (
    <label>{label}
      <select value={value} aria-label={label} onChange={(e) => onChange(e.target.value)}>
        <option value="">Alert's ({TF_LABEL[alertTf] || alertTf})</option>
        {TIMEFRAMES.filter((t) => t !== alertTf).map((t) => <option key={t} value={t}>{TF_LABEL[t] || t}</option>)}
      </select>
    </label>
  );
}

export function TargetPicker({ target, setTarget, listText, setListText, watchCount, disabled }: {
  target: Target; setTarget: (t: Target) => void; listText: string; setListText: (s: string) => void; watchCount: number; disabled?: boolean;
}) {
  const n = parseSymbols(listText).length;
  return (
    <>
      <label>Watch
        <select value={target} disabled={disabled} aria-label="Watch" onChange={(e) => setTarget(e.target.value as Target)}>
          <option value="symbol">This symbol</option>
          <option value="watchlist">My watchlist ({watchCount})</option>
          <option value="fx28">28 FX pairs</option>
          <option value="list">A symbol list</option>
        </select>
      </label>
      {target !== 'symbol' && <div className="span2 muted">Each symbol is armed and fires on its own. Up to {MAX_WATCH_SYMBOLS} symbols; the engine checks a few each pass, so every symbol is looked at every few seconds.</div>}
      {target === 'list' && <label className="span2">Symbols (comma or space separated){n > MAX_WATCH_SYMBOLS && <span className="bad"> {n} symbols: at most {MAX_WATCH_SYMBOLS}</span>}
        <textarea rows={2} value={listText} aria-label="Symbol list" onChange={(e) => setListText(e.target.value.toUpperCase())} placeholder="XAUUSD, XAGUSD, EURUSD" /></label>}
    </>
  );
}

let known: { name: string; about: string }[] | null = null;

export function MessageField({ value, onChange, previewBody }: { value: string; onChange: (v: string) => void; previewBody: () => any | null }) {
  const [names, setNames] = useState(known || []);
  const [preview, setPreview] = useState<{ text: string; note?: string } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!known) api<any[]>('/alerts/placeholders').then((r) => { known = r; setNames(r); }).catch(() => {}); }, []);
  useEffect(() => {
    const body = previewBody();
    if (!body) { setPreview(null); return; }
    const t = setTimeout(() => {
      api<any>('/alerts/preview', { json: body }).then((r) => setPreview({ text: r.text, note: r.note })).catch((e) => setPreview({ text: '', note: (e as Error).message }));
    }, 350);
    return () => clearTimeout(t);
  }, [value, JSON.stringify(previewBody())]);  // eslint-disable-line react-hooks/exhaustive-deps
  const unknown = unknownPlaceholders(value, names.map((n) => n.name));
  const add = (name: string) => {
    const r = insertAt(value, ref.current?.selectionStart, `{{${name}}}`);
    onChange(r.text);
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(r.pos, r.pos); });
  };
  return (
    <div className="span2 alert-message">
      <label>Message (optional; placeholders are filled in when it fires)
        <textarea ref={ref} rows={2} maxLength={500} value={value} aria-label="Alert message" onChange={(e) => onChange(e.target.value)}
          placeholder="{{symbol}} {{close}} crossed {{level}} on {{timeframe}} at {{time}}" />
      </label>
      <div className="chips" role="group" aria-label="Placeholders">
        {names.map((n) => <button key={n.name} type="button" title={n.about} onClick={() => add(n.name)}>{`{{${n.name}}}`}</button>)}
      </div>
      {unknown.length > 0 && <div className="warn">Not a placeholder, sent as written: {unknown.map((u) => `{{${u}}}`).join(', ')}</div>}
      {preview && <div className="alert-preview" aria-label="Message preview"><span className="muted">Preview </span>{preview.text}{preview.note && <span className="muted"> ({preview.note})</span>}</div>}
    </div>
  );
}
