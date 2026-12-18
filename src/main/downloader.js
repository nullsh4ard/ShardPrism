const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { app } = require('electron');
const { resolveYtDlp, resolveFfmpeg, resolveJsRuntime, ensureEngineReady, isInstalling } = require('./engine');
const { addHistoryItem, getSettings } = require('./store');

const jobsMap = new Map();       // id -> job object
const runningProcs = new Map();  // id -> ChildProcess
const jobConfigs = new Map();    // id -> original config (for retry)
const jobListeners = new Map();  // id -> onEvent callback
const pendingQueue = [];         // array of job ids

const LANG_LABELS = {
  sk: 'Slovenčina',
  cs: 'Čeština',
  en: 'Angličtina',
  de: 'Nemčina',
  pl: 'Poľština',
  hu: 'Maďarčina',
  fr: 'Francúzština',
  es: 'Španielčina',
  it: 'Taliančina',
  pt: 'Portugalčina',
  uk: 'Ukrajinčina',
  ru: 'Ruština',
  ja: 'Japončina',
  ko: 'Kórejčina',
  zh: 'Čínština'
};
const PRIORITY_LANGS = ['sk', 'cs', 'en', 'de', 'pl', 'es', 'fr'];

function isValidUrl(url) {
  return typeof url === 'string' && /^https?:\/\/.+/i.test(url.trim());
}

function parseUrlInfo(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    const listId = u.searchParams.get('list');
    const videoId = u.searchParams.get('v');
    const isPurePlaylist = Boolean(listId && !videoId && /playlist/i.test(u.pathname));
    const playlistUrl = listId ? `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}` : '';
    return { isPurePlaylist, listId, videoId, playlistUrl };
  } catch {
    return { isPurePlaylist: false, listId: null, videoId: null, playlistUrl: '' };
  }
}

function normalizeCodec(codec) {
  if (!codec || codec === 'none') return null;
  const c = codec.toLowerCase();
  if (c.startsWith('avc1') || c.includes('h264')) return 'H.264';
  if (c.startsWith('av01') || c.includes('av1')) return 'AV1';
  if (c.startsWith('vp9') || c.startsWith('vp09')) return 'VP9';
  if (c.startsWith('vp8')) return 'VP8';
  if (c.startsWith('hev1') || c.startsWith('hvc1') || c.includes('hevc')) return 'HEVC';
  if (c.startsWith('mp4a')) return 'AAC';
  if (c.includes('opus')) return 'Opus';
  if (c.includes('vorbis')) return 'Vorbis';
  if (c.includes('flac')) return 'FLAC';
  return codec.split('.')[0].toUpperCase();
}

function estimateSize(fmt, duration) {
  if (fmt.filesize && fmt.filesize > 0) return fmt.filesize;
  if (fmt.filesize_approx && fmt.filesize_approx > 0) return fmt.filesize_approx;
  if (fmt.tbr && duration > 0) return Math.round(((fmt.tbr * 1000) / 8) * duration);
  return 0;
}

function buildQualityLabel(height) {
  if (height >= 4320) return `${height}p 8K`;
  if (height >= 2160) return `${height}p 4K`;
  if (height >= 1440) return `${height}p QHD`;
  if (height >= 1080) return `${height}p Full HD`;
  if (height >= 720) return `${height}p HD`;
  return `${height}p`;
}

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
    : `${m}:${String(rem).padStart(2, '0')}`;
}

function formatYtDlpError(rawLine) {
  const s = String(rawLine || '').trim();
  if (!s) return 'Neznáma chyba pri spracovaní videa.';
  if (/Could not copy .* cookie database/i.test(s)) {
    return 'Prehliadač má zamknutú databázu cookies (je otvorený). Na Windowse prepni v Nastaveniach → Prístup a účet na „Súbor cookies.txt“ alebo „Firefox“.';
  }
  if (/Failed to decrypt with DPAPI/i.test(s) || /DPAPI/i.test(s)) {
    return 'Chrome/Edge/Brave na Windowse šifrujú cookies (DPAPI) a yt-dlp ich nevie priamo prečítať. V Nastaveniach → Prístup a účet prepni na „Súbor cookies.txt“ alebo „Firefox“.';
  }
  if (/could not find .* cookies database/i.test(s)) {
    return 'Databáza cookies pre vybraný prehliadač nebola nájdená. Skontroluj Nastavenia → Prístup a účet.';
  }
  if (/Sign in to confirm you'?re not a bot/i.test(s)) {
    return 'YouTube vyžaduje prihlásenie (ochrana proti botom). V Nastaveniach → Prístup a účet vyber „Rozšírenie (automatické)“, „Súbor cookies.txt“ alebo „Firefox“.';
  }
  if (/Requested format is not available/i.test(s)) {
    return 'YouTube pre toto video nevrátil dostupný formát (často spôsobené zastaraným yt-dlp alebo expirovanými cookies). Aktualizuj yt-dlp v Nastaveniach → Jadro a zosynchronizuj cookies.';
  }
  return s.replace(/^ERROR:\s*/i, '');
}

