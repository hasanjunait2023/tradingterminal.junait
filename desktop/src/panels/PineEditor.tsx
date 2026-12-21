// Pine Script editor (CodeMirror 6, MIT) with a small Pine highlighter, line numbers, undo and
// Ctrl+Enter to run.
import { useEffect, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { StreamLanguage, syntaxHighlighting, HighlightStyle, indentUnit, bracketMatching } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

const KEYWORDS = new Set(['if', 'else', 'for', 'to', 'by', 'while', 'switch', 'var', 'varip', 'and', 'or', 'not', 'true', 'false', 'na', 'import', 'export', 'method', 'type', 'in', 'continue', 'break', 'return']);
const TYPES = new Set(['int', 'float', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'array', 'matrix', 'map', 'series', 'simple', 'const']);
const NAMESPACES = new Set(['ta', 'math', 'strategy', 'request', 'input', 'color', 'str', 'array', 'syminfo', 'timeframe', 'barstate', 'plot', 'line', 'label', 'box', 'table', 'location', 'shape', 'size', 'hline', 'display', 'barmerge', 'session', 'currency', 'extend', 'xloc', 'yloc', 'position', 'order', 'alert', 'dayofweek', 'format', 'scale', 'text', 'font', 'matrix', 'map', 'ticker', 'chart', 'runtime', 'log']);

const pine = StreamLanguage.define({
  name: 'pine',
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match('//')) { stream.skipToEnd(); return stream.string.includes('@version') ? 'meta' : 'comment'; }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/) || stream.match(/^'(?:[^'\\]|\\.)*'?/)) return 'string';
    if (stream.match(/^#[0-9a-fA-F]{6,8}\b/)) return 'number';
    if (stream.match(/^\d+(\.\d+)?([eE][-+]?\d+)?/)) return 'number';
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const w = stream.current();
      if (KEYWORDS.has(w)) return 'keyword';
      if (TYPES.has(w)) return 'typeName';
      if (NAMESPACES.has(w) && stream.peek() === '.') return 'namespace';
      if (stream.peek() === '(') return 'function';
      return 'variableName';
    }
    if (stream.match(/^(:=|==|!=|<=|>=|=>|\?|:|[-+*/%<>=])/)) return 'operator';
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: '//' } },
});

const style = HighlightStyle.define([
  { tag: t.comment, color: '#6a7686', fontStyle: 'italic' },
  { tag: t.meta, color: '#c792ea' },
  { tag: t.string, color: '#c3e88d' },
  { tag: t.number, color: '#f78c6c' },
  { tag: t.keyword, color: '#c792ea' },
  { tag: t.typeName, color: '#ffcb6b' },
  { tag: t.namespace, color: '#82aaff' },
  { tag: t.function(t.variableName), color: '#82aaff' },
  { tag: t.operator, color: '#89ddff' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', background: '#0e131a', color: '#d7dde8', fontSize: '13px' },
  '.cm-content': { fontFamily: 'JetBrains Mono, Consolas, monospace', caretColor: '#fff' },
  '.cm-gutters': { background: '#0e131a', color: '#4b5565', border: 'none' },
  '.cm-activeLine': { background: '#141b25' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { background: '#264f78 !important' },
}, { dark: true });

export function PineEditor({ value, onChange, onRun }: { value: string; onChange: (v: string) => void; onRun?: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const cb = useRef({ onChange, onRun });
  cb.current = { onChange, onRun };

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(), history(), drawSelection(), highlightActiveLine(), bracketMatching(), indentUnit.of('    '),
          pine, syntaxHighlighting(style), theme,
          keymap.of([{ key: 'Mod-Enter', run: () => { cb.current.onRun?.(); return true; } }, indentWithTab, ...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((u) => { if (u.docChanged) cb.current.onChange(u.state.doc.toString()); }),
        ],
      }),
    });
    view.current = v;
    return () => v.destroy();
  }, []);

  // replace the text when a template is picked (not on every keystroke)
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={host} className="pine-editor" />;
}
