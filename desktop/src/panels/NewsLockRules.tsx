import { newsLockProblem } from './newsLockRules';

/** Own news lock settings inside the per-account risk rules (saved with them). Off while both windows are 0. */
export function NewsLockRules({ r, setR }: { r: any; setR: (x: any) => void }) {
  const n = (k: string, label: string, hint: string, dflt = 0) => (
    <label>{label}<input aria-label={label} type="number" step={1} min={0} max={240} value={r[k] ?? dflt}
      onChange={(e) => setR({ ...r, [k]: Number(e.target.value) })} /><small className="muted">{hint}</small></label>
  );
  const problem = newsLockProblem(r);
  return (
    <>
      <h5 className="muted">News lock</h5>
      <div className="form-grid three news-lock">
        {n('news_lock_minutes_before', 'No new orders, minutes before news', '0 and 0 = off')}
        {n('news_lock_minutes_after', 'and minutes after', 'closing and tightening stops always work')}
        <label>Which news<select aria-label="News impact" value={r.news_lock_impact ?? 'high'} onChange={(e) => setR({ ...r, news_lock_impact: e.target.value })}>
          <option value="high">High impact</option><option value="medium">Medium and high</option></select></label>
        <label>Which symbols<select aria-label="News symbols" value={r.news_lock_currencies ?? 'symbol'} onChange={(e) => setR({ ...r, news_lock_currencies: e.target.value })}>
          <option value="symbol">Symbols of the news currency</option><option value="all">Every symbol</option></select></label>
        <label className="inline"><input type="checkbox" checked={!!r.news_flatten} onChange={(e) => setR({ ...r, news_flatten: e.target.checked })} /> Close positions and cancel orders before the news</label>
        {r.news_flatten && n('news_flatten_minutes_before', 'Close them, minutes before', 'at most the "minutes before" above', 2)}
      </div>
      <div className="muted">Times come from the economic calendar. If it can't be loaded the lock is not active and the top bar says so; nothing is closed on missing data.</div>
      {problem && <div className="warn" role="alert">{problem}</div>}
    </>
  );
}
