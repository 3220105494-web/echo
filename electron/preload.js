/**
 * 预加载脚本 - 暴露安全的 IPC 接口到渲染进程
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // 打开文件选择对话框
  openFileDialog: (options) => ipcRenderer.invoke('dialog:openFile', options),
  // 打开保存文件对话框
  saveFileDialog: (options) => ipcRenderer.invoke('dialog:saveFile', options),
  // 判断是否在 Electron 环境中
  isElectron: true,
});
