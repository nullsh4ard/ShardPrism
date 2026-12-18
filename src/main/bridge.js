const http = require('http');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const store = require('./store');
const downloader = require('./downloader');

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 47821;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

let server = null;
let bridgeRunning = false;
let lastSyncAt = null;
let callbacks = {
  onJobEvent: null,
  onCookiesSynced: null,
  onError: null
};

function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser local callers still must supply X-ShardPrism-Ext: 1
  return /^(chrome-extension|moz-extension|safari-web-extension):\/\//i.test(origin);
}

function sendJson(res, statusCode, payload, origin = '') {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-ShardPrism-Ext';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        return reject(new Error('Požiadavka je príliš veľká.'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Neplatný JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeCookieField(value) {
  return String(value == null ? '' : value).replace(/[\t\r\n]/g, '');
}

function writeNetscapeCookies(cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    return { ok: false, count: 0 };
  }

  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated automatically by ShardPrism Browser Extension',
    ''
  ];

  let count = 0;
  let youtubeCount = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  for (const c of cookies) {
    if (!c || !c.domain || !c.name) continue;
    const domain = sanitizeCookieField(c.domain);
    const includeSub = domain.startsWith('.') || !c.hostOnly ? 'TRUE' : 'FALSE';
    const cookiePath = sanitizeCookieField(c.path || '/');
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiry = c.expirationDate ? Math.max(0, Math.floor(Number(c.expirationDate))) : nowSec + 86400 * 30;
    const name = sanitizeCookieField(c.name);
    const value = sanitizeCookieField(c.value || '');
    const prefix = c.httpOnly ? '#HttpOnly_' : '';
    lines.push(`${prefix}${domain}\t${includeSub}\t${cookiePath}\t${secure}\t${expiry}\t${name}\t${value}`);
    count += 1;
    if (/(youtube\.com|youtu\.be|google\.com)/i.test(domain)) {
      youtubeCount += 1;
    }
  }

  if (count === 0) return { ok: false, count: 0 };

  const targetPath = downloader.getExtensionCookiesPath();
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);

  lastSyncAt = new Date().toISOString();
  store.saveSettings({
    cookiesBrowser: 'extension',
    extensionCookiesCount: count
  });

  const info = { ok: true, count, youtubeCount, syncedAt: lastSyncAt };
  if (callbacks.onCookiesSynced) callbacks.onCookiesSynced(info);
  return info;
}

function buildQualityConfig(format, base) {
  if (format === 'mp3') {
    return {
      ...base,
      mode: 'audio',
      audioFormat: 'mp3',
      audioBitrate: '320K',
      embedMetadata: true
    };
  }
  return {
    ...base,
    mode: 'video',
    height: 'best',
    container: 'mp4-compat',
    audioTrack: 'best'
  };
}

function deriveThumbnail(rawUrl, provided) {
  if (provided && /^https?:\/\//i.test(String(provided))) return String(provided);
  try {
    const u = new URL(rawUrl);
    const v = u.searchParams.get('v') || (u.hostname.includes('youtu.be') ? u.pathname.replace(/^\//, '').split('/')[0] : '');
    if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) {
      return `https://i.ytimg.com/vi/${encodeURIComponent(v)}/hqdefault.jpg`;
    }
  } catch {}
  return '';
}

function isPurePlaylistUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const listId = u.searchParams.get('list');
    if (!listId || listId.startsWith('RD')) return false;
    return !u.searchParams.get('v');
  } catch {
    return false;
  }
}

async function handleEnqueueInBackground(payload) {
  const url = String(payload.url || '').trim();
  const format = payload.format === 'mp3' ? 'mp3' : 'mp4';
  const title = String(payload.title || 'Načítavam z prehliadača…');
  const thumbnail = deriveThumbnail(url, payload.thumbnail);
  const settings = store.getSettings();
  const outputDir = settings.downloadDir;
  const wantPlaylist = Boolean(payload.isPlaylist) || isPurePlaylistUrl(url);

  try {
    if (wantPlaylist) {
      const pl = await downloader.fetchPlaylistInfo(url);
      if (!pl.entries || pl.entries.length === 0) {
        throw new Error('Playlist neobsahuje žiadne dostupné položky.');
      }
      const configs = pl.entries.map((entry) =>
        buildQualityConfig(format, {
          url: entry.url,
          title: entry.title,
          uploader: entry.uploader,
          thumbnail: entry.thumbnail,
          outputDir
        })
      );
      downloader.queueBatch(configs, callbacks.onJobEvent);
      return;
    }

    downloader.startDownload(
      buildQualityConfig(format, { url, title, uploader: '', thumbnail, outputDir }),
      callbacks.onJobEvent
    );
  } catch (err) {
    const msg = downloader.formatYtDlpError(err.message || 'Sťahovanie z prehliadača zlyhalo.');
    if (callbacks.onError) {
      callbacks.onError('ShardPrism · Chyba sťahovania', msg);
    }
  }
}

