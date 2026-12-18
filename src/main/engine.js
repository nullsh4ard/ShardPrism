const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { app } = require('electron');

const MIN_YTDLP_VERSION = '2026.12.01';
let activeEnsurePromise = null;
let cachedJsRuntime = undefined;

function isVersionOlder(current, minimum) {
  const parse = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
  const a = parse(current);
  const b = parse(minimum);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) < (b[i] || 0)) return true;
    if ((a[i] || 0) > (b[i] || 0)) return false;
  }
  return false;
}

async function resolveJsRuntime() {
  if (cachedJsRuntime !== undefined) return cachedJsRuntime;
  const denoProbe = await probeVersion(exeName('deno'), ['--version']);
  if (denoProbe.available) {
    cachedJsRuntime = 'deno';
    return cachedJsRuntime;
  }
  const nodeProbe = await probeVersion(exeName('node'), ['--version']);
  if (nodeProbe.available) {
    cachedJsRuntime = 'node';
    return cachedJsRuntime;
  }
  cachedJsRuntime = null;
  return null;
}

function getBinDir() {
  const dir = path.join(app.getPath('userData'), 'bin');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function exeName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

function getLocalYtDlpPath() {
  return path.join(getBinDir(), exeName('yt-dlp'));
}

function getLocalFfmpegPath() {
  return path.join(getBinDir(), exeName('ffmpeg'));
}

function resolveYtDlp() {
  const local = getLocalYtDlpPath();
  if (fs.existsSync(local)) return { path: local, source: 'managed' };
  return { path: exeName('yt-dlp'), source: 'system' };
}

function resolveFfmpeg() {
  const local = getLocalFfmpegPath();
  if (fs.existsSync(local)) return { path: local, source: 'managed' };
  return { path: exeName('ffmpeg'), source: 'system' };
}

function probeVersion(binPath, args) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const child = spawn(binPath, args, {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      });

      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ available: false, path: binPath, version: null });
      }, 6000);

      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.on('error', () => {
        clearTimeout(timer);
        finish({ available: false, path: binPath, version: null });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && stdout.trim()) {
          const firstLine = stdout.trim().split(/\r?\n/)[0].trim();
          finish({ available: true, path: binPath, version: firstLine });
        } else {
          finish({ available: false, path: binPath, version: null });
        }
      });
    } catch {
      finish({ available: false, path: binPath, version: null });
    }
  });
}

async function getEngineStatus() {
  const yt = resolveYtDlp();
  const ff = resolveFfmpeg();

  const [ytStatus, ffStatus] = await Promise.all([
    probeVersion(yt.path, ['--version']),
    probeVersion(ff.path, ['-version'])
  ]);

  let ffVersion = ffStatus.version;
  if (ffVersion) {
    const m = ffVersion.match(/ffmpeg version ([^\s]+)/i);
    if (m) ffVersion = m[1];
  }

  return {
    ytdlp: { ...ytStatus, source: ytStatus.available ? yt.source : null },
    ffmpeg: { ...ffStatus, version: ffVersion, source: ffStatus.available ? ff.source : null }
  };
}

function getYtDlpDownloadUrl() {
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
  if (process.platform === 'win32') return base + 'yt-dlp.exe';
  if (process.platform === 'darwin') return base + 'yt-dlp_macos';
  return base + 'yt-dlp_linux';
}

function getFfmpegDownloadUrl() {
  const base = 'https://github.com/eugeneware/ffmpeg-static/releases/latest/download/';
  if (process.platform === 'win32') return base + 'ffmpeg-win32-x64.gz';
  if (process.platform === 'darwin') {
    return base + (process.arch === 'arm64' ? 'ffmpeg-darwin-arm64.gz' : 'ffmpeg-darwin-x64.gz');
  }
  return base + 'ffmpeg-linux-x64.gz';
}

