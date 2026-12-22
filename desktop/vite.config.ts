import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Chunk split (2026-12-23): the single ~5.3 MB entry chunk made first parse
// pay for every panel and vendor library before the chart could paint.
// Vendor code is grouped into stable chunks (parallel local load in Electron,
// cacheable on the remote gateway) and heavy non-critical panels are
// React.lazy in App.tsx / TopBar.tsx, so their code (and CodeMirror, which
// only the strategy tester uses) is parsed only when the panel first opens.
// The chart/order critical path (Vela, Pine engine factory, ticket,
// positions, watchlist) stays eager: no extra waterfall before first paint.
function manualChunks(id: string): string | undefined {
  const p = id.replace(/\\/g, '/');
  if (!p.includes('/node_modules/')) return undefined;
  const pkg = p.split('/node_modules/').pop()!;
  const name = pkg.startsWith('@') ? pkg.split('/').slice(0, 2).join('/') : pkg.split('/')[0];
  if (name === 'react' || name === 'react-dom' || name === 'scheduler') return 'vendor-react';
  if (name.startsWith('dockview')) return 'vendor-dockview';
  if (name === '@luxalgo/vela-pinets') return 'vendor-vela-pine';
  if (name === 'pinets') return 'vendor-pinets';
  if (name === '@luxalgo/vela') return 'vendor-vela';
  if (name === '@luxalgo/vela-ui' || name.startsWith('@zag-js/') || name.startsWith('@floating-ui/')
      || name.startsWith('@internationalized/')) return 'vendor-vela-ui';
  if (name === 'codemirror' || name.startsWith('@codemirror/') || name.startsWith('@lezer/')
      || name === 'crelt' || name === 'style-mod' || name === 'w3c-keyname') return 'vendor-editor';
  return undefined;
}

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    target: 'chrome130',
    sourcemap: true,
    // gzip-size reporting re-reads every chunk (incl. multi-MB sourcemaps)
    // and OOM-killed the build on the shared VM; sizes are checked from dist/.
    reportCompressedSize: false,
    // Largest legitimate chunk is vendor-vela; anything past this is a
    // regression worth seeing in the build log, not silencing.
    chunkSizeWarningLimit: 2000,
    rollupOptions: { output: { manualChunks } },
  },
  server: { port: 5173, strictPort: true },
});
