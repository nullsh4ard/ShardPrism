(() => {
  'use strict';

  const prism = window.prism;
  const $ = (id) => document.getElementById(id);

  document.documentElement.classList.add(`platform-${prism.platform}`);

  const VIEW_TITLES = {
    download: 'Stiahnuť',
    queue: 'Fronta',
    history: 'História',
    studio: 'Štúdio',
    settings: 'Nastavenia'
  };
  const RING_CIRCUMFERENCE = 69.115;

  const state = {
    view: 'download',
    settings: null,
    media: null,
    playlist: null,
    mode: 'video',
    selectedHeight: 'best',
    audioFormat: 'mp3',
    trimEnabled: false,
    trimStart: 0,
    trimEnd: 0,
    dismissedClipUrl: '',
    detectedClipUrl: '',
    jobs: new Map(),
    history: [],
    historyFilter: 'all',
    historyQuery: ''
  };

  // ---- Utilities ----

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
      : `${m}:${String(rem).padStart(2, '0')}`;
  }

  function parseTimecode(str) {
    const parts = String(str || '').trim().split(':').map((n) => parseInt(n, 10));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = b;
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i += 1; }
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatViews(n) {
    const num = Number(n) || 0;
    if (num <= 0) return '';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace('.', ',')}M zhliadnutí`;
    if (num >= 1_000) return `${Math.round(num / 1_000)} tis. zhliadnutí`;
    return `${num} zhliadnutí`;
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function looksLikeMediaUrl(str) {
    const t = String(str || '').trim();
    return /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be|music\.youtube\.com|vimeo\.com|twitch\.tv|soundcloud\.com)\/.+/i.test(t);
  }

  function cleanError(err) {
    const raw = (err && err.message) ? String(err.message) : String(err || 'Neznáma chyba.');
    return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '').trim();
  }

  let toastTimer = null;
  function showToast(text, kind = 'info') {
    const el = $('toast');
    $('toast-text').textContent = text;
    el.classList.remove('is-success', 'is-error');
    if (kind === 'success') el.classList.add('is-success');
    if (kind === 'error') el.classList.add('is-error');
    el.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2800);
  }

  function refreshRefraction() {
    if (window.LiquidGlassRefraction && typeof window.LiquidGlassRefraction.refresh === 'function') {
      requestAnimationFrame(() => window.LiquidGlassRefraction.refresh());
    }
  }

  function setAtmosphere(thumbUrl) {
    const sideImg = $('sidebar-bg-img');
    const backWrap = $('canvas-backdrop');
    const backImg = $('canvas-backdrop-img');
    if (thumbUrl) {
      sideImg.src = thumbUrl;
      sideImg.classList.add('is-visible');
      backImg.src = thumbUrl;
      backWrap.classList.add('is-visible');
    } else {
      sideImg.classList.remove('is-visible');
      backWrap.classList.remove('is-visible');
    }
  }

  // ---- Theme ----

  function applyTheme(theme) {
    const root = document.documentElement;
    if (theme === 'dark') root.setAttribute('data-theme', 'dark');
    else if (theme === 'light') root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
    document.querySelectorAll('#theme-seg button').forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.themeVal === theme ? 'true' : 'false');
    });
  }

  // ---- Navigation ----

  function updateToolbarMeta() {
    const meta = $('toolbar-meta');
    if (state.view === 'queue') {
      const active = Array.from(state.jobs.values()).filter(
        (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'processing'
      ).length;
      meta.textContent = active > 0 ? `${active} aktívne` : '';
    } else if (state.view === 'history') {
      meta.textContent = state.history.length > 0 ? `${state.history.length} uložených` : '';
    } else {
      meta.textContent = '';
    }
  }

  function setView(viewName) {
    if (!VIEW_TITLES[viewName]) return;
    state.view = viewName;

    document.querySelectorAll('.side-row').forEach((btn) => {
      if (btn.dataset.view === viewName) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    document.querySelectorAll('.view').forEach((sec) => {
      sec.classList.toggle('is-active', sec.id === `view-${viewName}`);
    });

    $('toolbar-title').textContent = VIEW_TITLES[viewName];
    updateToolbarMeta();
    updateMiniQueue();
    $('main-pane').scrollTop = 0;

    if (viewName === 'history') loadHistory();
    else if (viewName === 'queue') renderQueue();
    else if (viewName === 'download' && !state.media && !state.playlist) renderWelcomeRecent();

    refreshRefraction();
  }

  // ---- Clipboard Auto-Detect ----

  async function checkClipboardHint() {
    if (state.view !== 'download') return;
    try {
      const text = (await prism.readClipboard() || '').trim();
      const current = $('url-input').value.trim();
      if (looksLikeMediaUrl(text) && text !== current && text !== state.dismissedClipUrl) {
        state.detectedClipUrl = text;
        $('clipboard-pill-url').textContent = text.replace(/^https?:\/\/(www\.)?/, '');
        $('clipboard-pill').classList.add('is-visible');
        refreshRefraction();
      } else {
        $('clipboard-pill').classList.remove('is-visible');
      }
    } catch {}
  }

  // ---- URL Bar ----

  function syncClearButton() {
    $('url-clear-btn').classList.toggle('is-visible', $('url-input').value.trim().length > 0);
  }

  function setUrlError(msg) {
    const el = $('url-error');
    el.textContent = msg || '';
    el.classList.toggle('is-visible', Boolean(msg));
  }

  function resetDownloadCanvas() {
    $('url-input').value = '';
    syncClearButton();
    setUrlError('');
    state.media = null;
    state.playlist = null;
    setTrimEnabled(false);
    $('inspector').classList.remove('is-visible');
    $('playlist-panel').classList.remove('is-visible');
    $('loading-grid').classList.remove('is-visible');
    $('welcome-stage').classList.remove('is-hidden');
    setAtmosphere('');
    renderWelcomeRecent();
    refreshRefraction();
  }

  async function pasteFromClipboard(autoFetch = false) {
    try {
      const text = (await prism.readClipboard() || '').trim();
      if (!text) return showToast('Schránka je prázdna.');
      $('url-input').value = text;
      $('clipboard-pill').classList.remove('is-visible');
      syncClearButton();
      setUrlError('');
      if (state.view !== 'download') setView('download');
      if (autoFetch && /^https?:\/\//i.test(text)) await fetchInfo();
      else $('url-input').focus();
    } catch {
      showToast('Nepodarilo sa prečítať schránku.', 'error');
    }
  }

  // ---- Quick Presets ----

  function applyPreset(key) {
    document.querySelectorAll('#preset-strip .preset-pill').forEach((p) => {
      p.classList.toggle('is-active', p.dataset.preset === key);
    });
    if (key === '4k') {
      state.mode = 'video';
      state.selectedHeight = '2160';
      $('video-container').value = 'mp4-best';
    } else if (key === '1080p') {
      state.mode = 'video';
      state.selectedHeight = '1080';
      $('video-container').value = 'mp4-compat';
    } else if (key === 'mp3') {
      state.mode = 'audio';
      state.audioFormat = 'mp3';
      $('audio-bitrate').value = '320K';
    } else if (key === 'flac') {
      state.mode = 'audio';
      state.audioFormat = 'flac';
    }
    setMode(state.mode);
    setAudioFormat(state.audioFormat);
    showToast(`Predvoľba: ${key.toUpperCase()}`, 'success');
  }

  // ---- Primary Download Button Label ----

  function updateDownloadButtonLabel() {
    const label = $('download-btn-label');
    if (!state.media) { label.textContent = 'Stiahnuť'; return; }
    let base = '';
    if (state.mode === 'audio') {
      const fmt = state.audioFormat.toUpperCase();
      if (fmt === 'FLAC' || fmt === 'WAV') base = fmt;
      else {
        const br = $('audio-bitrate').value;
        base = br === '0' ? fmt : `${fmt} ${br.replace('K', '')}`;
      }
    } else {
      const res = state.selectedHeight === 'best' ? 'Najlepšia' : `${state.selectedHeight}p`;
      const cont = { 'mp4-compat': 'MP4', 'mp4-best': 'MP4', mkv: 'MKV', webm: 'WebM' }[$('video-container').value] || 'MP4';
      base = `${res} ${cont}`;
    }
    if (state.trimEnabled && state.trimEnd > state.trimStart) {
      base += ` (${formatDuration(state.trimEnd - state.trimStart)})`;
    }
    label.textContent = `Stiahnuť · ${base}`;
  }

  // ---- Clip Trimmer ----

  function updateTrimUI() {
    const dur = Math.max(1, Math.floor((state.media && state.media.duration) || 1));
    state.trimStart = Math.max(0, Math.min(state.trimStart, dur - 1));
    state.trimEnd = Math.max(state.trimStart + 1, Math.min(state.trimEnd, dur));

    const startPct = (state.trimStart / dur) * 100;
    const endPct = (state.trimEnd / dur) * 100;
    $('trim-active-span').style.left = `${startPct}%`;
    $('trim-active-span').style.width = `${Math.max(1, endPct - startPct)}%`;

    $('trim-start-range').max = String(dur);
    $('trim-end-range').max = String(dur);
    $('trim-start-range').value = String(state.trimStart);
    $('trim-end-range').value = String(state.trimEnd);

    $('trim-start-input').value = formatDuration(state.trimStart);
    $('trim-end-input').value = formatDuration(state.trimEnd);
    $('trim-dur-label').textContent = formatDuration(state.trimEnd - state.trimStart);
    updateDownloadButtonLabel();
  }

  function setTrimEnabled(enabled) {
    state.trimEnabled = Boolean(enabled);
    $('trim-toggle-btn').setAttribute('aria-pressed', state.trimEnabled ? 'true' : 'false');
    $('trim-card').classList.toggle('is-visible', state.trimEnabled && Boolean(state.media));
    if (state.trimEnabled && state.media) {
      const dur = Math.max(1, Math.floor(state.media.duration || 1));
      if (state.trimEnd <= state.trimStart || state.trimEnd > dur) {
        state.trimStart = 0;
        state.trimEnd = dur;
      }
      updateTrimUI();
    } else {
      updateDownloadButtonLabel();
    }
  }

  // ---- Render Quality List ----

  function renderQualityList(qualities) {
    const container = $('quality-list');
    container.innerHTML = '';

    const rows = [
      {
        value: 'best',
        name: 'Najlepšia dostupná',
        spec: qualities[0]
          ? `${qualities[0].label}${qualities[0].fps > 30 ? ` · ${qualities[0].fps} fps` : ''}${qualities[0].isHdr ? ' · HDR' : ''}`
          : 'Automaticky najvyšší dostupný stream',
        size: qualities[0] && qualities[0].estimatedSize ? `≈ ${formatBytes(qualities[0].estimatedSize)}` : ''
      },
      ...qualities.map((q) => {
        const parts = [];
        if (q.fps) parts.push(`${q.fps} fps`);
        if (q.isHdr) parts.push('HDR');
        if (q.codecs && q.codecs.length) parts.push(q.codecs.slice(0, 2).join(' / '));
        return {
          value: String(q.height),
          name: q.label,
          spec: parts.join(' · ') || 'Štandardná kvalita',
          size: q.estimatedSize > 0 ? `≈ ${formatBytes(q.estimatedSize)}` : ''
        };
      })
    ];

    if (!rows.some((r) => r.value === String(state.selectedHeight))) {
      state.selectedHeight = 'best';
    }

    for (const row of rows) {
      const sel = String(state.selectedHeight) === row.value;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'radio';
      btn.setAttribute('aria-checked', sel ? 'true' : 'false');
      btn.className = 'quality-row' + (sel ? ' is-selected' : '');
      btn.innerHTML = `
        <span class="radio-dot" aria-hidden="true"></span>
        <span class="quality-row-main">
          <span class="quality-row-name tnum">${escapeHtml(row.name)}</span>
          <span class="quality-row-spec tnum">${escapeHtml(row.spec)}</span>
        </span>
        <span class="quality-row-size">${escapeHtml(row.size)}</span>
      `;
      btn.addEventListener('click', () => {
        state.selectedHeight = row.value;
        container.querySelectorAll('.quality-row').forEach((el) => {
          el.classList.remove('is-selected');
          el.setAttribute('aria-checked', 'false');
        });
        btn.classList.add('is-selected');
        btn.setAttribute('aria-checked', 'true');
        updateDownloadButtonLabel();
      });
      container.appendChild(btn);
    }
  }

  // ---- Render Single Video Media ----

  function renderMedia(info) {
    state.media = info;
    state.playlist = null;
    $('welcome-stage').classList.add('is-hidden');
    $('loading-grid').classList.remove('is-visible');
    $('playlist-panel').classList.remove('is-visible');
    $('inspector').classList.add('is-visible');

    $('hero-thumb').src = info.thumbnail || '';
    setAtmosphere(info.thumbnail || '');

    const maxH = info.qualities && info.qualities[0] ? info.qualities[0].height : 0;
    $('hero-res-pill').textContent = maxH >= 2160 ? '4K' : maxH >= 1440 ? 'QHD' : maxH >= 1080 ? '1080p' : maxH ? `${maxH}p` : 'HD';
    $('hero-dur-pill').textContent = formatDuration(info.duration);
    $('hero-title').textContent = info.title;
    $('hero-uploader').textContent = info.uploader;

    const metaParts = [];
    const views = formatViews(info.viewCount);
    if (views) metaParts.push(views);
    if (info.audioInfo && info.audioInfo.abr) {
      metaParts.push(`${info.audioInfo.codec} ${info.audioInfo.abr} kbps`);
      $('audio-source-val').textContent = `${info.audioInfo.codec} · ${info.audioInfo.abr} kbps`;
    } else {
      $('audio-source-val').textContent = 'Stereo';
    }
    if (info.chapters && info.chapters.length) metaParts.push(`${info.chapters.length} kapitol`);
    if (info.extractor) metaParts.push(info.extractor);
    $('hero-meta-line').textContent = metaParts.join(' · ');

    // Subtitles dropdown
    const subRow = $('subtitles-row');
    const subSel = $('video-subtitles');
    const subs = Array.isArray(info.subtitles) ? info.subtitles : [];
    if (subs.length > 0) {
      subSel.innerHTML = '<option value="none">Bez titulkov</option>' +
        subs.map((s) => `<option value="${escapeHtml(s.code)}">${escapeHtml(s.label)}</option>`).join('');
      subRow.classList.remove('is-hidden');
    } else {
      subSel.innerHTML = '<option value="none">Bez titulkov</option>';
      subRow.classList.add('is-hidden');
    }

    // Playlist switch button when URL contains list=
    $('open-playlist-btn').classList.toggle('is-visible', Boolean(info.playlistUrl));

    // Reset clip trim bounds to new video
    state.trimStart = 0;
    state.trimEnd = Math.max(1, Math.floor(info.duration || 1));
    setTrimEnabled(false);

    renderQualityList(info.qualities || []);
    updateDownloadButtonLabel();
    refreshRefraction();
  }

  // ---- Render Playlist Batch Picker ----

  function renderPlaylist(pl) {
    state.playlist = pl;
    state.media = null;
    $('welcome-stage').classList.add('is-hidden');
    $('loading-grid').classList.remove('is-visible');
    $('inspector').classList.remove('is-visible');
    $('playlist-panel').classList.add('is-visible');

    $('playlist-title').textContent = pl.title || 'Playlist';
    $('playlist-sub').textContent = `${pl.uploader || 'YouTube'} · ${pl.entries.length} videí`;

    const firstThumb = pl.entries[0] && pl.entries[0].thumbnail;
    setAtmosphere(firstThumb || '');

    const list = $('playlist-list');
    list.innerHTML = pl.entries.map((item, idx) => `
      <label class="playlist-row">
        <input type="checkbox" data-pl-idx="${idx}" checked>
        <img class="playlist-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="">
        <div class="playlist-row-main">
          <div class="playlist-row-title">${escapeHtml(item.title)}</div>
          <div class="playlist-row-sub">${[item.uploader, item.duration ? formatDuration(item.duration) : ''].filter(Boolean).map(escapeHtml).join(' · ')}</div>
        </div>
      </label>
    `).join('');

    list.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', updatePlaylistCount);
    });
    updatePlaylistCount();
    refreshRefraction();
  }

  function updatePlaylistCount() {
    const count = document.querySelectorAll('#playlist-list input[type="checkbox"]:checked').length;
    $('playlist-download-btn').textContent = `Stiahnuť vybrané (${count})`;
    $('playlist-download-btn').disabled = count === 0;
  }

  async function queueSelectedPlaylist() {
    if (!state.playlist) return;
    const indices = Array.from(document.querySelectorAll('#playlist-list input[type="checkbox"]:checked'))
      .map((cb) => parseInt(cb.dataset.plIdx, 10));
    if (!indices.length) return;

    const preset = $('playlist-preset').value;
    const baseOpts = {
      outputDir: state.settings.downloadDir,
      embedMetadata: Boolean(state.settings.embedMetadata)
    };
    if (preset === 'best-mp4') Object.assign(baseOpts, { mode: 'video', height: 'best', container: 'mp4-compat' });
    else if (preset === '1080-mp4') Object.assign(baseOpts, { mode: 'video', height: '1080', container: 'mp4-compat' });
    else if (preset === '720-mp4') Object.assign(baseOpts, { mode: 'video', height: '720', container: 'mp4-compat' });
    else if (preset === 'mp3-320') Object.assign(baseOpts, { mode: 'audio', audioFormat: 'mp3', audioBitrate: '320K' });
    else if (preset === 'flac') Object.assign(baseOpts, { mode: 'audio', audioFormat: 'flac', audioBitrate: '0' });

    const configs = indices.map((i) => {
      const entry = state.playlist.entries[i];
      return {
        ...baseOpts,
        url: entry.url,
        title: entry.title,
        uploader: entry.uploader,
        thumbnail: entry.thumbnail
      };
    });

    try {
      const created = await prism.queueBatch(configs);
      for (const j of created) state.jobs.set(j.id, j);
      updateQueueBadge();
      updateMiniQueue();
      showToast(`Pridaných ${created.length} videí do fronty`, 'success');
      setView('queue');
    } catch (err) {
      showToast(cleanError(err) || 'Nepodarilo sa pridať playlist.', 'error');
    }
  }

  // ---- Fetch Info ----

  async function fetchInfo(overrideUrl) {
    const url = (typeof overrideUrl === 'string' ? overrideUrl : $('url-input').value).trim();
    if (!url) {
      setUrlError('Najprv vlož odkaz na video alebo playlist.');
      $('url-input').focus();
      return;
    }
    $('url-input').value = url;
    syncClearButton();
    $('clipboard-pill').classList.remove('is-visible');
    setUrlError('');
    $('fetch-btn').disabled = true;
    $('welcome-stage').classList.add('is-hidden');
    $('inspector').classList.remove('is-visible');
    $('playlist-panel').classList.remove('is-visible');
    $('loading-grid').classList.add('is-visible');

    try {
      const info = await prism.fetchInfo(url);
      if (info && info.kind === 'playlist') renderPlaylist(info);
      else renderMedia(info);
    } catch (err) {
      $('loading-grid').classList.remove('is-visible');
      if (state.playlist) $('playlist-panel').classList.add('is-visible');
      else if (state.media) $('inspector').classList.add('is-visible');
      else $('welcome-stage').classList.remove('is-hidden');
      setUrlError(cleanError(err) || 'Nepodarilo sa načítať obsah.');
    } finally {
      $('fetch-btn').disabled = false;
    }
  }

  async function loadFullPlaylistFromVideo() {
    if (!state.media || !state.media.playlistUrl) return;
    setUrlError('');
    $('inspector').classList.remove('is-visible');
    $('loading-grid').classList.add('is-visible');
    try {
      const pl = await prism.fetchPlaylist(state.media.playlistUrl);
      renderPlaylist(pl);
    } catch (err) {
      $('loading-grid').classList.remove('is-visible');
      $('inspector').classList.add('is-visible');
      setUrlError(cleanError(err) || 'Nepodarilo sa načítať playlist.');
    }
  }

  // ---- Mode & Audio Format ----

  function setMode(mode) {
    state.mode = mode === 'audio' ? 'audio' : 'video';
    $('mode-video-btn').setAttribute('aria-selected', state.mode === 'video' ? 'true' : 'false');
    $('mode-audio-btn').setAttribute('aria-selected', state.mode === 'audio' ? 'true' : 'false');
    $('video-options').classList.toggle('is-hidden', state.mode !== 'video');
    $('audio-options').classList.toggle('is-hidden', state.mode !== 'audio');
    updateDownloadButtonLabel();
  }

  function setAudioFormat(fmt) {
    state.audioFormat = fmt;
    document.querySelectorAll('#audio-format-seg button').forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.fmt === fmt ? 'true' : 'false');
    });
    const isLossless = fmt === 'flac' || fmt === 'wav';
    $('audio-bitrate').disabled = isLossless;
    $('audio-bitrate-sub').textContent = isLossless ? 'Bezstratový formát bez kompresie' : 'Vyššia hodnota zachová viac detailov';

    const metaToggle = $('audio-metadata');
    if (fmt === 'wav') {
      metaToggle.checked = false;
      metaToggle.disabled = true;
      $('audio-meta-sub').textContent = 'Formát WAV nepodporuje vložený obal';
    } else {
      metaToggle.disabled = false;
      $('audio-meta-sub').textContent = 'Uloží názov, autora a náhľad';
      if (state.settings) metaToggle.checked = Boolean(state.settings.embedMetadata);
    }
    updateDownloadButtonLabel();
  }

  // ---- Download Single ----

  async function triggerDownload() {
    if (!state.media) return showToast('Najprv načítaj video.');
    const config = {
      url: state.media.url || $('url-input').value.trim(),
      title: state.media.title,
      uploader: state.media.uploader,
      thumbnail: state.media.thumbnail,
      mode: state.mode,
      outputDir: state.settings.downloadDir,
      height: state.selectedHeight,
      container: $('video-container').value,
      audioTrack: $('video-audio-track').value,
      subLang: $('video-subtitles').value,
      subMode: 'embed',
      audioFormat: state.audioFormat,
      audioBitrate: $('audio-bitrate').value,
      embedMetadata: $('audio-metadata').checked,
      trimEnabled: state.trimEnabled,
      trimStart: state.trimStart,
      trimEnd: state.trimEnd
    };
    try {
      const job = await prism.startDownload(config);
      state.jobs.set(job.id, job);
      updateQueueBadge();
      updateMiniQueue();
      showToast('Pridané do fronty', 'success');
      setView('queue');
    } catch (err) {
      showToast(cleanError(err) || 'Sťahovanie sa nepodarilo spustiť.', 'error');
    }
  }

  // ---- Welcome Recent ----

  function renderWelcomeRecent() {
    const wrap = $('welcome-recent');
    const list = $('welcome-recent-list');
    const recent = (state.history || []).slice(0, 3);
    if (!recent.length) {
      wrap.classList.remove('is-visible');
      list.innerHTML = '';
      return;
    }
    wrap.classList.add('is-visible');
    list.innerHTML = recent.map((item) => `
      <div class="media-row">
        <img class="row-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="">
        <div class="row-body">
          <div class="row-title">${escapeHtml(item.title)}</div>
          <div class="row-sub tnum">${[item.qualityLabel, formatBytes(item.fileSize)].filter(Boolean).map(escapeHtml).join(' · ')}</div>
        </div>
        <div class="row-actions">
          <button class="btn btn-secondary btn-sm" data-open-path="${escapeHtml(item.filePath)}">Otvoriť</button>
        </div>
      </div>
    `).join('');
    list.querySelectorAll('[data-open-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.openFile(btn.dataset.openPath);
        if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
      });
    });
  }

  // ---- Queue + Floating Mini-Queue ----

  function getActiveJobs() {
    return Array.from(state.jobs.values()).filter(
      (j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'processing'
    );
  }

  function updateQueueBadge() {
    const activeCount = getActiveJobs().length;
    const badge = $('queue-badge');
    badge.textContent = String(activeCount);
    badge.classList.toggle('is-hidden', activeCount === 0);
    updateToolbarMeta();
  }

  function updateMiniQueue() {
    const pill = $('mini-queue');
    const active = getActiveJobs();
    if (!active.length || state.view === 'queue') {
      pill.classList.remove('is-visible');
      return;
    }
    const primary = active.find((j) => j.status === 'downloading' || j.status === 'processing') || active[0];
    const avgPct = Math.round(active.reduce((sum, j) => sum + (Number(j.percent) || 0), 0) / active.length);
    const offset = RING_CIRCUMFERENCE * (1 - Math.min(100, Math.max(0, avgPct)) / 100);
    $('mini-ring-fg').style.strokeDashoffset = String(offset);
    $('mini-queue-title').textContent = active.length > 1 ? `Sťahujem ${active.length} súbory` : primary.title;
    $('mini-queue-sub').textContent = [ `${avgPct}%`, primary.speed ].filter(Boolean).join(' · ');
    pill.classList.add('is-visible');
    refreshRefraction();
  }

  function renderQueue() {
    const list = $('queue-list');
    const empty = $('queue-empty');
    const header = $('queue-header');
    const jobs = Array.from(state.jobs.values()).reverse();
    const hasFinished = jobs.some((j) => j.status === 'done' || j.status === 'error' || j.status === 'cancelled');

    header.style.display = jobs.length ? 'flex' : 'none';
    $('clear-finished-btn').style.display = hasFinished ? '' : 'none';
    $('queue-summary-label').textContent = jobs.length ? `Položky (${jobs.length})` : 'Fronta sťahovaní';

    if (!jobs.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      return;
    }

    empty.style.display = 'none';
    list.innerHTML = jobs.map((job) => {
      const isActive = job.status === 'queued' || job.status === 'downloading' || job.status === 'processing';
      const isDone = job.status === 'done';
      const isError = job.status === 'error';
      const isCancelled = job.status === 'cancelled';
      const fillClass = isDone ? 'is-done' : isError ? 'is-error' : '';

      const metaParts = [escapeHtml(job.qualityLabel), escapeHtml(job.stage)];
      if (job.speed) metaParts.push(`<span class="tnum">${escapeHtml(job.speed)}</span>`);
      if (job.eta) metaParts.push(`<span class="tnum">ETA ${escapeHtml(job.eta)}</span>`);
      if (isDone && job.fileSize > 0) metaParts.push(`<span class="tnum">${escapeHtml(formatBytes(job.fileSize))}</span>`);

      let actions = '';
      if (isActive) {
        actions = `
          <span class="status-chip is-blue tnum">${job.status === 'queued' ? 'Čaká' : `${Math.round(job.percent || 0)}%`}</span>
          <button class="btn btn-destructive btn-sm" data-cancel-id="${escapeHtml(job.id)}">Zrušiť</button>
        `;
      } else if (isDone) {
        actions = `
          <span class="status-chip is-green">Hotovo</span>
          <button class="btn btn-secondary btn-sm" data-open-path="${escapeHtml(job.filePath)}">Otvoriť</button>
          <button class="btn btn-secondary btn-sm" data-folder-path="${escapeHtml(job.filePath)}">Ukázať</button>
        `;
      } else if (isError || isCancelled) {
        actions = `
          <span class="status-chip ${isError ? 'is-red' : ''}">${isError ? 'Chyba' : 'Zrušené'}</span>
          <button class="btn btn-secondary btn-sm" data-retry-id="${escapeHtml(job.id)}">Opakovať</button>
        `;
      }

      return `
        <div class="media-row">
          <img class="row-thumb" src="${escapeHtml(job.thumbnail || '')}" alt="">
          <div class="row-body">
            <div class="row-title">${escapeHtml(job.title)}</div>
            <div class="row-sub">${metaParts.join(' · ')}</div>
            <div class="progress-track"><div class="progress-fill ${fillClass}" style="width:${Math.round(job.percent || 0)}%"></div></div>
            ${isError && job.error ? `<div class="row-sub" style="color:var(--sys-red)">${escapeHtml(job.error)}</div>` : ''}
          </div>
          <div class="row-actions">${actions}</div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('[data-cancel-id]').forEach((b) => b.addEventListener('click', () => prism.cancelDownload(b.dataset.cancelId)));
    list.querySelectorAll('[data-retry-id]').forEach((b) => b.addEventListener('click', () => prism.retryDownload(b.dataset.retryId)));
    list.querySelectorAll('[data-open-path]').forEach((b) => b.addEventListener('click', async () => {
      const res = await prism.openFile(b.dataset.openPath);
      if (!res.ok) showToast(res.error || 'Súbor sa nepodarilo otvoriť.', 'error');
    }));
    list.querySelectorAll('[data-folder-path]').forEach((b) => b.addEventListener('click', async () => {
      const res = await prism.showInFolder(b.dataset.folderPath);
      if (!res.ok) showToast(res.error || 'Priečinok sa nepodarilo otvoriť.', 'error');
    }));
  }

  // ---- History with Search & Mode Filter ----

  async function loadHistory() {
    state.history = await prism.getHistory();
    renderHistory();
    updateToolbarMeta();
  }

  function renderHistory() {
    const list = $('history-list');
    const empty = $('history-empty');
    const q = state.historyQuery.trim().toLowerCase();
    const items = (state.history || []).filter((item) => {
      if (state.historyFilter !== 'all' && item.mode !== state.historyFilter) return false;
      if (q && !`${item.title} ${item.uploader} ${item.qualityLabel}`.toLowerCase().includes(q)) return false;
      return true;
    });

    $('clear-history-btn').style.display = state.history.length ? '' : 'none';
    if (!items.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      return;
    }

    empty.style.display = 'none';
    list.innerHTML = items.map((item) => {
      const sizeStr = item.fileSize > 0 ? formatBytes(item.fileSize) : '';
      const dateStr = item.createdAt ? new Date(item.createdAt).toLocaleDateString('sk-SK') : '';
      const meta = [item.uploader, item.qualityLabel, sizeStr, dateStr].filter(Boolean).map(escapeHtml).join(' · ');
      return `
        <div class="media-row">
          <img class="row-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="">
          <div class="row-body">
            <div class="row-title">${escapeHtml(item.title)}</div>
            <div class="row-sub tnum">${meta}</div>
          </div>
          <div class="row-actions">
            <button class="btn btn-secondary btn-sm" data-open-path="${escapeHtml(item.filePath)}">Otvoriť</button>
            <button class="btn btn-secondary btn-sm" data-folder-path="${escapeHtml(item.filePath)}">Ukázať</button>
            <button class="btn btn-destructive btn-sm" data-remove-id="${escapeHtml(item.id)}">Odstrániť</button>
          </div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('[data-open-path]').forEach((b) => b.addEventListener('click', async () => {
      const res = await prism.openFile(b.dataset.openPath);
      if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
    }));
    list.querySelectorAll('[data-folder-path]').forEach((b) => b.addEventListener('click', async () => {
      const res = await prism.showInFolder(b.dataset.folderPath);
      if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
    }));
    list.querySelectorAll('[data-remove-id]').forEach((b) => b.addEventListener('click', async () => {
      state.history = await prism.removeHistoryItem(b.dataset.removeId);
      renderHistory();
      updateToolbarMeta();
    }));
  }

  // ---- Engine & Settings ----

  async function refreshEngineStatus() {
    const status = await prism.getEngineStatus();
    const yt = status.ytdlp;
    const ff = status.ffmpeg;

    $('engine-ytdlp-sub').textContent = yt.available
      ? `Verzia ${yt.version} (${yt.source === 'managed' ? 'spravované' : 'systémové'})`
      : 'Chýba — nainštaluje sa automaticky';
    $('engine-ffmpeg-sub').textContent = ff.available
      ? `Verzia ${ff.version} (${ff.source === 'managed' ? 'spravované' : 'systémové'})`
      : 'Chýba — nainštaluje sa automaticky';

    const ffChip = $('engine-ffmpeg-chip');
    ffChip.textContent = ff.available ? 'Aktívne' : 'Chýba';
    ffChip.className = 'status-chip ' + (ff.available ? 'is-green' : 'is-red');
    $('update-ffmpeg-btn').textContent = ff.available ? 'Preinštalovať' : 'Stiahnuť z GitHubu';

    const dot = $('engine-dot');
    const pillText = $('engine-pill-text');
    if (yt.available && ff.available) { dot.className = 'status-dot'; pillText.textContent = `yt-dlp ${yt.version}`; }
    else if (yt.available) { dot.className = 'status-dot is-warn'; pillText.textContent = 'Chýba FFmpeg'; }
    else { dot.className = 'status-dot is-error'; pillText.textContent = 'Chýba yt-dlp'; }
  }

  async function pickAndSaveFolder() {
    const chosen = await prism.pickFolder();
    if (!chosen) return;
    state.settings = await prism.saveSettings({ downloadDir: chosen });
    $('dest-path-label').textContent = state.settings.downloadDir;
    $('settings-dir-label').textContent = state.settings.downloadDir;
    showToast('Priečinok uložený', 'success');
  }

  function syncBetaUi(s) {
    const unlocked = Boolean(s && s.betaUnlocked);
    $('beta-locked-card').style.display = unlocked ? 'none' : '';
    $('beta-unlocked-card').style.display = unlocked ? '' : 'none';
    const extOpt = document.querySelector('#setting-cookies option[value="extension"]');
    if (extOpt) {
      extOpt.hidden = !unlocked;
      extOpt.disabled = !unlocked;
    }
    if (unlocked) refreshBridgeStatus();
  }

  function syncCookiesUi(s) {
    const mode = (s && s.cookiesBrowser) || 'none';
    const fp = (s && s.cookiesFilePath) || '';
    syncBetaUi(s);
    $('setting-cookies').value = mode;
    $('cookies-file-row').classList.toggle('is-hidden', mode !== 'file');
    $('cookies-test-row').classList.toggle('is-hidden', mode === 'none');
    $('cookies-file-label').textContent = fp || 'Žiadny súbor nevybraný (exportuj cez Get cookies.txt LOCALLY)';
    const showWinWarn = prism.platform === 'win32' && ['chrome', 'edge', 'brave'].includes(mode);
    $('cookies-win-note').classList.toggle('is-visible', showWinWarn);
  }

  async function refreshBridgeStatus() {
    try {
      const b = await prism.getBridgeStatus();
      const chip = $('bridge-status-chip');
      const sub = $('bridge-status-sub');
      chip.textContent = b.running ? 'Aktívne' : 'Vypnuté';
      chip.className = 'status-chip ' + (b.running ? 'is-green' : 'is-red');
      const cookiePart = b.cookiesReady ? ` · ${b.cookiesCount} cookies synchronizovaných` : ' · čaká na prvé pripojenie rozšírenia';
      sub.textContent = `${b.host}:${b.port}${cookiePart}`;
    } catch {}
  }

  function applySettingsToUi(s) {
    state.settings = s;
    applyTheme(s.theme);
    $('dest-path-label').textContent = s.downloadDir;
    $('settings-dir-label').textContent = s.downloadDir;
    $('setting-concurrent').value = String(s.maxConcurrent || 2);
    $('setting-template').value = s.filenameTemplate || 'title';
    $('setting-chapters').checked = Boolean(s.embedChapters);
    $('setting-sponsorblock').checked = Boolean(s.sponsorBlock);
    $('setting-notifications').checked = Boolean(s.notifications);
    $('setting-background').checked = s.runInBackground !== false;
    syncCookiesUi(s);
    $('gh-owner').value = s.githubOwner;
    $('gh-repo').value = s.githubRepo;
    $('auto-check-updates').checked = Boolean(s.autoCheckUpdates);
    $('video-container').value = s.defaultContainer || 'mp4-compat';
    $('audio-metadata').checked = Boolean(s.embedMetadata);
    $('audio-bitrate').value = s.defaultAudioBitrate || '320K';
    setAudioFormat(s.defaultAudioFormat || 'mp3');
  }

  // ---- Updates ----

  function handleUpdateEvent(payload) {
    const statusText = $('update-status-text');
    const box = $('update-box');
    const boxTitle = $('update-box-title');
    const boxSub = $('update-box-sub');
    const boxActions = $('update-box-actions');
    const progWrap = $('update-progress-wrap');
    const progFill = $('update-progress-fill');
    const toolbarBtn = $('toolbar-update-btn');

    boxActions.innerHTML = '';
    progWrap.style.display = 'none';

    if (payload.status === 'checking') {
      statusText.textContent = 'Kontrolujem GitHub Releases…';
      $('check-updates-btn').disabled = true;
      return;
    }
    $('check-updates-btn').disabled = false;

    if (payload.status === 'available') {
      statusText.textContent = `Dostupná v${payload.latestVersion}`;
      toolbarBtn.classList.remove('is-hidden');
      $('toolbar-update-label').textContent = `v${payload.latestVersion}`;
      box.classList.add('is-visible');
      boxTitle.textContent = `Nová verzia ShardPrism v${payload.latestVersion}`;
      boxSub.textContent = (payload.releaseNotes || 'Pripravená na stiahnutie z GitHub Releases.').slice(0, 400);
      if (payload.canAutoInstall) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'btn btn-primary btn-sm';
        dlBtn.textContent = 'Stiahnuť a pripraviť';
        dlBtn.onclick = async () => {
          dlBtn.disabled = true;
          dlBtn.textContent = 'Sťahujem…';
          try {
            const res = await prism.downloadUpdate();
            if (res && res.ok === false) {
              showToast(res.error || 'Stiahnutie aktualizácie zlyhalo.', 'error');
              dlBtn.disabled = false;
              dlBtn.textContent = 'Stiahnuť a pripraviť';
            }
          } catch (e) {
            showToast(cleanError(e), 'error');
            dlBtn.disabled = false;
            dlBtn.textContent = 'Stiahnuť a pripraviť';
          }
        };
        boxActions.appendChild(dlBtn);
      }
      if (payload.assetUrl || payload.releaseUrl) {
        const openBtn = document.createElement('button');
        openBtn.className = 'btn btn-secondary btn-sm';
        openBtn.textContent = payload.assetName ? `Stiahnuť (${payload.assetName})` : 'Otvoriť Release';
        openBtn.onclick = () => prism.openExternal(payload.assetUrl || payload.releaseUrl);
        boxActions.appendChild(openBtn);
      }
      return;
    }
    if (payload.status === 'downloading') {
      statusText.textContent = `Sťahujem (${payload.percent || 0}%)…`;
      box.classList.add('is-visible');
      boxTitle.textContent = 'Sťahujem aktualizáciu…';
      progWrap.style.display = 'block';
      progFill.style.width = `${payload.percent || 0}%`;
      return;
    }
    if (payload.status === 'downloaded') {
      statusText.textContent = `Pripravená v${payload.latestVersion}`;
      box.classList.add('is-visible');
      boxTitle.textContent = 'Aktualizácia je stiahnutá';
      const installBtn = document.createElement('button');
      installBtn.className = 'btn btn-primary btn-sm';
      installBtn.textContent = 'Spustiť inštalátor';
      installBtn.onclick = async () => {
        const res = await prism.installUpdate();
        if (res && res.ok === false) {
          showToast(res.error || 'Inštalátor sa nepodarilo spustiť.', 'error');
        }
      };
      boxActions.appendChild(installBtn);
      return;
    }
    toolbarBtn.classList.add('is-hidden');
    if (payload.status === 'up-to-date') { statusText.textContent = `Aktuálna verzia (v${payload.currentVersion})`; box.classList.remove('is-visible'); }
    else if (payload.status === 'no-release') { statusText.textContent = payload.message || 'Zatiaľ bez releasu.'; box.classList.remove('is-visible'); }
    else if (payload.status === 'error') { statusText.textContent = payload.message || 'Kontrola zlyhala.'; box.classList.remove('is-visible'); }
  }

  // ---- Wire Events ----

  function bindEvents() {
    const closeDrawer = () => {
      const sb = $('sidebar');
      const bd = $('sidebar-backdrop');
      if (sb) sb.classList.remove('is-drawer-open');
      if (bd) bd.classList.remove('is-open');
    };
    const navDrawerBtn = $('nav-drawer-btn');
    if (navDrawerBtn) {
      navDrawerBtn.addEventListener('click', () => {
        const sb = $('sidebar');
        const bd = $('sidebar-backdrop');
        if (!sb) return;
        const willOpen = !sb.classList.contains('is-drawer-open');
        sb.classList.toggle('is-drawer-open', willOpen);
        if (bd) bd.classList.toggle('is-open', willOpen);
      });
    }
    const sbBackdrop = $('sidebar-backdrop');
    if (sbBackdrop) sbBackdrop.addEventListener('click', closeDrawer);

    document.querySelectorAll('.side-row').forEach((btn) => btn.addEventListener('click', () => {
      setView(btn.dataset.view);
      closeDrawer();
    }));
    $('engine-pill').addEventListener('click', () => { setView('settings'); closeDrawer(); });
    $('mini-queue').addEventListener('click', () => { setView('queue'); closeDrawer(); });

    $('win-min').addEventListener('click', () => prism.minimize());
    $('win-max').addEventListener('click', () => prism.maximize());
    $('win-close').addEventListener('click', () => prism.close());
    $('toolbar-update-btn').addEventListener('click', () => setView('settings'));

    $('inline-paste-btn').addEventListener('click', () => pasteFromClipboard(true));
    $('url-clear-btn').addEventListener('click', resetDownloadCanvas);
    $('url-input').addEventListener('input', syncClearButton);
    $('fetch-btn').addEventListener('click', () => fetchInfo());
    $('url-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fetchInfo(); } });

    // Clipboard pill
    $('clipboard-pill-go').addEventListener('click', () => {
      if (state.detectedClipUrl) fetchInfo(state.detectedClipUrl);
    });
    $('clipboard-pill-x').addEventListener('click', () => {
      state.dismissedClipUrl = state.detectedClipUrl;
      $('clipboard-pill').classList.remove('is-visible');
    });

    // Presets
    document.querySelectorAll('#preset-strip .preset-pill').forEach((p) => {
      p.addEventListener('click', () => applyPreset(p.dataset.preset));
    });

    // Poster actions
    $('hero-open-btn').addEventListener('click', () => {
      if (state.media && state.media.url) prism.openExternal(state.media.url);
    });
    $('open-playlist-btn').addEventListener('click', loadFullPlaylistFromVideo);

    // Keyboard shortcuts: Ctrl/Cmd+1..5, Ctrl/Cmd+V, Esc
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (mod && ['1', '2', '3', '4', '5'].includes(e.key)) {
        e.preventDefault();
        setView(['download', 'queue', 'history', 'studio', 'settings'][parseInt(e.key, 10) - 1]);
        return;
      }
      if (mod && e.key.toLowerCase() === 'v' && state.view === 'download' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        pasteFromClipboard(true);
        return;
      }
      if (e.key === 'Escape' && state.view === 'download' && (state.media || state.playlist)) {
        resetDownloadCanvas();
      }
    });

    // Drag & Drop URL anywhere onto window
    const shell = $('app-shell');
    let dragCounter = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragCounter += 1; shell.classList.add('is-drag-over'); });
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragCounter = Math.max(0, dragCounter - 1); if (!dragCounter) shell.classList.remove('is-drag-over'); });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragCounter = 0; shell.classList.remove('is-drag-over');
      const dropped = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').trim().split(/\r?\n/)[0];
      if (dropped && /^https?:\/\//i.test(dropped)) { setView('download'); fetchInfo(dropped); }
    });

    // Mode & Trim
    $('mode-video-btn').addEventListener('click', () => setMode('video'));
    $('mode-audio-btn').addEventListener('click', () => setMode('audio'));
    $('trim-toggle-btn').addEventListener('click', () => setTrimEnabled(!state.trimEnabled));
    $('trim-start-range').addEventListener('input', () => {
      state.trimStart = Math.min(parseInt($('trim-start-range').value, 10) || 0, state.trimEnd - 1);
      updateTrimUI();
    });
    $('trim-end-range').addEventListener('input', () => {
      state.trimEnd = Math.max(parseInt($('trim-end-range').value, 10) || 1, state.trimStart + 1);
      updateTrimUI();
    });
    $('trim-start-input').addEventListener('change', () => {
      const parsed = parseTimecode($('trim-start-input').value);
      if (parsed !== null) state.trimStart = parsed;
      updateTrimUI();
    });
    $('trim-end-input').addEventListener('change', () => {
      const parsed = parseTimecode($('trim-end-input').value);
      if (parsed !== null) state.trimEnd = parsed;
      updateTrimUI();
    });
    $('trim-reset-btn').addEventListener('click', () => {
      state.trimStart = 0;
      state.trimEnd = Math.max(1, Math.floor((state.media && state.media.duration) || 1));
      updateTrimUI();
    });

    $('video-container').addEventListener('change', updateDownloadButtonLabel);
    $('video-audio-track').addEventListener('change', updateDownloadButtonLabel);
    $('audio-bitrate').addEventListener('change', updateDownloadButtonLabel);
    document.querySelectorAll('#audio-format-seg button').forEach((btn) => btn.addEventListener('click', () => setAudioFormat(btn.dataset.fmt)));

    $('pick-dest-btn').addEventListener('click', pickAndSaveFolder);
    $('playlist-pick-dir').addEventListener('click', pickAndSaveFolder);
    $('download-btn').addEventListener('click', triggerDownload);

    // Playlist controls
    $('playlist-select-all').addEventListener('click', () => {
      document.querySelectorAll('#playlist-list input[type="checkbox"]').forEach((c) => { c.checked = true; });
      updatePlaylistCount();
    });
    $('playlist-select-none').addEventListener('click', () => {
      document.querySelectorAll('#playlist-list input[type="checkbox"]').forEach((c) => { c.checked = false; });
      updatePlaylistCount();
    });
    $('playlist-download-btn').addEventListener('click', queueSelectedPlaylist);

    // Queue & History
    $('clear-finished-btn').addEventListener('click', async () => {
      const remaining = await prism.clearFinishedJobs();
      state.jobs.clear();
      for (const j of remaining) state.jobs.set(j.id, j);
      updateQueueBadge();
      renderQueue();
    });
    $('history-search').addEventListener('input', () => {
      state.historyQuery = $('history-search').value;
      renderHistory();
    });
    document.querySelectorAll('#history-filter-seg button').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.historyFilter = btn.dataset.hfilter;
        document.querySelectorAll('#history-filter-seg button').forEach((b) => b.setAttribute('aria-selected', b === btn ? 'true' : 'false'));
        renderHistory();
      });
    });
    $('clear-history-btn').addEventListener('click', async () => {
      state.history = await prism.clearHistory();
      renderHistory();
      updateToolbarMeta();
      showToast('História bola vymazaná');
    });

    // Settings
    document.querySelectorAll('#theme-seg button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const val = btn.dataset.themeVal;
        state.settings = await prism.saveSettings({ theme: val });
        applyTheme(val);
        refreshRefraction();
      });
    });
    $('settings-pick-dir-btn').addEventListener('click', pickAndSaveFolder);
    $('setting-concurrent').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ maxConcurrent: parseInt($('setting-concurrent').value, 10) || 2 });
    });
    $('setting-template').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ filenameTemplate: $('setting-template').value });
    });
    $('setting-chapters').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ embedChapters: $('setting-chapters').checked });
    });
    $('setting-sponsorblock').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ sponsorBlock: $('setting-sponsorblock').checked });
    });
    $('setting-notifications').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ notifications: $('setting-notifications').checked });
    });
    $('setting-background').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ runInBackground: $('setting-background').checked });
    });
    $('open-ext-folder-btn').addEventListener('click', async () => {
      const res = await prism.openExtensionFolder();
      if (res && res.ok === false) showToast(res.error || 'Priečinok nebol nájdený.', 'error');
    });
    $('open-beta-portal-btn').addEventListener('click', () => prism.openBetaPortal());

    const submitBetaCode = async () => {
      const input = $('beta-code-input');
      const errBox = $('beta-error');
      const code = (input.value || '').trim().toUpperCase();
      errBox.classList.remove('is-visible');
      const res = await prism.activateBeta(code);
      if (!res || !res.ok) {
        errBox.textContent = (res && res.error) || 'Neplatný 6-miestny beta kód.';
        errBox.classList.add('is-visible');
        return;
      }
      input.value = '';
      state.settings = await prism.getSettings();
      syncCookiesUi(state.settings);
      showToast('NullShard Beta aktivovaná ✓', 'success');
    };
    $('activate-beta-btn').addEventListener('click', submitBetaCode);
    $('beta-code-input').addEventListener('input', () => {
      $('beta-code-input').value = $('beta-code-input').value.replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 6);
      $('beta-error').classList.remove('is-visible');
    });
    $('beta-code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitBetaCode(); }
    });
    $('deactivate-beta-btn').addEventListener('click', async () => {
      await prism.deactivateBeta();
      state.settings = await prism.getSettings();
      syncCookiesUi(state.settings);
      showToast('Beta prístup bol uzamknutý.');
    });
    $('setting-cookies').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ cookiesBrowser: $('setting-cookies').value });
      syncCookiesUi(state.settings);
      $('cookies-test-sub').textContent = 'Skontroluje funkčnosť prihlásenia cez yt-dlp';
      $('cookies-test-sub').style.color = '';
    });

    $('pick-cookies-file-btn').addEventListener('click', async () => {
      const res = await prism.pickCookiesFile();
      if (!res || res.canceled) return;
      if (!res.ok) {
        showToast(res.error || 'Neplatný súbor cookies.txt.', 'error');
        $('cookies-test-sub').textContent = res.error || 'Neplatný súbor cookies.txt.';
        $('cookies-test-sub').style.color = 'var(--sys-red)';
        return;
      }
      state.settings = await prism.getSettings();
      syncCookiesUi(state.settings);
      const ytNote = res.youtubeCookies > 0 ? `${res.youtubeCookies} YouTube záznamov` : 'bez YouTube domény';
      $('cookies-test-sub').textContent = `Načítaných ${res.totalCookies} cookies (${ytNote})`;
      $('cookies-test-sub').style.color = res.youtubeCookies > 0 ? 'var(--sys-green)' : 'var(--sys-orange)';
      showToast('Súbor cookies.txt uložený', 'success');
    });

    $('test-cookies-btn').addEventListener('click', async () => {
      const btn = $('test-cookies-btn');
      const sub = $('cookies-test-sub');
      btn.disabled = true;
      btn.textContent = 'Testujem…';
      sub.textContent = 'Overujem cookies cez yt-dlp…';
      sub.style.color = '';
      try {
        const res = await prism.testCookies();
        sub.textContent = res.message || (res.ok ? 'Cookies fungujú.' : 'Test zlyhal.');
        sub.style.color = res.ok ? 'var(--sys-green)' : 'var(--sys-red)';
        showToast(res.ok ? 'Cookies fungujú' : 'Cookies neprešli testom', res.ok ? 'success' : 'error');
      } catch (err) {
        const msg = cleanError(err);
        sub.textContent = msg;
        sub.style.color = 'var(--sys-red)';
        showToast(msg, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Otestovať';
      }
    });

    const saveRepo = async () => {
      state.settings = await prism.saveSettings({ githubOwner: $('gh-owner').value, githubRepo: $('gh-repo').value });
      $('gh-owner').value = state.settings.githubOwner;
      $('gh-repo').value = state.settings.githubRepo;
    };
    $('gh-owner').addEventListener('change', saveRepo);
    $('gh-repo').addEventListener('change', saveRepo);
    $('auto-check-updates').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({ autoCheckUpdates: $('auto-check-updates').checked });
    });
    $('check-updates-btn').addEventListener('click', async () => { await saveRepo(); prism.checkUpdates(); });
    $('update-ytdlp-btn').addEventListener('click', async () => {
      const btn = $('update-ytdlp-btn');
      btn.disabled = true; btn.textContent = 'Sťahujem…';
      try {
        const res = await prism.updateYtDlp();
        showToast(`yt-dlp ${res.version} nainštalované`, 'success');
        await refreshEngineStatus();
      } catch (err) {
        showToast(cleanError(err) || 'Aktualizácia yt-dlp zlyhala.', 'error');
      } finally {
        btn.disabled = false; btn.textContent = 'Aktualizovať z GitHubu';
      }
    });

    $('update-ffmpeg-btn').addEventListener('click', async () => {
      const btn = $('update-ffmpeg-btn');
      btn.disabled = true; btn.textContent = 'Sťahujem…';
      try {
        const res = await prism.updateFfmpeg();
        showToast(`FFmpeg ${res.version} nainštalované`, 'success');
        await refreshEngineStatus();
      } catch (err) {
        showToast(cleanError(err) || 'Inštalácia FFmpeg zlyhala.', 'error');
      } finally {
        btn.disabled = false;
        await refreshEngineStatus();
      }
    });

    // IPC Events
    prism.onJobUpdate((job) => {
      state.jobs.set(job.id, job);
      updateQueueBadge();
      updateMiniQueue();
      if (state.view === 'queue') renderQueue();
      if (job.status === 'done') {
        showToast(`Stiahnuté: ${job.title}`, 'success');
        prism.getHistory().then((h) => {
          state.history = h;
          if (state.view === 'history') renderHistory();
          if (state.view === 'download' && !state.media && !state.playlist) renderWelcomeRecent();
        });
      } else if (job.status === 'error') {
        showToast(`Chyba: ${job.error || 'Sťahovanie zlyhalo'}`, 'error');
      }
    });
    prism.onUpdateStatus(handleUpdateEvent);
    prism.onEngineProgress((prog) => {
      const banner = $('setup-banner');
      const titleEl = $('setup-banner-title');
      const pctEl = $('setup-banner-pct');
      const fillEl = $('setup-banner-fill');
      const subEl = $('setup-banner-sub');
      const label = prog.tool === 'ffmpeg' ? 'FFmpeg' : 'yt-dlp';
      const targetSub = prog.tool === 'ffmpeg' ? $('engine-ffmpeg-sub') : $('engine-ytdlp-sub');

      if (prog.status === 'ready') {
        banner.classList.remove('is-visible');
        refreshEngineStatus();
        return;
      }

      if (prog.status === 'starting' || prog.status === 'downloading' || prog.status === 'verifying') {
        const pct = prog.percent != null ? Math.round(prog.percent) : 0;
        banner.classList.add('is-visible');
        titleEl.textContent = `Automatická inštalácia · ${label}`;
        pctEl.textContent = prog.percent != null ? `${pct}%` : '…';
        fillEl.style.width = `${pct}%`;
        fillEl.classList.remove('is-error', 'is-done');
        subEl.textContent = prog.message || `Sťahujem ${label} z GitHubu…`;
        if (targetSub && prog.tool !== 'all') targetSub.textContent = prog.message || `Sťahujem ${label}…`;
        $('engine-pill-text').textContent = `Inštalujem ${label}…`;
      } else if (prog.status === 'done') {
        fillEl.style.width = '100%';
        fillEl.classList.add('is-done');
        pctEl.textContent = '100%';
        subEl.textContent = prog.message || `${label} je pripravené.`;
        if (targetSub && prog.tool !== 'all') targetSub.textContent = `Verzia ${prog.version} (spravované)`;
        refreshEngineStatus();
        if (prog.phase !== 'auto-install') {
          setTimeout(() => banner.classList.remove('is-visible'), 900);
        }
      } else if (prog.status === 'error') {
        banner.classList.add('is-visible');
        titleEl.textContent = `Inštalácia ${label} zlyhala`;
        pctEl.textContent = 'Chyba';
        fillEl.classList.add('is-error');
        subEl.textContent = prog.message || `Nepodarilo sa stiahnuť ${label}.`;
        if (targetSub && prog.tool !== 'all') targetSub.textContent = prog.message || 'Chyba inštalácie';
        refreshEngineStatus();
      }
    });
    prism.onWindowFocused(checkClipboardHint);
    prism.onCookiesSynced(async (info) => {
      state.settings = await prism.getSettings();
      syncCookiesUi(state.settings);
      refreshBridgeStatus();
      showToast(`Synchronizovaných ${info.count} cookies z prehliadača`, 'success');
    });
  }

  async function init() {
    if (typeof prism.getAppMeta === 'function') {
      try {
        const meta = await prism.getAppMeta();
        if (meta && meta.appVersion) prism.appVersion = meta.appVersion;
        if (meta && meta.platform) {
          document.documentElement.classList.remove(`platform-${prism.platform}`);
          prism.platform = meta.platform;
          document.documentElement.classList.add(`platform-${prism.platform}`);
        }
        if (meta && meta.arch) prism.arch = meta.arch;
      } catch {}
    }
    $('sidebar-version').textContent = `v${prism.appVersion}`;
    $('app-version-sub').textContent = `Verzia v${prism.appVersion} (${prism.platform} / ${prism.arch})`;

    bindEvents();

    if (typeof prism.isMaximized === 'function') {
      prism.isMaximized().then((isMax) => {
        document.documentElement.classList.toggle('is-maximized', Boolean(isMax));
      }).catch(() => {});
    }
    if (typeof prism.onMaximizeChange === 'function') {
      prism.onMaximizeChange((isMax) => {
        document.documentElement.classList.toggle('is-maximized', Boolean(isMax));
      });
    }

    const [settings, activeJobs, history] = await Promise.all([
      prism.getSettings(),
      prism.getJobs(),
      prism.getHistory()
    ]);

    applySettingsToUi(settings);
    state.history = history || [];
    for (const j of activeJobs) state.jobs.set(j.id, j);
    updateQueueBadge();
    updateMiniQueue();
    renderWelcomeRecent();

    await refreshEngineStatus();
    await refreshBridgeStatus();
    await checkClipboardHint();
    refreshRefraction();
  }

  init();
})();
