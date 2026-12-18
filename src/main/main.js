const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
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
const bridge = require('./bridge');
const beta = require('./beta');

let mainWindow = null;
let tray = null;
let isQuitting = false;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getIconPath() {
  return path.join(__dirname, '..', '..', 'build', 'icon.png');
}

function getExtensionDir() {
  if (app.isPackaged) {
    const packaged = path.join(process.resourcesPath, 'extension');
    if (fs.existsSync(packaged)) return packaged;
  }
  return path.join(__dirname, '..', '..', 'extension');
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function showOsNotification(title, body, onClick) {
  if (!Notification.isSupported()) return;
  try {
    const n = new Notification({
      title,
      body,
      icon: fs.existsSync(getIconPath()) ? getIconPath() : undefined
    });
    if (onClick) n.on('click', onClick);
    n.show();
  } catch {}
}

function getActiveJobCount() {
  return downloader.getAllJobs().filter(
    (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'processing'
  ).length;
}

function updateTrayMenu() {
  if (!tray) return;
  const active = getActiveJobCount();
  const betaUnlocked = Boolean(store.getSettings().betaUnlocked);
  tray.setToolTip(active > 0 ? `ShardPrism · Sťahujem (${active})` : 'ShardPrism · Beží na pozadí');
  const items = [
    { label: 'Otvoriť ShardPrism', click: showWindow },
    { label: active > 0 ? `Aktívne sťahovania: ${active}` : 'Žiadne aktívne sťahovania', enabled: false }
  ];
  if (betaUnlocked) {
    items.push({ type: 'separator' });
    items.push({
      label: 'Otvoriť priečinok rozšírenia',
      click: () => {
        const dir = getExtensionDir();
        if (fs.existsSync(dir)) shell.openPath(dir);
      }
    });
  }
  items.push({ type: 'separator' });
  items.push({
    label: 'Ukončiť ShardPrism',
    click: () => {
      isQuitting = true;
      app.quit();
    }
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  if (tray) return;
  const iconPath = getIconPath();
  let img = nativeImage.createEmpty();
  if (fs.existsSync(iconPath)) {
    img = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
  }
  tray = new Tray(img);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  updateTrayMenu();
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
  updateTrayMenu();

  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setProgressBar(downloader.getAggregateProgress());
    } catch {}
  }

  // Always notify the OS on download error so background queue failures are never silent
  if (job && job.status === 'error') {
    const errText = job.error || 'Sťahovanie zlyhalo.';
    showOsNotification(
      'ShardPrism · Chyba sťahovania',
      `${job.title}: ${errText}`,
      showWindow
    );
    return;
  }

  // Completion notification only when user keeps notifications enabled
  if (job && job.status === 'done') {
    const settings = store.getSettings();
    if (settings.notifications) {
      showOsNotification(
        'ShardPrism · Stiahnuté',
        `${job.title} (${job.qualityLabel})`,
        () => {
          if (job.filePath && fs.existsSync(job.filePath)) {
            shell.showItemInFolder(job.filePath);
          }
        }
      );
    }
  }
}

function createWindow() {
  const settings = store.getSettings();
  applyNativeTheme(settings.theme);

  const isMac = process.platform === 'darwin';
  const iconPath = getIconPath();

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
    engine.ensureEngineReady((progress) => sendToRenderer('event:engineProgress', progress)).catch(() => {});
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && store.getSettings().runInBackground) {
      event.preventDefault();
      mainWindow.hide();
      return;
    }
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
  ipcMain.on('window:close', () => {
    if (!mainWindow) return;
    if (!isQuitting && store.getSettings().runInBackground) {
      mainWindow.hide();
    } else {
      mainWindow.close();
    }
  });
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
  ipcMain.handle('dialog:pickCookiesFile', async () => {
    if (!mainWindow) return { ok: false, canceled: true };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Vyber súbor cookies.txt (Netscape formát)',
      filters: [{ name: 'Cookies súbor', extensions: ['txt'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const fp = res.filePaths[0];
    const check = downloader.validateCookiesFile(fp);
    if (!check.ok) return check;
    store.saveSettings({ cookiesBrowser: 'file', cookiesFilePath: fp });
    return check;
  });
  ipcMain.handle('clipboard:readText', () => clipboard.readText());

  ipcMain.handle('engine:status', () => engine.getEngineStatus());
  ipcMain.handle('engine:testCookies', () => downloader.testCookies());
  ipcMain.handle('engine:updateYtDlp', () =>
    engine.installOrUpdateYtDlp((progress) => sendToRenderer('event:engineProgress', progress))
  );
  ipcMain.handle('engine:updateFfmpeg', () =>
    engine.installOrUpdateFfmpeg((progress) => sendToRenderer('event:engineProgress', progress))
  );
  ipcMain.handle('engine:ensureReady', () =>
    engine.ensureEngineReady((progress) => sendToRenderer('event:engineProgress', progress))
  );

  ipcMain.handle('bridge:status', () => bridge.getBridgeStatus());
  ipcMain.handle('bridge:openExtensionFolder', async () => {
    if (!store.getSettings().betaUnlocked) {
      return { ok: false, error: 'Vyžaduje aktivovaný NullShard Beta prístup.' };
    }
    const dir = getExtensionDir();
    if (!fs.existsSync(dir)) return { ok: false, error: 'Priečinok rozšírenia nebol nájdený.' };
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, dir };
  });

  ipcMain.handle('beta:openPortal', () => {
    shell.openExternal(beta.BETA_PORTAL_URL);
    return true;
  });
  ipcMain.handle('beta:activate', (_e, code) => {
    if (!beta.verifyBetaCode(code)) {
      return { ok: false, error: 'Neplatný 6-miestny beta kód.' };
    }
    store.saveSettings({ betaUnlocked: true });
    bridge.startBridge({
      onJobEvent: handleJobEvent,
      onCookiesSynced: (info) => sendToRenderer('event:cookiesSynced', info),
      onError: (title, message) => showOsNotification(title, message, showWindow)
    });
    updateTrayMenu();
    return { ok: true, bridge: bridge.getBridgeStatus() };
  });
  ipcMain.handle('beta:deactivate', () => {
    const cur = store.getSettings();
    store.saveSettings({
      betaUnlocked: false,
      cookiesBrowser: cur.cookiesBrowser === 'extension' ? 'none' : cur.cookiesBrowser
    });
    bridge.stopBridge();
    updateTrayMenu();
    return { ok: true };
  });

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

if (process.platform === 'win32') {
  app.setAppUserModelId('ShardPrism');
}

// Enforce single instance so launching while minimized to tray focuses existing app
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    createTray();

    if (store.getSettings().betaUnlocked) {
      bridge.startBridge({
        onJobEvent: handleJobEvent,
        onCookiesSynced: (info) => sendToRenderer('event:cookiesSynced', info),
        onError: (title, message) => showOsNotification(title, message, showWindow)
      });
    }

    setTimeout(() => {
      const settings = store.getSettings();
      if (settings.autoCheckUpdates) {
        updater.checkForUpdates((status) => sendToRenderer('event:updateStatus', status)).catch(() => {});
      }
    }, 3000);

    app.on('activate', showWindow);
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  bridge.stopBridge();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !store.getSettings().runInBackground) {
    app.quit();
  }
});
