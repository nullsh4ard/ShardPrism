const https = require('https');
const { app } = require('electron');
const { getSettings } = require('./store');

let autoUpdater = null;
let autoUpdaterConfigured = false;
let currentListener = null;

function compareSemver(a, b) {
  const clean = (v) => String(v || '0.0.0').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function pickAssetForPlatform(assets) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const plat = process.platform;
  const arch = process.arch;

  const find = (pred) => assets.find((a) => a && a.name && pred(a.name.toLowerCase()));

  if (plat === 'win32') {
    return find((n) => n.endsWith('.exe') && n.includes('setup')) ||
      find((n) => n.endsWith('.exe')) ||
      find((n) => n.endsWith('.msi'));
  }

  if (plat === 'darwin') {
    if (arch === 'arm64') {
      return find((n) => n.includes('arm64') && n.endsWith('.dmg')) ||
        find((n) => n.includes('arm64') && n.endsWith('.zip')) ||
        find((n) => n.endsWith('.dmg'));
    }
    return find((n) => (n.includes('x64') || n.includes('intel')) && n.endsWith('.dmg')) ||
      find((n) => !n.includes('arm64') && n.endsWith('.dmg')) ||
      find((n) => n.endsWith('.dmg'));
  }

  return find((n) => n.endsWith('.appimage')) ||
    find((n) => n.endsWith('.deb')) ||
    find((n) => n.endsWith('.tar.gz'));
}

function fetchLatestGitHubRelease(owner, repo) {
  return new Promise((resolve, reject) => {
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    const req = https.get(
      apiUrl,
      {
        headers: {
          'User-Agent': 'ShardPrism',
          Accept: 'application/vnd.github+json'
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk.toString('utf8'); });
        res.on('end', () => {
          if (res.statusCode === 404) {
            return resolve({ notFound: true });
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`GitHub API vrátilo stav ${res.statusCode}.`));
          }
          try {
            resolve({ release: JSON.parse(body) });
          } catch {
            reject(new Error('Neplatná odpoveď z GitHub Releases API.'));
          }
        });
      }
    );
    req.setTimeout(12000, () => {
      req.destroy(new Error('Vypršal časový limit spojenia s GitHubom.'));
    });
    req.on('error', reject);
  });
}

function ensureAutoUpdater(onStatus) {
  currentListener = onStatus;
  if (!app.isPackaged) return null;

  const settings = getSettings();
  if (!autoUpdater) {
    try {
      ({ autoUpdater } = require('electron-updater'));
    } catch {
      return null;
    }
  }

  if (!autoUpdaterConfigured && autoUpdater) {
    autoUpdaterConfigured = true;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-available', (info) => {
      if (currentListener) {
        currentListener({
          status: 'available',
          currentVersion: app.getVersion(),
          latestVersion: info.version,
          releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '',
          canAutoInstall: true
        });
      }
    });

    autoUpdater.on('update-not-available', () => {
      if (currentListener) {
        currentListener({
          status: 'up-to-date',
          currentVersion: app.getVersion(),
          latestVersion: app.getVersion()
        });
      }
    });

    autoUpdater.on('download-progress', (progress) => {
      if (currentListener) {
        currentListener({
          status: 'downloading',
          percent: Math.round(progress.percent || 0),
          bytesPerSecond: progress.bytesPerSecond || 0
        });
      }
    });

    autoUpdater.on('update-downloaded', (info) => {
      if (currentListener) {
        currentListener({
          status: 'downloaded',
          latestVersion: info.version,
          canAutoInstall: true
        });
      }
    });

    autoUpdater.on('error', (err) => {
      if (currentListener) {
        currentListener({
          status: 'error',
          message: err.message
        });
      }
    });
  }

  if (autoUpdater) {
    try {
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: settings.githubOwner,
        repo: settings.githubRepo
      });
    } catch {}
  }

  return autoUpdater;
}

async function checkForUpdates(onStatus) {
  const settings = getSettings();
  const currentVersion = app.getVersion();
  const owner = settings.githubOwner;
  const repo = settings.githubRepo;

  if (onStatus) {
    onStatus({ status: 'checking', currentVersion, owner, repo });
  }

  const updater = ensureAutoUpdater(onStatus);

  try {
    const gh = await fetchLatestGitHubRelease(owner, repo);
    if (gh.notFound) {
      const payload = {
        status: 'no-release',
        currentVersion,
        owner,
        repo,
        message: `Na GitHube (${owner}/${repo}) zatiaľ nie je publikovaný žiadny release.`
      };
      if (onStatus) onStatus(payload);
      return payload;
    }

    const release = gh.release;
    const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
    const asset = pickAssetForPlatform(release.assets);

    if (compareSemver(latestVersion, currentVersion) > 0) {
      // Trigger electron-updater metadata check when packaged for seamless auto-download
      if (updater) {
        try {
          await updater.checkForUpdates();
        } catch {}
      }

      const payload = {
        status: 'available',
        currentVersion,
        latestVersion,
        releaseName: release.name || `v${latestVersion}`,
        releaseNotes: release.body || '',
        releaseUrl: release.html_url || `https://github.com/${owner}/${repo}/releases/latest`,
        assetUrl: asset ? asset.browser_download_url : '',
        assetName: asset ? asset.name : '',
        publishedAt: release.published_at || '',
        canAutoInstall: Boolean(updater)
      };
      if (onStatus) onStatus(payload);
      return payload;
    }

    const payload = {
      status: 'up-to-date',
      currentVersion,
      latestVersion: latestVersion || currentVersion,
      releaseUrl: release.html_url || `https://github.com/${owner}/${repo}/releases`,
      owner,
      repo
    };
    if (onStatus) onStatus(payload);
    return payload;
  } catch (err) {
    const payload = {
      status: 'error',
      currentVersion,
      owner,
      repo,
      message: err.message || 'Kontrola aktualizácií zlyhala.'
    };
    if (onStatus) onStatus(payload);
    return payload;
  }
}

async function downloadUpdate(onStatus) {
  const updater = ensureAutoUpdater(onStatus);
  if (!updater) {
    throw new Error('Automatická inštalácia je dostupná len v nainštalovanej verzii aplikácie. Stiahni súbor z GitHub Releases.');
  }
  await updater.downloadUpdate();
  return { ok: true };
}

function installUpdate() {
  if (autoUpdater) {
    autoUpdater.quitAndInstall(false, true);
    return true;
  }
  return false;
}

module.exports = {
  checkForUpdates,
  downloadUpdate,
  installUpdate
};
