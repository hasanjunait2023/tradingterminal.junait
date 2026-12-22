const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('tt', {
  engine: () => ipcRenderer.invoke('engine:info'),
  newWindow: (opts) => ipcRenderer.invoke('window:new', opts),
  displays: () => ipcRenderer.invoke('window:displays'),
  onEngineExit: (cb) => ipcRenderer.on('engine:exit', (_e, info) => cb(info)),
  prefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (patch) => ipcRenderer.invoke('prefs:set', patch),
  quit: () => ipcRenderer.invoke('app:quit'),
});
