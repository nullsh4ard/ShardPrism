const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const { app } = require('electron');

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
  if (fs.existsSync(local)) {
    return { path: local, source: 'managed' };
  }
  return { path: exeName('yt-dlp'), source: 'system' };
}

function resolveFfmpeg() {
  const local = getLocalFfmpegPath();
  if (fs.existsSync(local)) {
    return { path: local, source: 'managed' };
  }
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

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });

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
    ytdlp: {
      ...ytStatus,
      source: ytStatus.available ? yt.source : null
    },
    ffmpeg: {
      ...ffStatus,
      version: ffVersion,
      source: ffStatus.available ? ff.source : null
    }
  };
}

function getYtDlpDownloadUrl() {
  const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
  if (process.platform === 'win32') return base + 'yt-dlp.exe';
  if (process.platform === 'darwin') return base + 'yt-dlp_macos';
  return base + 'yt-dlp_linux';
}

function downloadWithRedirects(url, destPath, onProgress, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) {
      return reject(new Error('Príliš veľa presmerovaní pri sťahovaní yt-dlp.'));
    }

    const req = https.get(
      url,
      { headers: { 'User-Agent': 'ShardPrism' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          return resolve(downloadWithRedirects(nextUrl, destPath, onProgress, redirectsLeft - 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`GitHub vrátil chybu HTTP ${res.statusCode}.`));
        }

        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let received = 0;
        const fileStream = fs.createWriteStream(destPath);

        res.on('data', (chunk) => {
          received += chunk.length;
          if (onProgress) {
            const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
            onProgress({ status: 'downloading', percent, received, total });
          }
        });

        res.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close(() => resolve());
        });

        fileStream.on('error', (err) => {
          try { fs.unlinkSync(destPath); } catch {}
          reject(err);
        });
      }
    );

    req.on('error', (err) => {
      reject(err);
    });
  });
}

async function installOrUpdateYtDlp(onProgress) {
  const targetPath = getLocalYtDlpPath();
  const tmpPath = `${targetPath}.${Date.now()}.part`;
  const url = getYtDlpDownloadUrl();

  if (onProgress) onProgress({ status: 'starting', percent: 0, message: 'Pripájam sa na GitHub…' });

  try {
    await downloadWithRedirects(url, tmpPath, onProgress);

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o755);
    }

    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    fs.renameSync(tmpPath, targetPath);

    const status = await probeVersion(targetPath, ['--version']);
    if (!status.available) {
      throw new Error('Stiahnutý súbor yt-dlp sa nepodarilo spustiť.');
    }

    if (onProgress) {
      onProgress({ status: 'done', percent: 100, version: status.version, message: `yt-dlp ${status.version} je pripravené.` });
    }
    return { ok: true, version: status.version, path: targetPath };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    if (onProgress) {
      onProgress({ status: 'error', percent: 0, message: err.message });
    }
    throw err;
  }
}

module.exports = {
  resolveYtDlp,
  resolveFfmpeg,
  getEngineStatus,
  installOrUpdateYtDlp
};
