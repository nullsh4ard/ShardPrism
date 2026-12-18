const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  clipboard,
  nativeTheme,
  Notification
} = require('electron');

const store = require('./store');
const engine = require('./engine');
const downloader = require('./downloader');
const updater = require('./updater');

let mainWindow = null;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getThemeBackgroundColor(themeSetting) {
  if (themeSetting === 'light') return '#F2F2F7';
  if (themeSetting === 'dark') return '#131316';
  return nativeTheme.shouldUseDarkColors ? '#131316' : '#F2F2F7';
}

function applyNativeTheme(themeSetting) {
  if (themeSetting === 'light' || themeSetting === 'dark' || themeSetting === 'system') {
    nativeTheme.themeSource = themeSetting;
  }
  if (mainWindow && !mainWindow.isDestroyed() && process.platform !== 'darwin') {
    mainWindow.setBackgroundColor(getThemeBackgroundColor(themeSetting));
  }
}

function handleJobEvent(job) {
  sendToRenderer('event:jobUpdate', job);

  // Sync native OS taskbar / dock progress bar
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const progress = downloader.getAggregateProgress();
      mainWindow.setProgressBar(progress);
    } catch {}
  }

  // Optional native desktop notification on completion
  if (job && job.status === 'done') {
    const settings = store.getSettings();
    if (settings.notifications && Notification.isSupported()) {
      try {
        const n = new Notification({
          title: 'ShardPrism · Stiahnuté',
          body: `${job.title} (${job.qualityLabel})`
        });
        n.on('click', () => {
          if (job.filePath && fs.existsSync(job.filePath)) {
            shell.showItemInFolder(job.filePath);
          }
        });
        n.show();
      } catch {}
    }
  }
}

function createWindow() {
  const settings = store.getSettings();
  applyNativeTheme(settings.theme);

  const isMac = process.platform === 'darwin';
  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    show: false,
    title: 'ShardPrism',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: isMac ? '#00000000' : getThemeBackgroundColor(settings.theme),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 18, y: 18 },
          vibrancy: 'under-window',
          visualEffectState: 'active'
        }
      : {
          frame: false
        }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    // Automatically install missing yt-dlp / FFmpeg binaries in the background
    engine.ensureEngineReady((progress) => sendToRenderer('event:engineProgress', progress)).catch(() => {});
  });

  mainWindow.on('focus', () => sendToRenderer('event:windowFocused', true));
  mainWindow.on('maximize', () => sendToRenderer('event:maximizeChange', true));
  mainWindow.on('unmaximize', () => sendToRenderer('event:maximizeChange', false));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function registerIpc() {
  ipcMain.on('app:getVersionSync', (event) => {
    event.returnValue = app.getVersion();
  });

  ipcMain.on('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => { if (mainWindow) mainWindow.close(); });
  ipcMain.handle('window:isMaximized', () => (mainWindow ? mainWindow.isMaximized() : false));

  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:save', (_e, partial) => {
    const saved = store.saveSettings(partial);
    applyNativeTheme(saved.theme);
    return saved;
  });
  ipcMain.handle('dialog:pickFolder', async () => {
    if (!mainWindow) return null;
    const settings = store.getSettings();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Vyber priečinok na ukladanie',
      defaultPath: settings.downloadDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  ipcMain.handle('clipboard:readText', () => clipboard.readText());

  ipcMain.handle('engine:status', () => engine.getEngineStatus());
  ipcMain.handle('engine:updateYtDlp', () =>
    engine.installOrUpdateYtDlp((progress) => sendToRenderer('event:engineProgress', progress))
  );
  ipcMain.handle('engine:updateFfmpeg', () =>
    engine.installOrUpdateFfmpeg((progress) => sendToRenderer('event:engineProgress', progress))
  );
  ipcMain.handle('engine:ensureReady', () =>
    engine.ensureEngineReady((progress) => sendToRenderer('event:engineProgress', progress))
  );

  ipcMain.handle('media:fetchInfo', (_e, url) => downloader.fetchMediaInfo(url));
  ipcMain.handle('media:fetchPlaylist', (_e, url) => downloader.fetchPlaylistInfo(url));
  ipcMain.handle('media:download', (_e, config) => downloader.startDownload(config, handleJobEvent));
  ipcMain.handle('media:queueBatch', (_e, configs) => downloader.queueBatch(configs, handleJobEvent));
  ipcMain.handle('media:cancel', (_e, jobId) => downloader.cancelDownload(jobId));
  ipcMain.handle('media:retry', (_e, jobId) => downloader.retryDownload(jobId, handleJobEvent));
  ipcMain.handle('media:clearFinished', () => downloader.clearFinishedJobs());
  ipcMain.handle('media:getJobs', () => downloader.getAllJobs());

  ipcMain.handle('history:get', () => store.getHistory());
  ipcMain.handle('history:remove', (_e, id) => store.removeHistoryItem(id));
  ipcMain.handle('history:clear', () => store.clearHistory());

  ipcMain.handle('shell:openFile', async (_e, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'Súbor už neexistuje.' };
    const err = await shell.openPath(filePath);
    return err ? { ok: false, error: err } : { ok: true };
  });
  ipcMain.handle('shell:showInFolder', (_e, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'Súbor už neexistuje.' };
    shell.showItemInFolder(filePath);
    return { ok: true };
  });
  ipcMain.handle('shell:openExternal', (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('updates:check', () =>
    updater.checkForUpdates((status) => sendToRenderer('event:updateStatus', status))
  );
  ipcMain.handle('updates:download', () =>
    updater.downloadUpdate((status) => sendToRenderer('event:updateStatus', status))
  );
  ipcMain.handle('updates:install', () => updater.installUpdate());
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();

  setTimeout(() => {
    const settings = store.getSettings();
    if (settings.autoCheckUpdates) {
      updater.checkForUpdates((status) => sendToRenderer('event:updateStatus', status)).catch(() => {});
    }
  }, 3000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
