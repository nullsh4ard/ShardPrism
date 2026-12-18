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
  pickCookiesFile: () => ipcRenderer.invoke('dialog:pickCookiesFile'),
  readClipboard: () => ipcRenderer.invoke('clipboard:readText'),

  // Engine (yt-dlp & FFmpeg)
  getEngineStatus: () => ipcRenderer.invoke('engine:status'),
  updateYtDlp: () => ipcRenderer.invoke('engine:updateYtDlp'),
  updateFfmpeg: () => ipcRenderer.invoke('engine:updateFfmpeg'),
  ensureEngineReady: () => ipcRenderer.invoke('engine:ensureReady'),
  testCookies: () => ipcRenderer.invoke('engine:testCookies'),

  // Browser Extension Bridge & NullShard Beta Gate
  getBridgeStatus: () => ipcRenderer.invoke('bridge:status'),
  openExtensionFolder: () => ipcRenderer.invoke('bridge:openExtensionFolder'),
  activateBeta: (code) => ipcRenderer.invoke('beta:activate', code),
  deactivateBeta: () => ipcRenderer.invoke('beta:deactivate'),
  openBetaPortal: () => ipcRenderer.invoke('beta:openPortal'),

  // Media download, playlists & queue
  fetchInfo: (url) => ipcRenderer.invoke('media:fetchInfo', url),
  fetchPlaylist: (url) => ipcRenderer.invoke('media:fetchPlaylist', url),
  startDownload: (config) => ipcRenderer.invoke('media:download', config),
  queueBatch: (configs) => ipcRenderer.invoke('media:queueBatch', configs),
  cancelDownload: (jobId) => ipcRenderer.invoke('media:cancel', jobId),
  retryDownload: (jobId) => ipcRenderer.invoke('media:retry', jobId),
  clearFinishedJobs: () => ipcRenderer.invoke('media:clearFinished'),
  getJobs: () => ipcRenderer.invoke('media:getJobs'),

  // History & Shell
  getHistory: () => ipcRenderer.invoke('history:get'),
  removeHistoryItem: (id) => ipcRenderer.invoke('history:remove', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  openFile: (filePath) => ipcRenderer.invoke('shell:openFile', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('shell:showInFolder', filePath),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // GitHub Updates
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),

  // Event subscriptions
  onJobUpdate: (cb) => subscribe('event:jobUpdate', cb),
  onUpdateStatus: (cb) => subscribe('event:updateStatus', cb),
  onEngineProgress: (cb) => subscribe('event:engineProgress', cb),
  onMaximizeChange: (cb) => subscribe('event:maximizeChange', cb),
  onWindowFocused: (cb) => subscribe('event:windowFocused', cb),
  onCookiesSynced: (cb) => subscribe('event:cookiesSynced', cb)
});
