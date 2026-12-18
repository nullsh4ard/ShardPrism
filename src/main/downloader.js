const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolveYtDlp, resolveFfmpeg } = require('./engine');
const { addHistoryItem } = require('./store');

const activeJobs = new Map(); // id -> { job, proc }

function isValidUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^https?:\/\/.+/i.test(trimmed);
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
  if (fmt.tbr && duration > 0) return Math.round((fmt.tbr * 1000 / 8) * duration);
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

function parseMediaMetadata(data) {
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const duration = Number(data.duration) || 0;

  // Find best audio-only stream for accurate total size estimate
  let bestAudio = null;
  for (const f of formats) {
    if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
      const score = (Number(f.abr) || Number(f.tbr) || 0);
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

  // Group video streams by height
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

  // Pick a crisp thumbnail
  let thumbnail = data.thumbnail || '';
  if (Array.isArray(data.thumbnails) && data.thumbnails.length > 0) {
    const sorted = [...data.thumbnails]
      .filter((t) => t && t.url && !String(t.url).endsWith('.webp') || t.width)
      .sort((a, b) => (b.width || 0) - (a.width || 0));
    if (sorted[0] && sorted[0].url) {
      thumbnail = sorted[0].url;
    }
  }

  return {
    id: data.id || '',
    url: data.webpage_url || data.original_url || '',
    title: data.title || 'Bez názvu',
    uploader: data.uploader || data.channel || 'Neznámy autor',
    channel: data.channel || data.uploader || '',
    duration,
    thumbnail,
    viewCount: Number(data.view_count) || 0,
    uploadDate: data.upload_date || '',
    extractor: data.extractor_key || data.extractor || 'YouTube',
    qualities,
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

function fetchMediaInfo(url) {
  return new Promise((resolve, reject) => {
    if (!isValidUrl(url)) {
      return reject(new Error('Zadaj platný HTTP/HTTPS odkaz na video.'));
    }

    const yt = resolveYtDlp();
    const args = ['-J', '--no-playlist', '--no-warnings', url.trim()];

    let stdout = '';
    let stderr = '';

    const proc = spawn(yt.path, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      reject(new Error('Načítavanie informácií o videu trvalo príliš dlho.'));
    }, 45000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        return reject(new Error('yt-dlp nebolo nájdené. Prejdi do Nastavení a klikni na „Stiahnuť yt-dlp z GitHubu“.'));
      }
      reject(new Error(`Nepodarilo sa spustiť yt-dlp: ${err.message}`));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
        const lastError = lines.length ? lines[lines.length - 1] : 'Nepodarilo sa načítať video.';
        return reject(new Error(lastError));
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve(parseMediaMetadata(parsed));
      } catch {
        reject(new Error('Nepodarilo sa spracovať údaje z yt-dlp.'));
      }
    });
  });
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
    if (audioTrack === 'aac256') {
      audioSel = 'ba[acodec^=mp4a]/ba';
    } else if (audioTrack === 'opus') {
      audioSel = 'ba[acodec*=opus]/ba';
    }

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

  const args = ['-x', '--audio-format', fmt];
  if (fmt === 'flac' || fmt === 'wav') {
    args.push('--audio-quality', '0');
  } else {
    args.push('--audio-quality', bitrate);
  }

  if (embedMetadata) {
    args.push('--add-metadata');
    // WAV does not reliably support embedded cover art thumbnails
    if (fmt !== 'wav') {
      args.push('--embed-thumbnail');
    }
  }

  return args;
}

/**
 * Extensible post-processing pipeline hook for Phase 2 of NullShard Prism.
 * Future modules (AI Video Upscaling 2x/4x, 60fps interpolation,
 * Audio Denoising, LUFS Loudness Normalization & Mastering) attach here
 * without modifying the core download engine.
 */
