/**
 * Voice call preload - exposes safe controls to the call renderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoCall', {
  close: () => ipcRenderer.invoke('call:close'),
  openChat: () => ipcRenderer.invoke('pet:openChat'),
  setPetState: (state) => ipcRenderer.invoke('pet:setState', state),
  onCharacterChanged: (callback) => {
    const listener = (event, slug) => callback(slug);
    ipcRenderer.on('call:set-character', listener);
    return () => ipcRenderer.removeListener('call:set-character', listener);
  },
});
