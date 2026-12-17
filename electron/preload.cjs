// Мост между окном панели и приложением. Странице доступно только то, что здесь перечислено.
const { contextBridge, ipcRenderer } = require('electron');

const tokenArg = process.argv.find((a) => a.startsWith('--sp-token='));

contextBridge.exposeInMainWorld('streamPanelApp', {
  token: tokenArg ? tokenArg.slice('--sp-token='.length) : '',
  get: () => ipcRenderer.invoke('app:get'),
  set: (s) => ipcRenderer.invoke('app:set', s),
  checkUpdates: () => ipcRenderer.invoke('app:checkUpdates'),
  installUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  openData: () => ipcRenderer.invoke('app:openData'),
  onState: (cb) => ipcRenderer.on('app-state', (_e, s) => cb(s)),
  onShowSettings: (cb) => ipcRenderer.on('show-settings', () => cb()),
});
