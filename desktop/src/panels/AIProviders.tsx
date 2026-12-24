import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/store';
import { addPayload, detectedLine, formErrors, formFor, groupPresets, keyHint, move, pickModel, presetWarning, priceLine, testTone,
  GROUP_TITLES, type AddForm, type Preset, type TestResult } from './aiProviderPresets.ts';

// AI settings > Providers: every AI option in one place. Subscriptions run through the official CLI that Junait
// logs in to himself; API keys are typed here and go straight to the credential store (never shown again); local
// servers need no key. Each provider has a Test button; the fallback order decides who answers when one fails.
// A preset that sends prompts somewhere he should know about (a free-tier router, a CLI with terms to read) carries a
// warning badge and note on its card, in its Add form and on its row.
// Every change here is PC only (the engine refuses it through remote access).

const err = (e: any) => toast(e?.message || String(e), 'bad');
const OTHER = '__other__';

function RemoveButton({ label, onConfirm, disabled }: { label: string; onConfirm: () => void; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button type="button" className={`danger ais-small${armed ? ' armed' : ''}`} disabled={disabled} aria-label={armed ? `Confirm: remove ${label}` : `Remove ${label}`}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
      {armed ? 'Click again to remove' : 'Remove'}
    </button>
  );
}

function WarningNote({ p, english, short }: { p?: Preset; english: boolean; short?: boolean }) {
  const w = presetWarning(p, english);
  if (!w) return null;
  return (
    <div className="ais-note warn aip-warning" role="note" aria-label={`Warning: ${w.badge}`}>
      {short ? <span className="ais-chip warn">{w.badge}</span> : <span>{w.text}</span>}
    </div>
  );
}

function TestLine({ r }: { r?: TestResult | null }) {
  if (!r) return null;
  return (
    <div className={`aip-test ${testTone(r)}`} role="status" aria-label="Test result">
      <span className={`ais-chip ${testTone(r)}`}>{r.ok ? 'Connected' : 'Failed'}</span>
      <span>{r.bn}</span>
      <span className="muted">{r.en}</span>
      {!r.ok && r.detail ? <span className="muted aip-detail">{r.detail}</span> : null}
    </div>
  );
}

/** Model list from the preset plus "Other model…". deferred: a typed name is sent on Enter or when the field loses
 * focus (a saved entry), not on every key. */
function ModelPicker({ p, value, onChange, label, disabled, deferred }: { p?: Preset; value: string; onChange: (v: string) => void; label: string; disabled?: boolean; deferred?: boolean }) {
  const choices = p?.models || [];
  const known = choices.some((m) => m.id === value);
  const [other, setOther] = useState(!known && !!value);
  const [draft, setDraft] = useState(value);
  useEffect(() => { setOther(!choices.some((m) => m.id === value) && !!value); setDraft(value); }, [p?.id, value]);
  const commit = () => { if (draft.trim() !== value) onChange(draft.trim()); };
  const hint = p?.extra?.model_hint as string | undefined;
  return (
    <span className="aip-model">
      {choices.length > 0 && (
        <select aria-label={label} disabled={disabled} value={other || (!known && value) ? OTHER : value}
          onChange={(e) => { if (e.target.value === OTHER) { setOther(true); } else { setOther(false); onChange(e.target.value); } }}>
          {!p?.model && <option value="">{hint || 'Default of the CLI'}</option>}
          {choices.map((m) => <option key={m.id} value={m.id}>{m.label}{m.price_in || m.price_out ? ` · $${m.price_in} / $${m.price_out}` : ''}</option>)}
          <option value={OTHER}>Other model…</option>
        </select>
      )}
      {(other || choices.length === 0) && (
        <input aria-label={`${label} name`} disabled={disabled} value={deferred ? draft : value} placeholder={hint || 'model name'}
          onChange={(e) => (deferred ? setDraft(e.target.value) : onChange(e.target.value))}
          onBlur={deferred ? commit : undefined} onKeyDown={deferred ? (e) => { if (e.key === 'Enter') commit(); } : undefined} />
      )}
    </span>
  );
}

