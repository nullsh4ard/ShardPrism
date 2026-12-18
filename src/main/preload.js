const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('prism', {
  platform: process.platform,
  arch: process.arch,
  appVersion: ipcRenderer.sendSync('app:getVersionSync'),

  // Window chrome controls (Windows / Linux)
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // Settings & filesystem
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  readClipboard: () => ipcRenderer.invoke('clipboard:readText'),

  // Engine (yt-dlp & FFmpeg)
  getEngineStatus: () => ipcRenderer.invoke('engine:status'),
  updateYtDlp: () => ipcRenderer.invoke('engine:updateYtDlp'),

  // Media download & history
  fetchInfo: (url) => ipcRenderer.invoke('media:fetchInfo', url),
  startDownload: (config) => ipcRenderer.invoke('media:download', config),
  cancelDownload: (jobId) => ipcRenderer.invoke('media:cancel', jobId),
  getJobs: () => ipcRenderer.invoke('media:getJobs'),
  getHistory: () => ipcRenderer.invoke('history:get'),
  removeHistoryItem: (id) => ipcRenderer.invoke('history:remove', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  openFile: (filePath) => ipcRenderer.invoke('shell:openFile', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('shell:showInFolder', filePath),

  // GitHub Updates
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Event subscriptions
  onJobUpdate: (cb) => subscribe('event:jobUpdate', cb),
  onUpdateStatus: (cb) => subscribe('event:updateStatus', cb),
  onEngineProgress: (cb) => subscribe('event:engineProgress', cb),
  onMaximizeChange: (cb) => subscribe('event:maximizeChange', cb)
});
