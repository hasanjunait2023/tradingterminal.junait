// In-app help pages: a small Markdown subset parsed into blocks and drawn with React elements.
// No HTML is ever passed through: raw tags in a page are shown as text (React escapes every string), there is no
// dangerouslySetInnerHTML, and links go only to another help page (help:topic) or to an https address.
// Supported: # / ## / ### headings, paragraphs, - and 1. lists, > quotes (the Bangla summary), ``` code blocks,
// **bold**, `code` and [text](help:topic | https://...) inline.
import { createElement as h, Fragment, type ReactNode } from 'react';

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'b'; v: string }
  | { t: 'code'; v: string }
  | { t: 'help'; v: string; topic: string }
  | { t: 'ext'; v: string; href: string };
export type Block =
  | { t: 'h'; level: 1 | 2 | 3; inl: Inline[] }
  | { t: 'p'; inl: Inline[] }
  | { t: 'ul' | 'ol'; items: Inline[][] }
  | { t: 'quote'; inl: Inline[] }
  | { t: 'pre'; text: string };

const TOPIC = /^[a-z0-9-]{1,40}$/;
const SAFE_HTTPS = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s<>"'`]*)?$/;

/** Inline tokens of one line: **bold**, `code`, [text](target). Anything else, tags included, is text. */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  const rx = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const text = (v: string) => { if (v) { const p = out[out.length - 1]; if (p && p.t === 'text') p.v += v; else out.push({ t: 'text', v }); } };
  while ((m = rx.exec(s))) {
    text(s.slice(last, m.index));
    if (m[1] != null) out.push({ t: 'b', v: m[1] });
    else if (m[2] != null) out.push({ t: 'code', v: m[2] });
    else {
      const label = m[3]!, target = m[4]!;
      if (target.startsWith('help:') && TOPIC.test(target.slice(5))) out.push({ t: 'help', v: label, topic: target.slice(5) });
      else if (SAFE_HTTPS.test(target)) out.push({ t: 'ext', v: label, href: target });
      else text(label); // javascript:, data:, http: and anything odd: the label only, no link
    }
    last = m.index + m[0].length;
  }
  text(s.slice(last));
  return out;
}

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  let list: { t: 'ul' | 'ol'; items: Inline[][] } | null = null;
  let quote: string[] = [];
  const flush = () => {
    if (para.length) { out.push({ t: 'p', inl: parseInline(para.join(' ')) }); para = []; }
    if (list) { out.push(list); list = null; }
    if (quote.length) { out.push({ t: 'quote', inl: parseInline(quote.join(' ')) }); quote = []; }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.startsWith('```'); i++) body.push(lines[i]!);
      out.push({ t: 'pre', text: body.join('\n') });
      continue;
    }
    const hd = /^(#{1,3})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const q = /^>\s?(.*)$/.exec(line);
    if (!line.trim()) { flush(); continue; }
    if (hd) { flush(); out.push({ t: 'h', level: hd[1]!.length as 1 | 2 | 3, inl: parseInline(hd[2]!.trim()) }); continue; }
    if (ul || ol) {
      const kind = ul ? 'ul' : 'ol';
      if (para.length || quote.length || (list && list.t !== kind)) flush();
      if (!list) list = { t: kind, items: [] };
      list.items.push(parseInline((ul ?? ol)![1]!));
      continue;
    }
    if (q) { if (para.length || list) flush(); quote.push(q[1]!); continue; }
    if (list && /^\s{2,}\S/.test(line)) { // continuation of the last list item
      const it = list.items[list.items.length - 1]!;
      it.push({ t: 'text', v: ' ' }, ...parseInline(line.trim()));
      continue;
    }
    if (list || quote.length) flush();
    para.push(line.trim());
  }
  flush();
  return out;
}

/** The first heading's text, for the help window's title. */
export function pageTitle(blocks: Block[]): string {
  const b = blocks.find((x) => x.t === 'h');
  return b && b.t === 'h' ? b.inl.map((x) => x.v).join('') : 'Help';
}

function inline(xs: Inline[], onTopic: (t: string) => void): ReactNode[] {
  return xs.map((x, i) => {
    if (x.t === 'b') return h('b', { key: i }, x.v);
    if (x.t === 'code') return h('code', { key: i }, x.v);
    if (x.t === 'help') return h('a', { key: i, href: `#help-${x.topic}`, onClick: (e: { preventDefault: () => void }) => { e.preventDefault(); onTopic(x.topic); } }, x.v);
    if (x.t === 'ext') return h('a', { key: i, href: x.href, target: '_blank', rel: 'noreferrer noopener' }, x.v);
    return h(Fragment, { key: i }, x.v);
  });
}

/** React elements for the blocks; every string goes in as a text child, so nothing is read as HTML. */
export function renderBlocks(blocks: Block[], onTopic: (topic: string) => void = () => {}): ReactNode[] {
  return blocks.map((b, i) => {
    if (b.t === 'h') return h(`h${b.level + 1}`, { key: i }, ...inline(b.inl, onTopic));
    if (b.t === 'p') return h('p', { key: i }, ...inline(b.inl, onTopic));
    if (b.t === 'quote') return h('blockquote', { key: i, lang: 'bn' }, ...inline(b.inl, onTopic));
    if (b.t === 'pre') return h('pre', { key: i }, b.text);
    return h(b.t, { key: i }, ...b.items.map((it, j) => h('li', { key: j }, ...inline(it, onTopic))));
  });
}

/** Help topic for a dock panel id (panels without their own page open the index). */
export const PANEL_HELP: Record<string, string> = {
  chart: 'chart', grid4: 'chart', ticket: 'order', positions: 'positions', alerts: 'alerts', journal: 'journal',
  backtest: 'tester', orderflow: 'orderflow', venues: 'orderflow', ai: 'ai', prop: 'prop', copier: 'copier', data: 'data',
  calculator: 'order', technicals: 'chart', watchlist: 'chart',
};
export const HELP_TOPICS: [string, string][] = [
  ['index', 'Help contents'], ['chart', 'Chart'], ['order', 'Order form, one-click and hotkeys'], ['positions', 'Positions'],
  ['alerts', 'Alerts'], ['journal', 'Journal'], ['tester', 'Strategy tester'], ['orderflow', 'Order flow'], ['ai', 'AI chat and settings'],
  ['prop', 'Prop firm tracker'], ['copier', 'Trade copier'], ['data', 'Data manager'], ['settings', 'Settings and risk'],
];
export const helpTopicFor = (panelId: string | undefined) => (panelId && PANEL_HELP[panelId]) || 'index';