export function ProvidersTab() {
  const [data, setData] = useState<any>(null);
  const [open, setOpen] = useState('');
  const [form, setForm] = useState<AddForm | null>(null);
  const [busy, setBusy] = useState('');
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [fallback, setFallback] = useState<string[]>([]);
  const [addFb, setAddFb] = useState('');
  const [english, setEnglish] = useState(false);

  const load = () => api('/ai/presets').then((d) => { setData(d); setFallback(Array.isArray(d?.fallback) ? d.fallback : []); }).catch(err);
  useEffect(() => { load(); }, []);
  if (!data) return <div className="muted">Loading providers…</div>;
  const presets: Preset[] = Array.isArray(data.presets) ? data.presets : [];
  const byId = (id: string) => presets.find((p) => p.id === id);
  const providers: any[] = Array.isArray(data.providers) ? data.providers : [];
  const label = (id: string) => providers.find((p) => p.id === id)?.label || id;
  const remote = !!data.remote;

  async function test(id: string) {
    setBusy(`test:${id}`);
    try { const r = await api<TestResult>(`/ai/providers/${id}/test`, { method: 'POST' }); setTests((t) => ({ ...t, [id]: r })); }
    catch (e) { err(e); } finally { setBusy(''); }
  }
  async function saveKey(id: string) {
    const v = (keys[id] || '').trim();
    if (!v) return;
    setBusy(`key:${id}`);
    try {
      await api(`/ai/providers/${id}/key`, { json: { value: v } });
      setKeys((k) => ({ ...k, [id]: '' }));
      toast('Key saved in Windows Credential Manager', 'good');
      await load();
    } catch (e) { err(e); } finally { setBusy(''); }
  }
  async function edit(id: string, patch: Record<string, unknown>) {
    try { await api(`/ai/providers/${id}`, { method: 'PUT', json: patch }); await load(); setTests((t) => ({ ...t, [id]: undefined as any })); }
    catch (e) { err(e); }
  }
  async function remove(id: string) {
    try { await api(`/ai/providers/${id}`, { method: 'DELETE' }); toast(`${label(id)} removed`, 'good'); await load(); }
    catch (e) { err(e); }
  }
  async function saveFallback() {
    try { const v = await api('/ai/providers-fallback', { method: 'PUT', json: { fallback } }); setData({ ...data, ...v }); setFallback(v.fallback); toast('Fallback order saved', 'good'); }
    catch (e) { err(e); }
  }
  function startAdd(p: Preset) {
    if (open === p.id) { setOpen(''); setForm(null); return; }
    setOpen(p.id); setForm(formFor(p));
  }
  async function add(p: Preset) {
    if (!form) return;
    const errs = formErrors(p, form);
    if (Object.keys(errs).length) { toast(Object.values(errs)[0], 'bad'); return; }
    setBusy(`add:${p.id}`);
    try {
      const r = await api('/ai/providers', { json: addPayload(p, form) });
      const id = r.provider.id;
      if (p.needs_key && form.key.trim()) await api(`/ai/providers/${id}/key`, { json: { value: form.key.trim() } });
      setForm(null); setOpen('');
      toast(`${r.provider.label} added`, 'good');
      await load();
      if (!p.needs_key || form.key.trim()) await test(id);
    } catch (e) { err(e); } finally { setBusy(''); }
  }

  const fbDirty = JSON.stringify(fallback) !== JSON.stringify(data.fallback);
  const errs = open && form ? formErrors(byId(open)!, form) : {};
  // a field's message shows once he has typed in it (the Add button is off either way)
  const shown = (k: keyof AddForm) => (form && String(form[k] ?? '').trim() ? errs[k] : undefined);
  return (
    <div className="ais-col ais-instr-scroll aip">
      {remote && <div className="ais-note warn" role="note">Provider settings can only be changed on the PC. You can look here, but every button is off through remote access.</div>}
      <section className="ais-box" aria-label="Your AI providers">
        <h4>Your providers</h4>
        <div className="muted ais-note">API keys are saved in Windows Credential Manager and are never shown again. A CLI subscription uses the login you made yourself in that CLI. Test sends one tiny prompt (it counts toward the budget).</div>
        <table className="ais-table aip-table"><thead><tr><th>Provider</th><th>Model</th><th>Key</th><th>Check</th><th /></tr></thead><tbody>
          {providers.map((x) => {
            const p = byId(x.preset);
            const t = tests[x.id];
            return (
              <tr key={x.id} aria-label={`Provider ${x.label}`}>
                <td><b>{x.label}</b>
                  <div className="muted ais-note">{p ? GROUP_TITLES[p.group] : 'Written in settings.json'}{x.id === data.default_provider ? ' · default for new chats' : ''}</div>
                  <div className={`ais-note ${x.unpriced_api ? 'warn' : 'muted'}`}>{priceLine(x)}</div>
                  {x.problem && <div className="ais-note warn">{x.problem}</div>}
                  <WarningNote p={p} english={english} short /></td>
                <td>{p && (p.kind !== 'cli' || p.models.length || p.extra?.model_hint)
                  ? <ModelPicker p={p} value={x.model} label={`${x.label} model`} disabled={remote} deferred onChange={(v) => edit(x.id, { model: v })} />
                  : <span className="muted">{x.model || 'set by its command'}</span>}</td>
                <td>{x.needs_key ? (
                  <span className="ais-col aip-key">
                    <span className={`ais-chip ${x.has_key ? 'ok' : 'warn'}`}>{x.has_key ? 'Key saved' : 'No key saved'}</span>
                    <span className="ais-row">
                      <input type="password" autoComplete="off" spellCheck={false} aria-label={`${x.label} API key`} disabled={remote}
                        placeholder={x.has_key ? 'Paste a new key to replace it' : 'Paste your API key'}
                        value={keys[x.id] || ''} onChange={(e) => setKeys({ ...keys, [x.id]: e.target.value })} />
                      <button type="button" className="ais-small" disabled={remote || !(keys[x.id] || '').trim() || busy === `key:${x.id}`}
                        onClick={() => saveKey(x.id)}>Save key</button>
                    </span>
                  </span>) : <span className="muted">{x.kind === 'cli' ? 'Login in the CLI' : 'No key needed'}</span>}</td>
                <td><button type="button" className="ais-small" disabled={remote || !!busy} aria-label={`Test ${x.label}`}
                  onClick={() => test(x.id)}>{busy === `test:${x.id}` ? 'Testing…' : 'Test connection'}</button>
                  <TestLine r={t} /></td>
                <td className="row-actions"><RemoveButton label={x.label} disabled={remote} onConfirm={() => remove(x.id)} /></td>
              </tr>
            );
          })}
        </tbody></table>
      </section>

      <section className="ais-box" aria-label="Fallback order">
        <h4>Fallback order</h4>
        <div className="muted ais-note">If the provider a chat or a kind of work uses fails (not installed, not logged in, bad key, server down, rate limit), the next one here answers and the reply says so. A budget cap still stops priced providers.</div>
        <div className="ais-fallback-list" aria-label="Fallback providers in order">
          {fallback.map((id, i) => (
            <div key={id} className="ais-row">
              <span className="ais-grow">{i + 1}. {label(id)}</span>
              <button type="button" className="ais-small" aria-label={`Move ${label(id)} up`} disabled={remote || i === 0} onClick={() => setFallback(move(fallback, i, -1))}>Up</button>
              <button type="button" className="ais-small" aria-label={`Move ${label(id)} down`} disabled={remote || i === fallback.length - 1} onClick={() => setFallback(move(fallback, i, 1))}>Down</button>
              <button type="button" className="ais-small" aria-label={`Take ${label(id)} out of the fallback order`} disabled={remote} onClick={() => setFallback(fallback.filter((f) => f !== id))}>Take out</button>
            </div>
          ))}
          {!fallback.length && <div className="muted ais-note">No fallback providers yet.</div>}
        </div>
        <div className="ais-row">
          <label className="ais-grow">Add to the order
            <select aria-label="Add a provider to the fallback order" value={addFb} disabled={remote} onChange={(e) => setAddFb(e.target.value)}>
              <option value="">(choose)</option>
              {providers.filter((p) => !fallback.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <button type="button" className="ais-end" disabled={remote || !addFb || fallback.length >= 8} onClick={() => { setFallback([...fallback, addFb]); setAddFb(''); }}>Add</button>
          <button type="button" className="primary ais-end" disabled={remote || !fbDirty} onClick={saveFallback}>Save order</button>
        </div>
      </section>

      <section className="ais-box" aria-label="Add a provider">
        <div className="ais-row"><h4 className="ais-grow">Add a provider</h4>
          <label className="ais-inline"><input type="checkbox" checked={english} onChange={(e) => setEnglish(e.target.checked)} /> Steps in English</label></div>
        <div className="muted ais-note">Prices checked on {presets[0]?.price_checked_on}; they change, so check the provider's page. A paid API with no price set is not counted by the budget cap.</div>
        {groupPresets(presets).map(([g, list]) => (
          <div key={g} className="aip-group" aria-label={GROUP_TITLES[g]}>
            <h5>{GROUP_TITLES[g]}</h5>
            <div className="aip-cards">
              {list.map((p) => {
                const d = detectedLine(p);
                const isOpen = open === p.id && form;
                return (
                  <div key={p.id} className={`aip-card${isOpen ? ' open' : ''}`} aria-label={`Preset ${p.label}`}>
                    <div className="ais-row aip-card-head">
                      <b className="ais-grow">{p.label}</b>
                      {presetWarning(p, english) && <span className="ais-chip warn aip-badge" aria-label={`Warning badge ${p.label}`}>{presetWarning(p, english)!.badge}</span>}
                      <span className={`ais-chip ${d.tone}`}>{d.text}</span>
                    </div>
                    {!isOpen && <WarningNote p={p} english={english} />}
                    {p.price_note && <div className="muted ais-note">{p.price_note}</div>}
                    {p.entries.length > 0 && <div className="muted ais-note">Added: {p.entries.map((e) => e.label).join(', ')}</div>}
                    <ol className="ais-steps">{(english ? p.steps_en : p.steps_bn).map((s, i) => <li key={i}>{s}</li>)}</ol>
                    {(p.install_cmd || p.login_cmd) && (
                      <div className="ais-note">
                        {p.install_cmd && <div>Install: <code>{p.install_cmd}</code></div>}
                        {p.login_cmd && <div>Log in once yourself: <code>{p.login_cmd}</code></div>}
                      </div>
                    )}
                    <div className="ais-actions">
                      {(p.key_url || p.install_url) && <a href={p.key_url || p.install_url} target="_blank" rel="noreferrer noopener" className="ais-note">{p.key_url ? 'Get a key' : 'Official page'}</a>}
                      {p.extra?.docs_url && <a href={p.extra.docs_url} target="_blank" rel="noreferrer noopener" className="ais-note">Docs</a>}
                      <span className="ais-grow" />
                      <button type="button" className={isOpen ? '' : 'ais-small'} disabled={remote} aria-expanded={!!isOpen} onClick={() => startAdd(p)}>{isOpen ? 'Cancel' : 'Add'}</button>
                    </div>
                    {isOpen && form && (
                      <div className="aip-form" aria-label={`Add ${p.label}`}>
                        <WarningNote p={p} english={english} />
                        <label>Name<input value={form.label} maxLength={80} onChange={(e) => setForm({ ...form, label: e.target.value })} /></label>
                        <label>Model<ModelPicker p={p} value={form.model} label="Model" onChange={(v) => setForm(pickModel(p, form, v))} />
                          {shown('model') && <span className="bad ais-note" role="alert">{errs.model}</span>}</label>
                        {p.url_mode !== 'fixed' && (
                          <label>{p.url_mode === 'azure' ? 'Azure endpoint' : 'Base URL'}
                            <input aria-label="Base URL" value={form.base_url} placeholder={p.url_mode === 'azure' ? 'https://NAME.openai.azure.com' : p.base_url}
                              aria-invalid={!!shown('base_url')} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
                            {shown('base_url') && <span className="bad ais-note" role="alert">{errs.base_url}</span>}</label>
                        )}
                        {p.url_mode === 'azure' && (
                          <span className="ais-row">
                            <label className="ais-grow">Deployment name<input aria-label="Azure deployment" value={form.azure_deployment} onChange={(e) => setForm({ ...form, azure_deployment: e.target.value })} /></label>
                            <label>API version<input aria-label="Azure API version" value={form.api_version} onChange={(e) => setForm({ ...form, api_version: e.target.value })} /></label>
                          </span>
                        )}
                        {p.kind !== 'cli' && (
                          <span className="ais-row">
                            <label>Price in, USD per 1M<input type="number" min={0} max={1000} step={0.01} aria-label="Input price" value={form.price_in} onChange={(e) => setForm({ ...form, price_in: e.target.value })} /></label>
                            <label>Price out, USD per 1M<input type="number" min={0} max={1000} step={0.01} aria-label="Output price" value={form.price_out} onChange={(e) => setForm({ ...form, price_out: e.target.value })} /></label>
                            <label className="ais-inline aip-check"><input type="checkbox" checked={form.native_tools} onChange={(e) => setForm({ ...form, native_tools: e.target.checked })} /> Native tool calls</label>
                          </span>
                        )}
                        {p.needs_key && (
                          <label>API key (saved in Windows Credential Manager, never shown again)
                            <input type="password" autoComplete="off" spellCheck={false} aria-label="API key" value={form.key}
                              placeholder={p.extra?.key_optional ? 'Leave empty if the endpoint needs none' : 'Paste your key'}
                              onChange={(e) => setForm({ ...form, key: e.target.value })} />
                            {shown('key') && <span className="bad ais-note" role="alert">{errs.key}</span>}
                            {!errs.key && keyHint(p, form.key) && <span className="ais-note warn" role="status">{keyHint(p, form.key)}</span>}</label>
                        )}
                        <label className="ais-inline"><input type="checkbox" checked={form.add_to_fallback} onChange={(e) => setForm({ ...form, add_to_fallback: e.target.checked })} /> Add to the fallback order</label>
                        <div className="ais-actions"><span className="ais-grow" />
                          <button type="button" className="primary" disabled={!!busy || Object.keys(errs).length > 0} onClick={() => add(p)}>
                            {busy === `add:${p.id}` ? 'Adding…' : (p.needs_key && !form.key.trim() ? 'Add' : 'Add and test')}</button></div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