async function applyYtRuntimeArgs(args, settings) {
  const jsRuntime = await resolveJsRuntime();
  if (jsRuntime) {
    args.push('--js-runtimes', jsRuntime, '--remote-components', 'ejs:github');
  }
  if (settings && settings.cookiesBrowser && settings.cookiesBrowser !== 'none') {
    args.push('--extractor-args', 'youtube:player_client=web_safari,mweb,web');
  }
  return args;
}

function getExtensionCookiesPath() {
  return path.join(app.getPath('userData'), 'extension-cookies.txt');
}

function applyCookieArgs(args, settings) {
  const b = settings && settings.cookiesBrowser;
  if (!b || b === 'none') return args;
  if (b === 'extension') {
    const extPath = getExtensionCookiesPath();
    if (fs.existsSync(extPath)) {
      args.push('--cookies', extPath);
    }
    return args;
  }
  if (b === 'file') {
    const fp = String(settings.cookiesFilePath || '').trim();
    if (!fp || !fs.existsSync(fp)) {
      throw new Error('Vyber platný súbor cookies.txt v Nastaveniach → Prístup a účet.');
    }
    args.push('--cookies', fp);
    return args;
  }
  if (['chrome', 'edge', 'firefox', 'brave'].includes(b)) {
    args.push('--cookies-from-browser', b);
  }
  return args;
}

function validateCookiesFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'Vybraný súbor neexistuje.' };
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    let totalCookies = 0;
    let youtubeCookies = 0;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
      const normalized = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
      const parts = normalized.split('\t');
      if (parts.length >= 7) {
        totalCookies += 1;
        if (/(youtube\.com|youtu\.be|google\.com)/i.test(parts[0])) {
          youtubeCookies += 1;
        }
      }
    }
    if (totalCookies === 0) {
      return { ok: false, error: 'Súbor nevyzerá ako platný Netscape cookies.txt (použi rozšírenie „Get cookies.txt LOCALLY“).' };
    }
    return { ok: true, filePath, totalCookies, youtubeCookies };
  } catch (err) {
    return { ok: false, error: `Nepodarilo sa prečítať súbor: ${err.message}` };
  }
}

function testCookies() {
  return new Promise(async (resolve) => {
    const settings = getSettings();
    if (!settings.cookiesBrowser || settings.cookiesBrowser === 'none') {
      return resolve({ ok: true, message: 'Cookies sú vypnuté.' });
    }
    let cookieArgs = [];
    try {
      applyCookieArgs(cookieArgs, settings);
      await applyYtRuntimeArgs(cookieArgs, settings);
    } catch (err) {
      return resolve({ ok: false, message: err.message });
    }

    const yt = resolveYtDlp();
    const args = [...cookieArgs, '--simulate', '--no-warnings', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'];
    let stderr = '';
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };

    const proc = spawn(yt.path, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ ok: false, message: 'Test cookies vypršal.' });
    }, 20000);

    proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, message: err.code === 'ENOENT' ? 'yt-dlp nie je nainštalované.' : err.message });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        return finish({
          ok: true,
          message: settings.cookiesBrowser === 'file'
            ? 'Súbor cookies.txt funguje správne.'
            : settings.cookiesBrowser === 'extension'
              ? 'Cookies z rozšírenia ShardPrism fungujú správne.'
              : `Cookies z prehliadača (${settings.cookiesBrowser}) fungujú správne.`
        });
      }
      const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
      const errLine = [...lines].reverse().find((l) => /ERROR:/i.test(l)) || lines[lines.length - 1] || 'Test cookies zlyhal.';
      finish({ ok: false, message: formatYtDlpError(errLine) });
    });
  });
}

