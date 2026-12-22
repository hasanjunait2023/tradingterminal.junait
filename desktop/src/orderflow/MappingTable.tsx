// Editable chart-symbol -> order-flow mapping table (UX-04). Edits persist in localStorage
// (tt.of.map) via the parent; "Reset defaults" restores DEFAULT_OF_MAPPINGS. A proxy row means
// the flow instrument is not the chart instrument — the panel banner says so.
import { useState } from 'react';
import { DEFAULT_OF_MAPPINGS, OF_SOURCES, sanitizeMappings, type OfMapping } from './symbolMap';

export function MappingTable({ mappings, onChange }: {
  mappings: OfMapping[];
  onChange: (rows: OfMapping[] | null) => void; // null = reset to defaults
}) {
  const [draft, setDraft] = useState<OfMapping[]>(mappings);
  const [dirty, setDirty] = useState(false);
  const edit = (i: number, patch: Partial<OfMapping>) => {
    setDraft((d) => d.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    setDirty(true);
  };
  const save = () => { onChange(sanitizeMappings(draft)); setDirty(false); };
  return (
    <div className="of-map">
      <div className="of-map-head">
        <b>Chart symbol → order-flow mapping</b>
        <span className="muted">Proxy = different instrument (basis vs your broker price). Flow is display-only; it never places orders.</span>
        <span className="of-map-actions">
          <button onClick={() => { setDraft([...draft, { chart: '', source: 'rithmic', symbol: '', proxy: true }]); setDirty(true); }}>Add row</button>
          <button onClick={() => { setDraft(DEFAULT_OF_MAPPINGS); onChange(null); setDirty(false); }}>Reset defaults</button>
          <button className="primary" disabled={!dirty} onClick={save}>Save mapping</button>
        </span>
      </div>
      <table>
        <thead><tr><th>Chart</th><th>Source</th><th>Flow symbol</th><th>Proxy</th><th>Note</th><th /></tr></thead>
        <tbody>
          {draft.map((r, i) => (
            <tr key={i}>
              <td><input value={r.chart} onChange={(e) => edit(i, { chart: e.target.value.toUpperCase() })} style={{ width: 90 }} placeholder="XAUUSD" /></td>
              <td>
                <select value={r.source} onChange={(e) => edit(i, { source: e.target.value })}>
                  {OF_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </td>
              <td><input value={r.symbol} onChange={(e) => edit(i, { symbol: e.target.value.toUpperCase() })} style={{ width: 110 }} placeholder="GC" /></td>
              <td><input type="checkbox" checked={r.proxy} onChange={(e) => edit(i, { proxy: e.target.checked })} title="Flow instrument differs from the chart instrument (basis warning banner)" /></td>
              <td><input value={r.note || ''} onChange={(e) => edit(i, { note: e.target.value })} style={{ width: 220 }} placeholder="COMEX gold futures via Rithmic" /></td>
              <td><button onClick={() => { setDraft(draft.filter((_, j) => j !== i)); setDirty(true); }} title="Delete row">✕</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {dirty ? <span className="warn">Unsaved changes — Save mapping applies them (invalid/duplicate rows are dropped).</span> : null}
    </div>
  );
}