function downloadWithRedirects(url, destPath, options = {}, redirectsLeft = 6) {
  const { gunzip = false, onProgress = null } = options;
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) {
      return reject(new Error('Príliš veľa presmerovaní pri sťahovaní z GitHubu.'));
    }

    const req = https.get(
      url,
      { headers: { 'User-Agent': 'ShardPrism' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          return resolve(downloadWithRedirects(nextUrl, destPath, options, redirectsLeft - 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`GitHub vrátil chybu HTTP ${res.statusCode}.`));
        }

        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let received = 0;
        let settled = false;
        const fileStream = fs.createWriteStream(destPath);

        const fail = (err) => {
          if (settled) return;
          settled = true;
          try { fileStream.destroy(); } catch {}
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
          reject(err);
        };

        res.on('data', (chunk) => {
          received += chunk.length;
          if (onProgress) {
            const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : null;
            onProgress({ percent, received, total });
          }
        });

        res.on('error', fail);
        fileStream.on('error', fail);
        fileStream.on('finish', () => {
          fileStream.close(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        });

        if (gunzip) {
          const unzip = zlib.createGunzip();
          unzip.on('error', fail);
          res.pipe(unzip).pipe(fileStream);
        } else {
          res.pipe(fileStream);
        }
      }
    );

    req.setTimeout(30000, () => {
      req.destroy(new Error('Vypršal časový limit spojenia s GitHubom.'));
    });
    req.on('error', reject);
  });
}

async function installBinary({ tool, label, url, targetPath, gunzip, versionArgs, parseVersion, onProgress }) {
  const tmpPath = `${targetPath}.${Date.now()}.part`;
  const emit = (payload) => {
    if (onProgress) onProgress({ tool, ...payload });
  };

  emit({ status: 'starting', percent: 0, message: `Pripájam sa na GitHub pre ${label}…` });

  try {
    await downloadWithRedirects(url, tmpPath, {
      gunzip,
      onProgress: ({ percent, received, total }) => {
        emit({
          status: 'downloading',
          percent,
          received,
          total,
          message: percent != null
            ? `Sťahujem ${label} z GitHubu… ${percent}%`
            : `Sťahujem ${label} z GitHubu…`
        });
      }
    });

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o755);
    }

    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    fs.renameSync(tmpPath, targetPath);

    emit({ status: 'verifying', percent: 99, message: `Overujem ${label}…` });
    const status = await probeVersion(targetPath, versionArgs);
    if (!status.available) {
      throw new Error(`Stiahnutý súbor ${label} sa nepodarilo spustiť.`);
    }

    const version = parseVersion ? parseVersion(status.version) : status.version;
    emit({
      status: 'done',
      percent: 100,
      version,
      message: `${label} ${version} je pripravené.`
    });
    return { ok: true, tool, version, path: targetPath };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    emit({ status: 'error', percent: 0, message: err.message });
    throw err;
  }
}

async function installOrUpdateYtDlp(onProgress) {
  return installBinary({
    tool: 'ytdlp',
    label: 'yt-dlp',
    url: getYtDlpDownloadUrl(),
    targetPath: getLocalYtDlpPath(),
    gunzip: false,
    versionArgs: ['--version'],
    onProgress
  });
}

async function installOrUpdateFfmpeg(onProgress) {
  return installBinary({
    tool: 'ffmpeg',
    label: 'FFmpeg',
    url: getFfmpegDownloadUrl(),
    targetPath: getLocalFfmpegPath(),
    gunzip: true,
    versionArgs: ['-version'],
    parseVersion: (raw) => {
      const m = String(raw || '').match(/ffmpeg version ([^\s]+)/i);
      return m ? m[1] : raw;
    },
    onProgress
  });
}

function isInstalling() {
  return Boolean(activeEnsurePromise);
}

async function ensureEngineReady(onProgress) {
  if (activeEnsurePromise) return activeEnsurePromise;

  activeEnsurePromise = (async () => {
    const status = await getEngineStatus();
    const wrap = (payload) => {
      if (onProgress) onProgress({ phase: 'auto-install', ...payload });
    };

    try {
      const needsYtDlp = !status.ytdlp.available ||
        (status.ytdlp.source === 'system' && isVersionOlder(status.ytdlp.version, MIN_YTDLP_VERSION));
      if (needsYtDlp) {
        await installOrUpdateYtDlp(wrap);
      }
      if (!status.ffmpeg.available) {
        await installOrUpdateFfmpeg(wrap);
      }
    } finally {
      activeEnsurePromise = null;
    }

    const finalStatus = await getEngineStatus();
    if (finalStatus.ytdlp.available && finalStatus.ffmpeg.available) {
      wrap({ tool: 'all', status: 'ready', percent: 100, message: 'Jadro je pripravené.' });
    }
    return finalStatus;
  })();

  return activeEnsurePromise;
}

module.exports = {
  resolveYtDlp,
  resolveFfmpeg,
  resolveJsRuntime,
  getEngineStatus,
  installOrUpdateYtDlp,
  installOrUpdateFfmpeg,
  ensureEngineReady,
  isInstalling
};
