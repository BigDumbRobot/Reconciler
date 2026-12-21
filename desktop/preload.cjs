// The page's bridge to the Mac: native folder dialogs (main.cjs checks that its own page is asking).
const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('reconcileShell', {
  pickFolder: (kind, current) => ipcRenderer.invoke('reconcile:pick-folder', kind === 'backup' ? 'backup' : 'master', typeof current === 'string' ? current : ''),
});