function resolveOutputTemplate(outputDir, templateKey) {
  if (templateKey === 'uploader-title') {
    return path.join(outputDir, '%(uploader).60B - %(title).120B.%(ext)s');
  }
  if (templateKey === 'title-id') {
    return path.join(outputDir, '%(title).150B [%(id)s].%(ext)s');
  }
  return path.join(outputDir, '%(title).160B.%(ext)s');
}

function extractSubtitles(data) {
  const seen = new Map();
  const addLang = (code, isAuto) => {
    const clean = String(code || '').trim();
    if (!clean || clean === 'live_chat') return;
    const base = clean.split('-')[0].toLowerCase();
    // Skip obscure variants when base language already recorded
    if (seen.has(base) && clean.includes('-')) return;
    if (seen.has(clean)) return;
    const label = LANG_LABELS[base] || (clean.length <= 5 ? clean.toUpperCase() : clean);
    const key = PRIORITY_LANGS.includes(base) ? base : clean;
    if (seen.has(key) && seen.get(key).auto === false) return;
    seen.set(key, {
      code: key,
      label: isAuto ? `${label} (auto)` : label,
      auto: isAuto
    });
  };

  if (data.subtitles && typeof data.subtitles === 'object') {
    for (const k of Object.keys(data.subtitles)) addLang(k, false);
  }
  if (data.automatic_captions && typeof data.automatic_captions === 'object') {
    for (const k of PRIORITY_LANGS) {
      if (data.automatic_captions[k]) addLang(k, true);
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => {
      const ia = PRIORITY_LANGS.indexOf(a.code.split('-')[0].toLowerCase());
      const ib = PRIORITY_LANGS.indexOf(b.code.split('-')[0].toLowerCase());
      const ra = ia === -1 ? 99 : ia;
      const rb = ib === -1 ? 99 : ib;
      if (ra !== rb) return ra - rb;
      if (a.auto !== b.auto) return a.auto ? 1 : -1;
      return a.label.localeCompare(b.label);
    })
    .slice(0, 14);
}

function parseMediaMetadata(data, originalUrl = '') {
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const duration = Number(data.duration) || 0;

  let bestAudio = null;
  for (const f of formats) {
    if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
      const score = Number(f.abr) || Number(f.tbr) || 0;
      if (!bestAudio || score > bestAudio.score) {
        bestAudio = {
          score,
          codec: normalizeCodec(f.acodec) || 'Audio',
          abr: Math.round(Number(f.abr) || Number(f.tbr) || 0),
          ext: f.ext || 'm4a',
          size: estimateSize(f, duration)
        };
      }
    }
  }

  const byHeight = new Map();
  for (const f of formats) {
    if (!f.height || f.vcodec === 'none' || !f.vcodec) continue;
    const h = Number(f.height);
    if (!Number.isFinite(h) || h < 144) continue;

    const fps = Math.round(Number(f.fps) || 0);
    const codec = normalizeCodec(f.vcodec);
    const dr = String(f.dynamic_range || '').toUpperCase();
    const isHdr = dr.includes('HDR') || dr.includes('DV') || dr.includes('PQ') || dr.includes('HLG');
    const size = estimateSize(f, duration);
    const hasAudio = f.acodec && f.acodec !== 'none';
    const totalEstimate = hasAudio ? size : size + (bestAudio ? bestAudio.size : 0);

    if (!byHeight.has(h)) {
      byHeight.set(h, {
        height: h,
        label: buildQualityLabel(h),
        fps: fps || 30,
        isHdr,
        codecs: new Set(),
        estimatedSize: totalEstimate,
        bestScore: (fps || 30) * 1000 + (Number(f.vbr) || Number(f.tbr) || 0)
      });
    }

    const entry = byHeight.get(h);
    if (fps > entry.fps) entry.fps = fps;
    if (isHdr) entry.isHdr = true;
    if (codec) entry.codecs.add(codec);
    const score = (fps || 30) * 1000 + (Number(f.vbr) || Number(f.tbr) || 0);
    if (score >= entry.bestScore && totalEstimate > 0) {
      entry.bestScore = score;
      entry.estimatedSize = totalEstimate;
    } else if (entry.estimatedSize === 0 && totalEstimate > 0) {
      entry.estimatedSize = totalEstimate;
    }
  }

  const qualities = Array.from(byHeight.values())
    .sort((a, b) => b.height - a.height)
    .map((q) => ({
      height: q.height,
      label: q.label,
      fps: q.fps,
      isHdr: q.isHdr,
      codecs: Array.from(q.codecs),
      estimatedSize: q.estimatedSize || 0
    }));

  let thumbnail = data.thumbnail || '';
  if (Array.isArray(data.thumbnails) && data.thumbnails.length > 0) {
    const sorted = [...data.thumbnails]
      .filter((t) => t && t.url && t.width)
      .sort((a, b) => (b.width || 0) - (a.width || 0));
    if (sorted[0] && sorted[0].url) thumbnail = sorted[0].url;
  }

  const chapters = Array.isArray(data.chapters)
    ? data.chapters.slice(0, 60).map((c) => ({
        title: String(c.title || 'Kapitola'),
        start: Number(c.start_time) || 0,
        end: Number(c.end_time) || 0
      }))
    : [];

  const parsedUrl = parseUrlInfo(originalUrl || data.webpage_url || '');

  return {
    kind: 'video',
    id: data.id || '',
    url: data.webpage_url || data.original_url || originalUrl,
    playlistUrl: parsedUrl.playlistUrl || '',
    title: data.title || 'Bez názvu',
    uploader: data.uploader || data.channel || 'Neznámy autor',
    channel: data.channel || data.uploader || '',
    duration,
    thumbnail,
    viewCount: Number(data.view_count) || 0,
    uploadDate: data.upload_date || '',
    extractor: data.extractor_key || data.extractor || 'YouTube',
    qualities,
    subtitles: extractSubtitles(data),
    chapters,
    audioInfo: bestAudio
      ? {
          codec: bestAudio.codec,
          abr: bestAudio.abr,
          ext: bestAudio.ext,
          estimatedSize: bestAudio.size || 0
        }
      : { codec: 'AAC', abr: 128, ext: 'm4a', estimatedSize: 0 }
  };
}

