// Every chart plugin of this app registers here, at import time, before any chart is built.
import { registerIndicators } from './indicators/register.ts';
import { registerChartTypes } from './chartTypes/register.ts';
import { registerDrawings } from './drawings/register.ts';
import { registerAlertLine } from './alertLine.ts';

let done = false;
export function registerPlugins() {
  if (done) return;
  done = true;
  registerIndicators();
  registerChartTypes();
  registerDrawings();
  registerAlertLine();
}
registerPlugins();