function startBridge(opts = {}) {
  callbacks = { ...callbacks, ...opts };
  if (server) return getBridgeStatus();

  server = http.createServer(async (req, res) => {
    const origin = String(req.headers.origin || '');
    const method = (req.method || 'GET').toUpperCase();
    const pathname = (req.url || '/').split('?')[0];

    if (!isAllowedOrigin(origin)) {
      return sendJson(res, 403, { ok: false, error: 'Zakázaný pôvod požiadavky.' });
    }

    if (method === 'OPTIONS') {
      return sendJson(res, 204, {}, origin);
    }

    // Security gate: only requests carrying the extension header are accepted
    if (req.headers['x-shardprism-ext'] !== '1') {
      return sendJson(res, 403, { ok: false, error: 'Chýba hlavička X-ShardPrism-Ext.' }, origin);
    }

    if (method === 'GET' && pathname === '/api/ping') {
      const jobs = downloader.getAllJobs();
      const activeJobs = jobs.filter(
        (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'processing'
      ).length;
      const settings = store.getSettings();
      return sendJson(res, 200, {
        ok: true,
        app: 'ShardPrism',
        version: app.getVersion(),
        activeJobs,
        cookiesReady: fs.existsSync(downloader.getExtensionCookiesPath()) || settings.cookiesBrowser === 'file',
        cookiesCount: settings.extensionCookiesCount || 0
      }, origin);
    }

    if (method === 'POST' && pathname === '/api/cookies') {
      try {
        const body = await readJsonBody(req);
        const result = writeNetscapeCookies(body.cookies);
        if (!result.ok) {
          return sendJson(res, 400, { ok: false, error: 'Žiadne platné cookies na uloženie.' }, origin);
        }
        return sendJson(res, 200, result, origin);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message }, origin);
      }
    }

    if (method === 'POST' && pathname === '/api/enqueue') {
      try {
        const body = await readJsonBody(req);
        const url = String(body.url || '').trim();
        if (!/^https?:\/\/.+/i.test(url)) {
          return sendJson(res, 400, { ok: false, error: 'Neplatná URL adresa.' }, origin);
        }
        if (Array.isArray(body.cookies) && body.cookies.length > 0) {
          writeNetscapeCookies(body.cookies);
        }
        const format = body.format === 'mp3' ? 'mp3' : 'mp4';
        // Respond immediately so the browser never blocks; download silently in background!
        sendJson(res, 200, { ok: true, queued: true, format }, origin);
        handleEnqueueInBackground({ ...body, url, format });
        return;
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message }, origin);
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Endpoint nenájdený.' }, origin);
  });

  server.on('error', (err) => {
    bridgeRunning = false;
    if (err.code !== 'EADDRINUSE' && callbacks.onError) {
      callbacks.onError('ShardPrism · Bridge chyba', err.message);
    }
  });

  server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
    bridgeRunning = true;
  });

  return getBridgeStatus();
}

function stopBridge() {
  if (server) {
    try { server.close(); } catch {}
    server = null;
    bridgeRunning = false;
  }
}

function getBridgeStatus() {
  const settings = store.getSettings();
  return {
    running: bridgeRunning,
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    cookiesReady: fs.existsSync(downloader.getExtensionCookiesPath()),
    cookiesCount: settings.extensionCookiesCount || 0,
    lastSyncAt
  };
}

module.exports = {
  BRIDGE_PORT,
  startBridge,
  stopBridge,
  getBridgeStatus,
  writeNetscapeCookies
};
