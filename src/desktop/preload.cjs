const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('studio', {
  request: (method, params) => ipcRenderer.invoke('studio:request', method, params),
  dirty: (value) => ipcRenderer.send('studio:dirty', value),
  onClose: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('studio:close', listener);
    return () => ipcRenderer.removeListener('studio:close', listener);
  },
  exit: () => ipcRenderer.send('studio:exit'),
});
