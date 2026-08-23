/**
 * Pet preload - exposes a narrow IPC surface to the desktop pet renderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoPet', {
  getState: () => ipcRenderer.invoke('pet:getState'),
  getServerUrl: () => ipcRenderer.invoke('app:getServerUrl'),
  setState: (state) => ipcRenderer.invoke('pet:setState', state),
  moveBy: (dx, dy) => ipcRenderer.invoke('pet:moveBy', dx, dy),
  openChat: () => ipcRenderer.invoke('pet:openChat'),
  openCall: (slug) => ipcRenderer.invoke('call:open', slug),
  onStateChanged: (callback) => {
    const listener = (event, state) => callback(state);
    ipcRenderer.on('pet:state-changed', listener);
    return () => ipcRenderer.removeListener('pet:state-changed', listener);
  },
});
