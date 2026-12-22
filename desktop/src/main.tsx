// base styles first, so panel stylesheets imported by App's components load after them and win ties
import './styles.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { connectEngine, isRemote } from './lib/api';
import './lib/store';
import './plugins';
import './lib/journalShots'; // entry and exit chart pictures for the journal

const root = createRoot(document.getElementById('root')!);
connectEngine()
  .then(() => root.render(<App />))
  .catch((e) => root.render(<div className="fatal">Engine is not running: {String(e.message || e)}<br />See engine.log in the data folder.</div>));

window.tt?.onEngineExit((info) => {
  document.body.insertAdjacentHTML('afterbegin', `<div class="fatal-bar">Engine stopped (code ${info.code}). Restart the app. Open positions keep their broker-side SL/TP.</div>`);
});

// Phone/browser through the remote gateway: cache the app shell so it opens fast (never API data).
if (isRemote() && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
