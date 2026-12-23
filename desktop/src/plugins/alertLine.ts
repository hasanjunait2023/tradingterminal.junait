// The chart drawing that shows a price alert: a dashed amber line across the plot with a bell label, the level on
// the price axis and a × that removes the alert. It is off the drawing toolbar: ChartTools.tsx draws one per active
// price alert of the chart's account and symbol and keeps them in step with the engine (drag = move the alert).
import { defineDrawing } from '@luxalgo/vela/plugin';
import { ALERT_LINE_TYPE } from '../panels/chartToolRules.ts';

const AMBER = '#e2a03a';
// Lucide "bell" (ISC licence), stroked in the alert colour
const BELL = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${AMBER}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">`
  + '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/></svg>');

let done = false;
export function registerAlertLine() {
  if (done) return;
  done = true;
  defineDrawing({
    type: ALERT_LINE_TYPE,
    label: 'Price alert',
    toolbar: false,
    anchors: 1,
    timeExtent: 'all',
    style: { lineColor: AMBER, lineWidth: 1, lineStyle: 'dashed' },
    props: { label: 'Alert', digits: null as number | null },
    settings: [],
    // only the level matters: a drag moves it up or down
    translate: (_dt: number, dp: number, orig: readonly { time: number; price: number }[]) => orig.map((p) => ({ time: p.time, price: p.price + dp })),
    shapes: (c: any) => {
      const pt = c.points?.[0];
      const a = c.anchors?.[0];
      if (!pt || !a) return [];
      const y = pt[1];
      const w = c.width;
      const plate = { fill: c.theme?.background || '#151619', stroke: AMBER, radius: 4, padding: 3 };
      return [
        { kind: 'line', from: [0, y], to: [w, y], stroke: { color: AMBER, dash: 'dashed' }, cursor: 'ns-resize', tip: 'Drag to move the alert' },
        { kind: 'text', at: [w - 58, y], text: `${c.props?.label || 'Alert'} ${Number.isInteger(c.props?.digits) ? a.price.toFixed(c.props.digits) : c.price(a.price)}`, size: 'small', align: 'right', baseline: 'middle',
          color: AMBER, plate, front: true, part: 'label', cursor: 'ns-resize' },
        { kind: 'image', at: [w - 44, y], w: 14, h: 14, src: BELL, front: true, part: 'label' },
        { kind: 'text', at: [w - 18, y], text: '×', size: 'small', align: 'center', baseline: 'middle', color: AMBER, plate,
          front: true, part: 'remove', cursor: 'pointer', tip: 'Remove alert' },
        { kind: 'tag', axis: 'price', value: a.price, color: AMBER },
      ];
    },
  } as any);
}
