/**
 * 预加载脚本 — 向渲染进程暴露安全的 IPC 接口
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoApp', {
  // ---- 文件对话框 ----
  openFileDialog: (options) => ipcRenderer.invoke('dialog:openFile', options),
  saveFileDialog: (options) => ipcRenderer.invoke('dialog:saveFile', options),

  // ---- 应用信息 ----
  getInfo: () => ipcRenderer.invoke('app:getInfo'),
  isElectron: true,

  // ---- 开机自启 ----
  setAutoStart: (enabled) => ipcRenderer.invoke('app:setAutoStart', enabled),
  getAutoStart: () => ipcRenderer.invoke('app:getAutoStart'),

  // ---- 原生通知 ----
  notify: (opts) => ipcRenderer.invoke('app:notify', opts),

  // ---- 窗口控制 ----
  minimizeToTray: () => ipcRenderer.send('window:minimizeToTray'),

  // ---- 桌宠状态 ----
  setPetState: (state) => ipcRenderer.invoke('pet:setState', state),
  togglePet: () => ipcRenderer.invoke('pet:toggle'),
  openCall: (slug) => ipcRenderer.invoke('call:open', slug),
});
