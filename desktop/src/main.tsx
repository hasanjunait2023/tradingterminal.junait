import { createRoot } from 'react-dom/client';
import { App } from './App';
import { connectEngine } from './lib/api';
import './lib/store';
import './styles.css';
import './plugins';

const root = createRoot(document.getElementById('root')!);
connectEngine()
  .then(() => root.render(<App />))
  .catch((e) => root.render(<div className="fatal">Engine is not running: {String(e.message || e)}<br />See engine.log in the data folder.</div>));

window.tt?.onEngineExit((info) => {
  document.body.insertAdjacentHTML('afterbegin', `<div class="fatal-bar">Engine stopped (code ${info.code}). Restart the app. Open positions keep their broker-side SL/TP.</div>`);
});
