/* ShardPrism Tauri v2 Bridge — exposes the exact window.prism API used by app.js */
(() => {
  'use strict';

  if (window.prism) return; // Already provided (e.g. Electron preload)

  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || !tauri.event) {
    console.warn('Tauri runtime not detected; window.prism bridge inactive.');
    return;
  }

  const invoke = tauri.core.invoke;
  const listen = tauri.event.listen;

  function subscribe(eventName, callback) {
    let unlisten = null;
    let disposed = false;
    listen(eventName, (event) => {
      if (!disposed && typeof callback === 'function') {
        callback(event ? event.payload : undefined);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }

  const ua = navigator.userAgent || '';
  const guessPlatform = /Macintosh|Mac OS X/i.test(ua)
    ? 'darwin'
    : /Linux/i.test(ua) && !/Android/i.test(ua)
      ? 'linux'
      : 'win32';

  const prismApi = {
    platform: guessPlatform,
    arch: 'x64',
    appVersion: '2.0.2',

    getAppMeta: () => invoke('app_meta'),

    // Window chrome controls
    minimize: () => invoke('window_minimize'),
    maximize: () => invoke('window_maximize'),
    close: () => invoke('window_close'),
    isMaximized: () => invoke('window_is_maximized'),

    // Settings & filesystem
    getSettings: () => invoke('settings_get'),
    saveSettings: (partial) => invoke('settings_save', { partial: partial || {} }),
    pickFolder: () => invoke('dialog_pick_folder'),
    pickCookiesFile: () => invoke('dialog_pick_cookies_file'),
    readClipboard: () => invoke('clipboard_read_text'),

    // Engine (yt-dlp & FFmpeg)
    getEngineStatus: () => invoke('engine_status'),
    updateYtDlp: () => invoke('engine_update_ytdlp'),
    updateFfmpeg: () => invoke('engine_update_ffmpeg'),
    ensureEngineReady: () => invoke('engine_ensure_ready'),
    testCookies: () => invoke('engine_test_cookies'),

    // Browser Extension Bridge & NullShard Beta Gate
    getBridgeStatus: () => invoke('bridge_status'),
    openExtensionFolder: () => invoke('bridge_open_extension_folder'),
    activateBeta: (code) => invoke('beta_activate', { code: String(code || '') }),
    deactivateBeta: () => invoke('beta_deactivate'),
    openBetaPortal: () => invoke('beta_open_portal'),

    // Media download, playlists & queue
    fetchInfo: (url) => invoke('media_fetch_info', { url: String(url || '') }),
    fetchPlaylist: (url) => invoke('media_fetch_playlist', { url: String(url || '') }),
    startDownload: (config) => invoke('media_download', { config }),
    queueBatch: (configs) => invoke('media_queue_batch', { configs }),
    cancelDownload: (jobId) => invoke('media_cancel', { jobId: String(jobId || '') }),
    retryDownload: (jobId) => invoke('media_retry', { jobId: String(jobId || '') }),
    clearFinishedJobs: () => invoke('media_clear_finished'),
    getJobs: () => invoke('media_get_jobs'),

    // History & Shell
    getHistory: () => invoke('history_get'),
    removeHistoryItem: (id) => invoke('history_remove', { id: String(id || '') }),
    clearHistory: () => invoke('history_clear'),
    openFile: (filePath) => invoke('shell_open_file', { filePath: String(filePath || '') }),
    showInFolder: (filePath) => invoke('shell_show_in_folder', { filePath: String(filePath || '') }),
    openExternal: (url) => invoke('shell_open_external', { url: String(url || '') }),

    // GitHub Updates
    checkUpdates: () => invoke('updates_check'),
    downloadUpdate: () => invoke('updates_download'),
    installUpdate: () => invoke('updates_install'),

    // Event subscriptions
    onJobUpdate: (cb) => subscribe('event:jobUpdate', cb),
    onUpdateStatus: (cb) => subscribe('event:updateStatus', cb),
    onEngineProgress: (cb) => subscribe('event:engineProgress', cb),
    onMaximizeChange: (cb) => subscribe('event:maximizeChange', cb),
    onWindowFocused: (cb) => subscribe('event:windowFocused', cb),
    onCookiesSynced: (cb) => subscribe('event:cookiesSynced', cb)
  };

  window.prism = prismApi;
})();