async function runPostProcessPipeline(filePath, options = {}) {
  // Currently pass-through until Studio modules are enabled.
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

function startDownload(config, onEvent) {
  if (!config || !isValidUrl(config.url)) {
    throw new Error('Neplatná URL adresa.');
  }

  const outputDir = config.outputDir;
  if (!outputDir || !fs.existsSync(outputDir)) {
    throw new Error('Cieľový priečinok neexistuje.');
  }

  const id = crypto.randomUUID ? crypto.randomUUID() : `job-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const mode = config.mode === 'audio' ? 'audio' : 'video';

  let qualityLabel = '';
  if (mode === 'audio') {
    const fmtLabel = String(config.audioFormat || 'mp3').toUpperCase();
    if (fmtLabel === 'FLAC' || fmtLabel === 'WAV') {
      qualityLabel = `${fmtLabel} • Bezstratové`;
    } else if (config.audioBitrate === '0') {
      qualityLabel = `${fmtLabel} • Najlepšia VBR`;
    } else {
      qualityLabel = `${fmtLabel} • ${String(config.audioBitrate || '320K').replace('K', ' kbps')}`;
    }
  } else {
    const res = config.height && config.height !== 'best' ? `${config.height}p` : 'Najlepšia kvalita';
    const contMap = {
      'mp4-compat': 'MP4',
      'mp4-best': 'MP4',
      mkv: 'MKV',
      webm: 'WebM'
    };
    const cont = contMap[config.container] || 'MP4';
    qualityLabel = `${res} • ${cont}${config.audioTrack === 'none' ? ' (bez zvuku)' : ''}`;
  }

  const job = {
    id,
    url: config.url.trim(),
    title: config.title || 'Načítavam…',
    uploader: config.uploader || '',
    thumbnail: config.thumbnail || '',
    mode,
    qualityLabel,
    outputDir,
    status: 'downloading', // 'downloading' | 'processing' | 'done' | 'error' | 'cancelled'
    stage: 'Pripravujem sťahovanie…',
    percent: 0,
    speed: '',
    eta: '',
    filePath: '',
    fileSize: 0,
    error: '',
    createdAt: new Date().toISOString()
  };

  const emit = () => {
    if (onEvent) onEvent({ ...job });
  };

  const yt = resolveYtDlp();
  const ff = resolveFfmpeg();
  const formatArgs = mode === 'audio' ? buildAudioArgs(config) : buildVideoArgs(config);

  const outputTemplate = path.join(outputDir, '%(title).150B [%(id)s].%(ext)s');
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

  if (ff.source === 'managed' && fs.existsSync(ff.path)) {
    args.push('--ffmpeg-location', path.dirname(ff.path));
  }

  args.push(job.url);

  const proc = spawn(yt.path, args, {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });

  activeJobs.set(id, { job, proc });
  emit();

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
        if (pct < job.percent - 15) {
          streamPhase += 1;
        }
        job.percent = pct;
      }
      job.speed = speed;
      job.eta = eta;
      job.status = 'downloading';
      if (mode === 'audio') {
        job.stage = 'Sťahujem zvukovú stopu…';
      } else {
        job.stage = streamPhase > 0 ? 'Sťahujem zvukovú stopu…' : 'Sťahujem video stopu…';
      }
      emit();
      return;
    }

    if (line.startsWith('[Merger]')) {
      job.status = 'processing';
      job.stage = 'Spájam video a zvuk cez FFmpeg…';
      job.speed = '';
      job.eta = '';
      job.percent = Math.max(job.percent, 96);
      emit();
    } else if (line.startsWith('[ExtractAudio]')) {
      job.status = 'processing';
      job.stage = 'Konvertujem zvuk cez FFmpeg…';
      job.speed = '';
      job.eta = '';
      job.percent = Math.max(job.percent, 94);
      emit();
    } else if (line.startsWith('[EmbedThumbnail]') || line.startsWith('[Metadata]')) {
      job.status = 'processing';
      job.stage = 'Vkladám obal a metadáta…';
      job.speed = '';
      job.eta = '';
      job.percent = Math.max(job.percent, 98);
      emit();
    } else if (line.startsWith('[VideoConvertor]') || line.startsWith('[VideoRemuxer]')) {
      job.status = 'processing';
      job.stage = 'Pripravujem výsledný súbor…';
      job.percent = Math.max(job.percent, 97);
      emit();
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
    if (job.status === 'cancelled') return;
    job.status = 'error';
    job.stage = 'Chyba pri sťahovaní';
    job.error = err.code === 'ENOENT'
      ? 'yt-dlp nebolo nájdené. Stiahni ho v Nastaveniach.'
      : err.message;
    activeJobs.delete(id);
    emit();
  });

  proc.on('close', async (code) => {
    if (stdoutBuf.trim()) handleLine(stdoutBuf);
    if (stderrBuf.trim()) handleLine(stderrBuf);

    if (job.status === 'cancelled') {
      activeJobs.delete(id);
      emit();
      return;
    }

    if (code === 0) {
      try {
        const processedPath = await runPostProcessPipeline(finalFilePath, config.postProcess);
        job.filePath = processedPath || finalFilePath || outputDir;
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
      job.status = 'error';
      job.stage = 'Sťahovanie zlyhalo';
      job.error = lastErrorLine || 'Neznáma chyba počas sťahovania.';
    }

    activeJobs.delete(id);
    emit();
  });

  return { ...job };
}

function cancelDownload(jobId) {
  const entry = activeJobs.get(jobId);
  if (!entry) return false;

  entry.job.status = 'cancelled';
  entry.job.stage = 'Zrušené';
  entry.job.speed = '';
  entry.job.eta = '';

  const proc = entry.proc;
  if (proc && proc.pid) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { proc.kill('SIGTERM'); } catch {}
    }
  }
  return true;
}

function getActiveJobs() {
  return Array.from(activeJobs.values()).map(({ job }) => ({ ...job }));
}

module.exports = {
  fetchMediaInfo,
  startDownload,
  cancelDownload,
  getActiveJobs,
  parseMediaMetadata
};
