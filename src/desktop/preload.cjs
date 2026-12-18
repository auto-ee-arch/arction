const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('studio', {
  request: (method, params) => ipcRenderer.invoke('studio:request', method, params),
  dirty: (value) => ipcRenderer.send('studio:dirty', value),
  onClose: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('studio:close', listener);
    return () => ipcRenderer.removeListener('studio:close', listener);
  },
  onExternalChange: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('studio:external-change', listener);
    return () => ipcRenderer.removeListener('studio:external-change', listener);
  },
  onEvent: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('studio:event', listener);
    return () => ipcRenderer.removeListener('studio:event', listener);
  },
  openPopout: () => ipcRenderer.invoke('studio:popout-open'),
  syncPopout: (payload) => ipcRenderer.send('studio:popout-sync', payload),
  onPopoutState: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('studio:popout-state', listener);
    return () => ipcRenderer.removeListener('studio:popout-state', listener);
  },
  commitFromPopout: (payload) => ipcRenderer.send('studio:popout-commit', payload),
  onPopoutCommit: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('studio:popout-commit', listener);
    return () => ipcRenderer.removeListener('studio:popout-commit', listener);
  },
  exit: () => ipcRenderer.send('studio:exit'),
});
