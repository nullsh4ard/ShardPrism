const fs = require('fs');
const path = require('path');
const https = require('https');
const { app, shell } = require('electron');
const { getSettings } = require('./store');

let latestUpdateInfo = null;
let downloadedFilePath = '';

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
    return find((n) => n.endsWith('.exe') && (n.includes('setup') || n.includes('windows'))) ||
      find((n) => n.endsWith('.exe'));
  }

  if (plat === 'darwin') {
    if (arch === 'arm64') {
      return find((n) => n.includes('arm64') && n.endsWith('.dmg')) ||
        find((n) => n.endsWith('.dmg'));
    }
    return find((n) => (n.includes('x64') || n.includes('intel')) && n.endsWith('.dmg')) ||
      find((n) => !n.includes('arm64') && n.endsWith('.dmg')) ||
      find((n) => n.endsWith('.dmg'));
  }

  return find((n) => n.endsWith('.appimage')) ||
    find((n) => n.endsWith('.deb'));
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
          if (res.statusCode === 404) return resolve({ notFound: true });
          if (res.statusCode !== 200) return reject(new Error(`GitHub API vrátilo stav ${res.statusCode}.`));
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

function downloadFileWithRedirects(url, destPath, onProgress, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) {
      return reject(new Error('Príliš veľa presmerovaní pri sťahovaní aktualizácie.'));
    }

    const req = https.get(
      url,
      { headers: { 'User-Agent': 'ShardPrism' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          return resolve(downloadFileWithRedirects(nextUrl, destPath, onProgress, redirectsLeft - 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`GitHub vrátil chybu HTTP ${res.statusCode}.`));
        }

        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let received = 0;
        const stream = fs.createWriteStream(destPath);

        const fail = (err) => {
          try { stream.destroy(); } catch {}
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
          reject(err);
        };

        res.on('data', (chunk) => {
          received += chunk.length;
          if (onProgress) {
            const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0;
            onProgress(percent, received, total);
          }
        });

        res.on('error', fail);
        stream.on('error', fail);
        stream.on('finish', () => {
          stream.close(() => resolve(destPath));
        });
        res.pipe(stream);
      }
    );

    req.setTimeout(30000, () => {
      req.destroy(new Error('Vypršal časový limit spojenia s GitHubom.'));
    });
    req.on('error', reject);
  });
}

function buildExpectedAsset(owner, repo, tag, version) {
  let name = '';
  if (process.platform === 'win32') {
    name = `ShardPrism-${version}-Windows-x64-Setup.exe`;
  } else if (process.platform === 'darwin') {
    name = `ShardPrism-${version}-macOS-${process.arch === 'arm64' ? 'arm64' : 'x64'}.dmg`;
  } else {
    name = `ShardPrism-${version}-Linux-x64.AppImage`;
  }
  return {
    name,
    browser_download_url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
  };
}

function fetchLatestViaWebRedirect(owner, repo) {
  return new Promise((resolve, reject) => {
    const webUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    const req = https.get(webUrl, { headers: { 'User-Agent': 'ShardPrism' } }, (res) => {
      res.resume();
      if (res.statusCode === 404) return resolve({ notFound: true });
      const loc = String(res.headers.location || '');
      const m = loc.match(/\/releases\/tag\/([^/?#]+)/i);
      if (!m) {
        if (loc.endsWith('/releases')) return resolve({ notFound: true });
        return reject(new Error(`Nepodarilo sa zistiť najnovšiu verziu (HTTP ${res.statusCode}).`));
      }
      const tag = decodeURIComponent(m[1]);
      const version = tag.replace(/^v/i, '');
      const asset = buildExpectedAsset(owner, repo, tag, version);
      resolve({
        viaFallback: true,
        release: {
          tag_name: tag,
          name: `ShardPrism ${tag}`,
          html_url: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`,
          body: `Nová verzia ShardPrism ${tag} je pripravená na stiahnutie z GitHub Releases.`,
          assets: [asset]
        }
      });
    });
    req.setTimeout(12000, () => req.destroy(new Error('Vypršal časový limit spojenia s GitHubom.')));
    req.on('error', reject);
  });
}

async function checkForUpdates(onStatus) {
  const settings = getSettings();
  const currentVersion = app.getVersion();
  const owner = settings.githubOwner;
  const repo = settings.githubRepo;

  if (onStatus) onStatus({ status: 'checking', currentVersion, owner, repo });

  try {
    let gh;
    try {
      gh = await fetchLatestGitHubRelease(owner, repo);
    } catch {
      // Rate-limit-free fallback when api.github.com returns 403 / 429 or transient errors
      gh = await fetchLatestViaWebRedirect(owner, repo);
    }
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
        canAutoInstall: Boolean(asset && asset.browser_download_url)
      };
      latestUpdateInfo = payload;
      if (onStatus) onStatus(payload);
      return payload;
    }

    latestUpdateInfo = null;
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
  if (!latestUpdateInfo || !latestUpdateInfo.assetUrl) {
    const message = 'Najprv skontroluj dostupnú aktualizáciu.';
    if (onStatus) onStatus({ status: 'error', message });
    return { ok: false, error: message };
  }

  const downloadsDir = app.getPath('downloads');
  const safeName = path.basename(latestUpdateInfo.assetName || `ShardPrism-v${latestUpdateInfo.latestVersion}-installer`);
  const targetPath = path.join(downloadsDir, safeName);
  const tmpPath = `${targetPath}.part`;

  try {
    if (onStatus) onStatus({ status: 'downloading', percent: 0 });

    await downloadFileWithRedirects(latestUpdateInfo.assetUrl, tmpPath, (percent) => {
      if (onStatus) onStatus({ status: 'downloading', percent });
    });

    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    fs.renameSync(tmpPath, targetPath);

    if (process.platform === 'linux' && targetPath.toLowerCase().endsWith('.appimage')) {
      try { fs.chmodSync(targetPath, 0o755); } catch {}
    }

    downloadedFilePath = targetPath;
    const donePayload = {
      ok: true,
      status: 'downloaded',
      latestVersion: latestUpdateInfo.latestVersion,
      filePath: targetPath,
      canAutoInstall: true
    };
    if (onStatus) onStatus(donePayload);
    return donePayload;
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    const message = err.message || 'Stiahnutie aktualizácie zlyhalo.';
    if (onStatus) onStatus({ status: 'error', message });
    return { ok: false, error: message };
  }
}

async function installUpdate() {
  if (!downloadedFilePath || !fs.existsSync(downloadedFilePath)) {
    return { ok: false, error: 'Inštalačný súbor nebol nájdený.' };
  }
  if (process.platform === 'linux' && downloadedFilePath.toLowerCase().endsWith('.appimage')) {
    shell.showItemInFolder(downloadedFilePath);
    return { ok: true };
  }
  const err = await shell.openPath(downloadedFilePath);
  if (err) {
    return { ok: false, error: err };
  }
  if (process.platform === 'win32') {
    setTimeout(() => app.quit(), 400);
  }
  return { ok: true };
}

module.exports = {
  checkForUpdates,
  downloadUpdate,
  installUpdate
};
