const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('tt', {
  engine: () => ipcRenderer.invoke('engine:info'),
  newWindow: (opts) => ipcRenderer.invoke('window:new', opts),
  displays: () => ipcRenderer.invoke('window:displays'),
  onEngineExit: (cb) => ipcRenderer.on('engine:exit', (_e, info) => cb(info)),
  onEngineRestarted: (cb) => ipcRenderer.on('engine:restarted', (_e, info) => cb(info)),
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  reportPositions: (count) => ipcRenderer.send('engine:positions', count),
  reportCloseGuard: (report) => ipcRenderer.send('engine:close-guard', report),
});