function runYtDlpJson(args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const yt = resolveYtDlp();
    let stdout = '';
    let stderr = '';

    const proc = spawn(yt.path, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      reject(new Error('Načítavanie trvalo príliš dlho.'));
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        return reject(new Error('yt-dlp nebolo nájdené. Prejdi do Nastavení a klikni na „Aktualizovať z GitHubu“.'));
      }
      reject(new Error(`Nepodarilo sa spustiť yt-dlp: ${err.message}`));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
        const rawErr = [...lines].reverse().find((l) => /ERROR:/i.test(l)) || lines[lines.length - 1] || 'Nepodarilo sa načítať obsah.';
        return reject(new Error(formatYtDlpError(rawErr)));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('Nepodarilo sa spracovať údaje z yt-dlp.'));
      }
    });
  });
}

async function fetchPlaylistInfo(url) {
  if (!isValidUrl(url)) throw new Error('Zadaj platný HTTP/HTTPS odkaz na playlist.');
  if (isInstalling()) await ensureEngineReady();
  const settings = getSettings();
  const args = applyCookieArgs(['--flat-playlist', '-J', '--no-warnings', '--playlist-end', '100'], settings);
  await applyYtRuntimeArgs(args, settings);
  args.push(url.trim());
  const data = await runYtDlpJson(args, 60000);

  const rawEntries = Array.isArray(data.entries) ? data.entries : [];
  const entries = rawEntries
    .filter((e) => e && (e.id || e.url))
    .map((e) => {
      const id = e.id || '';
      const entryUrl = e.url && /^https?:\/\//i.test(e.url)
        ? e.url
        : `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
      const thumb = (Array.isArray(e.thumbnails) && e.thumbnails[0] && e.thumbnails[0].url)
        || (id ? `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg` : '');
      return {
        id,
        url: entryUrl,
        title: e.title || 'Bez názvu',
        uploader: e.uploader || e.channel || data.uploader || '',
        duration: Number(e.duration) || 0,
        thumbnail: thumb
      };
    });

  return {
    kind: 'playlist',
    id: data.id || '',
    url: data.webpage_url || url.trim(),
    title: data.title || 'Playlist',
    uploader: data.uploader || data.channel || 'YouTube',
    entries
  };
}

async function fetchMediaInfo(url) {
  if (!isValidUrl(url)) throw new Error('Zadaj platný HTTP/HTTPS odkaz na video alebo playlist.');
  if (isInstalling()) await ensureEngineReady();
  const info = parseUrlInfo(url);
  if (info.isPurePlaylist) {
    return fetchPlaylistInfo(url);
  }
  const settings = getSettings();
  const args = applyCookieArgs(['-J', '--no-playlist', '--no-warnings'], settings);
  await applyYtRuntimeArgs(args, settings);
  args.push(url.trim());
  const data = await runYtDlpJson(args, 45000);
  if (data && data._type === 'playlist' && Array.isArray(data.entries)) {
    return fetchPlaylistInfo(url);
  }
  return parseMediaMetadata(data, url.trim());
}

function buildVideoArgs(config) {
  const height = config.height && config.height !== 'best' ? parseInt(config.height, 10) : null;
  const container = config.container || 'mp4-compat';
  const audioTrack = config.audioTrack || 'best';

  const hFilter = Number.isFinite(height) && height > 0 ? `[height<=${height}]` : '';
  let formatSelector = '';
  let mergeFormat = 'mp4';
  const extra = [];

  if (audioTrack === 'none') {
    if (container === 'mp4-compat') {
      formatSelector = `bv*${hFilter}[vcodec^=avc1]/bv*${hFilter}[ext=mp4]/bv*${hFilter}`;
      mergeFormat = 'mp4';
    } else if (container === 'webm') {
      formatSelector = `bv*${hFilter}[ext=webm]/bv*${hFilter}`;
      mergeFormat = 'webm';
    } else if (container === 'mkv') {
      formatSelector = `bv*${hFilter}`;
      mergeFormat = 'mkv';
    } else {
      formatSelector = `bv*${hFilter}`;
      mergeFormat = 'mp4';
    }
  } else {
    let audioSel = 'ba';
    if (audioTrack === 'aac256') audioSel = 'ba[acodec^=mp4a]/ba';
    else if (audioTrack === 'opus') audioSel = 'ba[acodec*=opus]/ba';

    if (container === 'mp4-compat') {
      const aCompat = audioTrack === 'opus' ? 'ba[acodec*=opus]/ba' : 'ba[ext=m4a]/ba';
      formatSelector = `bv*${hFilter}[vcodec^=avc1]+${aCompat}/bv*${hFilter}[ext=mp4]+ba[ext=m4a]/bv*${hFilter}+ba/b${hFilter}`;
      mergeFormat = 'mp4';
    } else if (container === 'mp4-best') {
      formatSelector = `bv*${hFilter}+${audioSel}/b${hFilter}`;
      mergeFormat = 'mp4';
    } else if (container === 'webm') {
      formatSelector = `bv*${hFilter}[ext=webm]+ba[ext=webm]/bv*${hFilter}+${audioSel}/b${hFilter}`;
      mergeFormat = 'webm';
    } else {
      formatSelector = `bv*${hFilter}+${audioSel}/b${hFilter}`;
      mergeFormat = 'mkv';
    }

    if (audioTrack === 'aac256') {
      extra.push('--postprocessor-args', 'Merger:-c:a aac -b:a 256k');
    }
  }

  return ['-f', formatSelector, '--merge-output-format', mergeFormat, ...extra];
}

function buildAudioArgs(config) {
  const fmt = ['mp3', 'm4a', 'flac', 'wav', 'opus'].includes(config.audioFormat)
    ? config.audioFormat
    : 'mp3';
  const bitrate = config.audioBitrate || '320K';
  const embedMetadata = Boolean(config.embedMetadata);

  const args = ['-f', 'bestaudio/best', '-x', '--audio-format', fmt];
  if (fmt === 'flac' || fmt === 'wav') args.push('--audio-quality', '0');
  else args.push('--audio-quality', bitrate);

  if (embedMetadata) {
    args.push('--add-metadata');
    if (fmt !== 'wav') args.push('--embed-thumbnail');
  }
  return args;
}

/**
 * Extensible post-processing pipeline hook for ShardPrism Studio.
 * Future local AI Video Upscaling & Audio Enhancement attach here.
 */
async function runPostProcessPipeline(filePath, options = {}) {
  void options;
  return filePath;
}

function parsePercent(str) {
  if (!str) return null;
  const m = String(str).match(/([\d.]+)/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null;
}

function cleanMetric(str) {
  if (!str) return '';
  const t = String(str).trim();
  if (!t || t === 'NA' || t === 'Unknown' || t.toLowerCase() === 'none') return '';
  return t;
}

function buildQualitySummary(config, mode) {
  let label = '';
  if (mode === 'audio') {
    const fmtLabel = String(config.audioFormat || 'mp3').toUpperCase();
    if (fmtLabel === 'FLAC' || fmtLabel === 'WAV') label = `${fmtLabel} · Bezstratové`;
    else if (config.audioBitrate === '0') label = `${fmtLabel} · VBR`;
    else label = `${fmtLabel} · ${String(config.audioBitrate || '320K').replace('K', ' kbps')}`;
  } else {
    const res = config.height && config.height !== 'best' ? `${config.height}p` : 'Najlepšia';
    const contMap = { 'mp4-compat': 'MP4', 'mp4-best': 'MP4', mkv: 'MKV', webm: 'WebM' };
    const cont = contMap[config.container] || 'MP4';
    label = `${res} · ${cont}${config.audioTrack === 'none' ? ' (bez zvuku)' : ''}`;
  }
  if (config.trimEnabled && Number.isFinite(Number(config.trimStart)) && Number.isFinite(Number(config.trimEnd))) {
    label += ` · ${formatSec(config.trimStart)}–${formatSec(config.trimEnd)}`;
  }
  return label;
}

function emitJob(id) {
  const job = jobsMap.get(id);
  const cb = jobListeners.get(id);
  if (job && cb) cb({ ...job });
}

async function launchJob(id, useFallbackClient = false) {
  const job = jobsMap.get(id);
  const config = jobConfigs.get(id);
  if (!job || !config || job.status !== 'queued') return;

  if (isInstalling()) {
    try { await ensureEngineReady(); } catch {}
  }

  const settings = getSettings();
  const mode = config.mode === 'audio' ? 'audio' : 'video';
  const yt = resolveYtDlp();
  const ff = resolveFfmpeg();
  const formatArgs = mode === 'audio' ? buildAudioArgs(config) : buildVideoArgs(config);

  const outputTemplate = resolveOutputTemplate(config.outputDir, settings.filenameTemplate);
  const args = [
    ...formatArgs,
    '--no-playlist',
    '--newline',
    '--no-warnings',
    '--progress-template',
    'download:PRISM|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.ext)s',
    '--print',
    'after_move:PRISM_FILE:%(filepath)s',
    '-o',
    outputTemplate
  ];

  // Subtitles (video mode only)
  if (mode === 'video' && config.subLang && config.subLang !== 'none') {
    args.push('--write-subs', '--write-auto-subs', '--sub-langs', String(config.subLang));
    if (config.subMode === 'srt') {
      args.push('--convert-subs', 'srt');
    } else if (config.container !== 'webm') {
      args.push('--embed-subs');
    }
  }

  // Chapters & SponsorBlock
  if (settings.embedChapters && mode === 'video' && config.container !== 'webm') {
    args.push('--embed-chapters');
  }
  if (settings.sponsorBlock) {
    args.push('--sponsorblock-remove', 'sponsor');
  }

  // Clip Trimming
  if (config.trimEnabled) {
    const start = Math.max(0, Math.floor(Number(config.trimStart) || 0));
    const end = Math.max(start + 1, Math.floor(Number(config.trimEnd) || 0));
    args.push('--download-sections', `*${formatSec(start)}-${formatSec(end)}`, '--force-keyframes-at-cuts');
  }

  // Browser Cookies + JS runtime / YouTube client compatibility
  if (useFallbackClient) {
    const jsRuntime = await resolveJsRuntime();
    if (jsRuntime) args.push('--js-runtimes', jsRuntime, '--remote-components', 'ejs:github');
    args.push('--extractor-args', 'youtube:player_client=android,ios,mweb');
  } else {
    try {
      applyCookieArgs(args, settings);
    } catch (err) {
      job.status = 'error';
      job.stage = 'Chyba cookies';
      job.error = err.message;
      emitJob(id);
      return pumpQueue();
    }
    await applyYtRuntimeArgs(args, settings);
  }

  if (ff.source === 'managed' && fs.existsSync(ff.path)) {
    args.push('--ffmpeg-location', ff.path);
  }

  args.push(job.url);

  job.status = 'downloading';
  job.stage = 'Spúšťam sťahovanie…';
  job.percent = 0;
  job.error = '';
  emitJob(id);

  const proc = spawn(yt.path, args, {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });

  runningProcs.set(id, proc);

  let stdoutBuf = '';
  let stderrBuf = '';
  let lastErrorLine = '';
  let finalFilePath = '';
  let streamPhase = 0;

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    if (line.startsWith('PRISM_FILE:')) {
      finalFilePath = line.slice('PRISM_FILE:'.length).trim();
      return;
    }

    if (line.startsWith('PRISM|')) {
      const parts = line.split('|');
      const pct = parsePercent(parts[1]);
      const speed = cleanMetric(parts[2]);
      const eta = cleanMetric(parts[3]);
      if (pct !== null) {
        if (pct < job.percent - 15) streamPhase += 1;
        job.percent = pct;
      }
      job.speed = speed;
      job.eta = eta;
      job.status = 'downloading';
      job.stage = mode === 'audio'
        ? 'Sťahujem zvuk…'
        : (streamPhase > 0 ? 'Sťahujem zvukovú stopu…' : 'Sťahujem video…');
      emitJob(id);
      return;
    }

    if (line.startsWith('[Merger]')) {
      job.status = 'processing';
      job.stage = 'Spájam cez FFmpeg…';
      job.speed = '';
      job.eta = '';
      job.percent = Math.max(job.percent, 96);
      emitJob(id);
    } else if (line.startsWith('[ExtractAudio]')) {
      job.status = 'processing';
      job.stage = 'Konvertujem zvuk…';
      job.speed = '';
      job.eta = '';
      job.percent = Math.max(job.percent, 94);
      emitJob(id);
    } else if (line.startsWith('[EmbedSubtitle]')) {
      job.status = 'processing';
      job.stage = 'Vkladám titulky…';
      job.percent = Math.max(job.percent, 97);
      emitJob(id);
    } else if (line.startsWith('[EmbedThumbnail]') || line.startsWith('[Metadata]')) {
      job.status = 'processing';
      job.stage = 'Vkladám metadáta…';
      job.percent = Math.max(job.percent, 98);
      emitJob(id);
    } else if (line.startsWith('[ModifyChapters]') || line.startsWith('[SponsorBlock]')) {
      job.status = 'processing';
      job.stage = 'Spracovávam kapitoly…';
      job.percent = Math.max(job.percent, 95);
      emitJob(id);
    } else if (line.startsWith('ERROR:')) {
      lastErrorLine = line.replace(/^ERROR:\s*/, '');
    }
  };

  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const l of lines) handleLine(l);
  });

  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() || '';
    for (const l of lines) {
      const t = l.trim();
      if (t) {
        if (t.startsWith('ERROR:') || !lastErrorLine) {
          lastErrorLine = t.replace(/^ERROR:\s*/, '');
        }
        handleLine(t);
      }
    }
  });

  proc.on('error', (err) => {
    runningProcs.delete(id);
    if (job.status === 'cancelled') return pumpQueue();
    job.status = 'error';
    job.stage = 'Chyba pri sťahovaní';
    job.error = err.code === 'ENOENT' ? 'yt-dlp nebolo nájdené. Stiahni ho v Nastaveniach.' : err.message;
    emitJob(id);
    pumpQueue();
  });

  proc.on('close', async (code) => {
    if (stdoutBuf.trim()) handleLine(stdoutBuf);
    if (stderrBuf.trim()) handleLine(stderrBuf);
    runningProcs.delete(id);

    if (job.status === 'cancelled') {
      emitJob(id);
      pumpQueue();
      return;
    }

    if (code === 0) {
      try {
        const processedPath = await runPostProcessPipeline(finalFilePath, config.postProcess);
        job.filePath = processedPath || finalFilePath || config.outputDir;
        if (job.filePath && fs.existsSync(job.filePath)) {
          try {
            const st = fs.statSync(job.filePath);
            if (st.isFile()) job.fileSize = st.size;
          } catch {}
        }
        job.status = 'done';
        job.stage = 'Dokončené';
        job.percent = 100;
        job.speed = '';
        job.eta = '';

        addHistoryItem({
          id: job.id,
          url: job.url,
          title: job.title,
          uploader: job.uploader,
          thumbnail: job.thumbnail,
          mode: job.mode,
          qualityLabel: job.qualityLabel,
          filePath: job.filePath,
          fileSize: job.fileSize,
          createdAt: job.createdAt
        });
      } catch (err) {
        job.status = 'error';
        job.stage = 'Chyba spracovania';
        job.error = err.message;
      }
    } else {
      // Auto-retry once with fallback mobile client when YouTube returns 429 / missing player URL / unavailable format
      if (!useFallbackClient && /(No player URL available|Requested format is not available|The page needs to be reloaded|HTTP Error 429)/i.test(lastErrorLine)) {
        job.status = 'queued';
        job.stage = 'Skúšam záložný YouTube klient…';
        job.speed = '';
        job.eta = '';
        emitJob(id);
        return launchJob(id, true);
      }
      job.status = 'error';
      job.stage = 'Sťahovanie zlyhalo';
      job.error = formatYtDlpError(lastErrorLine || 'Neznáma chyba počas sťahovania.');
    }

    emitJob(id);
    pumpQueue();
  });
}

function pumpQueue() {
  const settings = getSettings();
  const limit = Math.min(3, Math.max(1, Number(settings.maxConcurrent) || 2));
  while (runningProcs.size < limit && pendingQueue.length > 0) {
    const nextId = pendingQueue.shift();
    const job = jobsMap.get(nextId);
    if (job && job.status === 'queued') {
      launchJob(nextId);
    }
  }
}

function createJob(config, onEvent) {
  if (!config || !isValidUrl(config.url)) throw new Error('Neplatná URL adresa.');
  const outputDir = config.outputDir || getSettings().downloadDir;
  if (!outputDir || !fs.existsSync(outputDir)) throw new Error('Cieľový priečinok neexistuje.');

  const id = crypto.randomUUID ? crypto.randomUUID() : `job-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const mode = config.mode === 'audio' ? 'audio' : 'video';
  const storedConfig = { ...config, outputDir, mode };

  const job = {
    id,
    url: storedConfig.url.trim(),
    title: storedConfig.title || 'Načítavam…',
    uploader: storedConfig.uploader || '',
    thumbnail: storedConfig.thumbnail || '',
    mode,
    qualityLabel: buildQualitySummary(storedConfig, mode),
    outputDir,
    status: 'queued',
    stage: 'Čaká vo fronte…',
    percent: 0,
    speed: '',
    eta: '',
    filePath: '',
    fileSize: 0,
    error: '',
    createdAt: new Date().toISOString()
  };

  jobsMap.set(id, job);
  jobConfigs.set(id, storedConfig);
  jobListeners.set(id, onEvent);
  pendingQueue.push(id);
  emitJob(id);
  pumpQueue();
  return { ...job };
}

function startDownload(config, onEvent) {
  return createJob(config, onEvent);
}

function queueBatch(configs, onEvent) {
  if (!Array.isArray(configs) || !configs.length) return [];
  const created = [];
  for (const cfg of configs) {
    created.push(createJob(cfg, onEvent));
  }
  return created;
}

function cancelDownload(jobId) {
  const job = jobsMap.get(jobId);
  if (!job) return false;

  const qIdx = pendingQueue.indexOf(jobId);
  if (qIdx !== -1) pendingQueue.splice(qIdx, 1);

  job.status = 'cancelled';
  job.stage = 'Zrušené';
  job.speed = '';
  job.eta = '';

  const proc = runningProcs.get(jobId);
  if (proc && proc.pid) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { proc.kill('SIGTERM'); } catch {}
    }
  } else {
    emitJob(jobId);
  }
  return true;
}

