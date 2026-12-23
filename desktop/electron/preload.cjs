const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('tt', {
  engine: () => ipcRenderer.invoke('engine:info'),
  newWindow: (opts) => ipcRenderer.invoke('window:new', opts),
  displays: () => ipcRenderer.invoke('window:displays'),
  onEngineExit: (cb) => ipcRenderer.on('engine:exit', (_e, info) => cb(info)),
  prefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (patch) => ipcRenderer.invoke('prefs:set', patch),
  quit: () => ipcRenderer.invoke('app:quit'),
  // Windows notifications (notifyRules.cjs): a one-way notice to the main process, which decides whether to show it;
  // nothing comes back, and the page never sees the engine's control token
  notify: (notice) => ipcRenderer.send('notify:show', notice),
  onNavigate: (cb) => ipcRenderer.on('nav:panel', (_e, panel) => cb(String(panel))),
});