function retryDownload(jobId, onEvent) {
  const job = jobsMap.get(jobId);
  const config = jobConfigs.get(jobId);
  if (!job || !config) return null;
  if (job.status === 'downloading' || job.status === 'processing' || job.status === 'queued') {
    return { ...job };
  }
  job.status = 'queued';
  job.stage = 'Čaká vo fronte…';
  job.percent = 0;
  job.speed = '';
  job.eta = '';
  job.error = '';
  if (onEvent) jobListeners.set(jobId, onEvent);
  pendingQueue.push(jobId);
  emitJob(jobId);
  pumpQueue();
  return { ...job };
}

function clearFinishedJobs() {
  for (const [id, job] of jobsMap.entries()) {
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
      jobsMap.delete(id);
      jobConfigs.delete(id);
      jobListeners.delete(id);
    }
  }
  return getAllJobs();
}

function getAllJobs() {
  return Array.from(jobsMap.values()).map((j) => ({ ...j }));
}

function getAggregateProgress() {
  let active = 0;
  let sum = 0;
  for (const job of jobsMap.values()) {
    if (job.status === 'queued' || job.status === 'downloading' || job.status === 'processing') {
      active += 1;
      sum += Number(job.percent) || 0;
    }
  }
  return active > 0 ? Math.max(0.02, Math.min(1, sum / (active * 100))) : -1;
}

module.exports = {
  fetchMediaInfo,
  fetchPlaylistInfo,
  startDownload,
  queueBatch,
  cancelDownload,
  retryDownload,
  clearFinishedJobs,
  getAllJobs,
  getAggregateProgress,
  parseMediaMetadata,
  validateCookiesFile,
  getExtensionCookiesPath,
  testCookies,
  formatYtDlpError
};
