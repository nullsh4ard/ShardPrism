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

  const state = {
    view: 'download',
    settings: null,
    media: null,
    mode: 'video',
    selectedHeight: 'best',
    audioFormat: 'mp3',
    jobs: new Map(),
    history: []
  };

  // ---- Utilities ----

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = b;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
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
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[ch]));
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

  // ---- Theme ----

  function applyTheme(theme) {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.setAttribute('data-theme', 'dark');
    } else if (theme === 'light') {
      root.setAttribute('data-theme', 'light');
    } else {
      root.removeAttribute('data-theme');
    }
    document.querySelectorAll('#theme-seg button').forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.themeVal === theme ? 'true' : 'false');
    });
  }

  // ---- Toolbar dynamic meta (only real counts, zero static slogans) ----

  function updateToolbarMeta() {
    const meta = $('toolbar-meta');
    if (state.view === 'queue') {
      const active = Array.from(state.jobs.values()).filter(
        (j) => j.status === 'downloading' || j.status === 'processing'
      ).length;
      meta.textContent = active > 0 ? `${active} aktívne` : '';
    } else if (state.view === 'history') {
      meta.textContent = state.history.length > 0 ? `${state.history.length} uložených` : '';
    } else {
      meta.textContent = '';
    }
  }

  // ---- Navigation ----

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
    $('main-pane').scrollTop = 0;

    if (viewName === 'history') loadHistory();
    else if (viewName === 'queue') renderQueue();
    else if (viewName === 'download' && !state.media) renderWelcomeRecent();

    refreshRefraction();
  }

  // ---- URL Input & Clear ----

  function syncClearButton() {
    const hasText = $('url-input').value.trim().length > 0;
    $('url-clear-btn').classList.toggle('is-visible', hasText);
  }

  function setUrlError(message) {
    const el = $('url-error');
    if (!message) {
      el.textContent = '';
      el.classList.remove('is-visible');
      return;
    }
    el.textContent = message;
    el.classList.add('is-visible');
  }

  function clearUrlAndMedia() {
    $('url-input').value = '';
    syncClearButton();
    setUrlError('');
    state.media = null;
    $('inspector').classList.remove('is-visible');
    $('loading-grid').classList.remove('is-visible');
    $('welcome-stage').classList.remove('is-hidden');
    $('sidebar-bg-img').classList.remove('is-visible');
    renderWelcomeRecent();
    $('url-input').focus();
    refreshRefraction();
  }

  async function pasteFromClipboard(autoFetch = false) {
    try {
      const text = (await prism.readClipboard() || '').trim();
      if (!text) {
        showToast('Schránka je prázdna.');
        return;
      }
      $('url-input').value = text;
      syncClearButton();
      setUrlError('');
      if (state.view !== 'download') setView('download');
      if (autoFetch && /^https?:\/\//i.test(text)) {
        await fetchInfo();
      } else {
        $('url-input').focus();
      }
    } catch {
      showToast('Nepodarilo sa prečítať schránku.', 'error');
    }
  }

  // ---- Primary Download Button Label ----

  function updateDownloadButtonLabel() {
    const label = $('download-btn-label');
    if (!state.media) {
      label.textContent = 'Stiahnuť';
      return;
    }
    if (state.mode === 'audio') {
      const fmt = state.audioFormat.toUpperCase();
      if (fmt === 'FLAC' || fmt === 'WAV') {
        label.textContent = `Stiahnuť · ${fmt}`;
      } else {
        const br = $('audio-bitrate').value;
        label.textContent = br === '0' ? `Stiahnuť · ${fmt}` : `Stiahnuť · ${fmt} ${br.replace('K', '')}`;
      }
      return;
    }
    const res = state.selectedHeight === 'best' ? 'Najlepšia' : `${state.selectedHeight}p`;
    const contMap = { 'mp4-compat': 'MP4', 'mp4-best': 'MP4', mkv: 'MKV', webm: 'WebM' };
    const cont = contMap[$('video-container').value] || 'MP4';
    label.textContent = `Stiahnuť · ${res} ${cont}`;
  }

  // ---- Quality Inset-Grouped Radio List ----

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
      const isSelected = String(state.selectedHeight) === row.value;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'radio';
      btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      btn.className = 'quality-row' + (isSelected ? ' is-selected' : '');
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

  function renderMedia(info) {
    state.media = info;
    $('welcome-stage').classList.add('is-hidden');
    $('loading-grid').classList.remove('is-visible');
    $('inspector').classList.add('is-visible');

    $('hero-thumb').src = info.thumbnail || '';

    const bgImg = $('sidebar-bg-img');
    if (info.thumbnail) {
      bgImg.src = info.thumbnail;
      bgImg.classList.add('is-visible');
    } else {
      bgImg.classList.remove('is-visible');
    }

    const maxH = info.qualities && info.qualities[0] ? info.qualities[0].height : 0;
    const resPillText = maxH >= 2160 ? '4K' : maxH >= 1440 ? 'QHD' : maxH >= 1080 ? '1080p' : maxH ? `${maxH}p` : 'HD';
    $('hero-res-pill').textContent = resPillText;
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
    if (info.extractor) metaParts.push(info.extractor);
    $('hero-meta-line').textContent = metaParts.join(' · ');

    renderQualityList(info.qualities || []);
    updateDownloadButtonLabel();
    refreshRefraction();
  }

  async function fetchInfo() {
    const url = $('url-input').value.trim();
    if (!url) {
      setUrlError('Najprv vlož odkaz na video.');
      $('url-input').focus();
      return;
    }

    setUrlError('');
    $('fetch-btn').disabled = true;
    $('welcome-stage').classList.add('is-hidden');
    $('inspector').classList.remove('is-visible');
    $('loading-grid').classList.add('is-visible');

    try {
      const info = await prism.fetchInfo(url);
      renderMedia(info);
    } catch (err) {
      $('loading-grid').classList.remove('is-visible');
      if (state.media) $('inspector').classList.add('is-visible');
      else $('welcome-stage').classList.remove('is-hidden');
      setUrlError(err.message || 'Nepodarilo sa načítať informácie o videu.');
    } finally {
      $('fetch-btn').disabled = false;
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
    $('audio-bitrate-sub').textContent = isLossless
      ? 'Bezstratový formát bez kompresie'
      : 'Vyššia hodnota zachová viac detailov';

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

  // ---- Start Download ----

  async function triggerDownload() {
    if (!state.media) {
      showToast('Najprv načítaj video.');
      return;
    }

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
      audioFormat: state.audioFormat,
      audioBitrate: $('audio-bitrate').value,
      embedMetadata: $('audio-metadata').checked
    };

    try {
      const job = await prism.startDownload(config);
      state.jobs.set(job.id, job);
      updateQueueBadge();
      renderQueue();
      showToast('Pridané do fronty', 'success');
      setView('queue');
    } catch (err) {
      showToast(err.message || 'Sťahovanie sa nepodarilo spustiť.', 'error');
    }
  }

  // ---- Welcome Recent (honest history shortcuts, max 3) ----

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
    list.innerHTML = recent.map((item) => {
      const meta = [item.qualityLabel, formatBytes(item.fileSize)].filter(Boolean).map(escapeHtml).join(' · ');
      return `
        <div class="media-row">
          <img class="row-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="">
          <div class="row-body">
            <div class="row-title">${escapeHtml(item.title)}</div>
            <div class="row-sub tnum">${meta}</div>
          </div>
          <div class="row-actions">
            <button class="btn btn-secondary btn-sm" data-open-path="${escapeHtml(item.filePath)}">Otvoriť</button>
          </div>
        </div>
      `;
    }).join('');
    list.querySelectorAll('[data-open-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.openFile(btn.dataset.openPath);
        if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
      });
    });
  }

  // ---- Queue ----

  function updateQueueBadge() {
    const activeCount = Array.from(state.jobs.values()).filter(
      (j) => j.status === 'downloading' || j.status === 'processing'
    ).length;
    const badge = $('queue-badge');
    badge.textContent = String(activeCount);
    badge.classList.toggle('is-hidden', activeCount === 0);
    updateToolbarMeta();
  }

  function renderQueue() {
    const list = $('queue-list');
    const empty = $('queue-empty');
    const jobs = Array.from(state.jobs.values()).reverse();

    if (!jobs.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      return;
    }

    empty.style.display = 'none';
    list.innerHTML = jobs.map((job) => {
      const isActive = job.status === 'downloading' || job.status === 'processing';
      const isDone = job.status === 'done';
      const isError = job.status === 'error';
      const fillClass = isDone ? 'is-done' : isError ? 'is-error' : '';

      const metaParts = [escapeHtml(job.qualityLabel), escapeHtml(job.stage)];
      if (job.speed) metaParts.push(`<span class="tnum">${escapeHtml(job.speed)}</span>`);
      if (job.eta) metaParts.push(`<span class="tnum">ETA ${escapeHtml(job.eta)}</span>`);
      if (isDone && job.fileSize > 0) metaParts.push(`<span class="tnum">${escapeHtml(formatBytes(job.fileSize))}</span>`);

      let actions = '';
      if (isActive) {
        actions = `
          <span class="status-chip is-blue tnum">${Math.round(job.percent || 0)}%</span>
          <button class="btn btn-destructive btn-sm" data-cancel-id="${escapeHtml(job.id)}">Zrušiť</button>
        `;
      } else if (isDone) {
        actions = `
          <span class="status-chip is-green">Hotovo</span>
          <button class="btn btn-secondary btn-sm" data-open-path="${escapeHtml(job.filePath)}">Otvoriť</button>
          <button class="btn btn-secondary btn-sm" data-folder-path="${escapeHtml(job.filePath)}">Ukázať</button>
        `;
      } else if (isError) {
        actions = `<span class="status-chip is-red" title="${escapeHtml(job.error)}">Chyba</span>`;
      } else {
        actions = `<span class="status-chip">Zrušené</span>`;
      }

      return `
        <div class="media-row">
          <img class="row-thumb" src="${escapeHtml(job.thumbnail || '')}" alt="">
          <div class="row-body">
            <div class="row-title">${escapeHtml(job.title)}</div>
            <div class="row-sub">${metaParts.join(' · ')}</div>
            <div class="progress-track">
              <div class="progress-fill ${fillClass}" style="width:${Math.round(job.percent || 0)}%"></div>
            </div>
            ${isError && job.error ? `<div class="row-sub" style="color:var(--sys-red)">${escapeHtml(job.error)}</div>` : ''}
          </div>
          <div class="row-actions">${actions}</div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('[data-cancel-id]').forEach((btn) => {
      btn.addEventListener('click', () => prism.cancelDownload(btn.dataset.cancelId));
    });
    list.querySelectorAll('[data-open-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.openFile(btn.dataset.openPath);
        if (!res.ok) showToast(res.error || 'Súbor sa nepodarilo otvoriť.', 'error');
      });
    });
    list.querySelectorAll('[data-folder-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.showInFolder(btn.dataset.folderPath);
        if (!res.ok) showToast(res.error || 'Priečinok sa nepodarilo otvoriť.', 'error');
      });
    });
  }

  // ---- History ----

  async function loadHistory() {
    state.history = await prism.getHistory();
    renderHistory();
    updateToolbarMeta();
  }

  function renderHistory() {
    const list = $('history-list');
    const empty = $('history-empty');
    const items = state.history || [];

    $('history-count-label').textContent = items.length ? `Uložené (${items.length})` : 'Uložené súbory';
    $('clear-history-btn').style.display = items.length ? '' : 'none';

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

    list.querySelectorAll('[data-open-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.openFile(btn.dataset.openPath);
        if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
      });
    });
    list.querySelectorAll('[data-folder-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await prism.showInFolder(btn.dataset.folderPath);
        if (!res.ok) showToast(res.error || 'Súbor už neexistuje.', 'error');
      });
    });
    list.querySelectorAll('[data-remove-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.history = await prism.removeHistoryItem(btn.dataset.removeId);
        renderHistory();
        updateToolbarMeta();
      });
    });
  }

  // ---- Engine & Settings ----

  async function refreshEngineStatus() {
    const status = await prism.getEngineStatus();
    const yt = status.ytdlp;
    const ff = status.ffmpeg;

    $('engine-ytdlp-sub').textContent = yt.available
      ? `Verzia ${yt.version} (${yt.source === 'managed' ? 'GitHub' : 'systémové'})`
      : 'Nenájdené — stiahni cez tlačidlo vpravo';

    $('engine-ffmpeg-sub').textContent = ff.available
      ? `Verzia ${ff.version}`
      : 'Nenájdené — potrebné pre 4K a MP3/FLAC';

    const ffChip = $('engine-ffmpeg-chip');
    ffChip.textContent = ff.available ? 'Aktívne' : 'Chýba';
    ffChip.className = 'status-chip ' + (ff.available ? 'is-green' : 'is-red');

    const dot = $('engine-dot');
    const pillText = $('engine-pill-text');
    if (yt.available && ff.available) {
      dot.className = 'status-dot';
      pillText.textContent = `yt-dlp ${yt.version}`;
    } else if (yt.available) {
      dot.className = 'status-dot is-warn';
      pillText.textContent = 'Chýba FFmpeg';
    } else {
      dot.className = 'status-dot is-error';
      pillText.textContent = 'Chýba yt-dlp';
    }
  }

  async function pickAndSaveFolder() {
    const chosen = await prism.pickFolder();
    if (!chosen) return;
    state.settings = await prism.saveSettings({ downloadDir: chosen });
    $('dest-path-label').textContent = state.settings.downloadDir;
    $('settings-dir-label').textContent = state.settings.downloadDir;
    showToast('Priečinok uložený', 'success');
  }

  function applySettingsToUi(s) {
    state.settings = s;
    applyTheme(s.theme);
    $('dest-path-label').textContent = s.downloadDir;
    $('settings-dir-label').textContent = s.downloadDir;
    $('gh-owner').value = s.githubOwner;
    $('gh-repo').value = s.githubRepo;
    $('auto-check-updates').checked = Boolean(s.autoCheckUpdates);
    $('video-container').value = s.defaultContainer || 'mp4-compat';
    $('audio-metadata').checked = Boolean(s.embedMetadata);
    $('audio-bitrate').value = s.defaultAudioBitrate || '320K';
    setAudioFormat(s.defaultAudioFormat || 'mp3');
  }

  // ---- GitHub Updates UI ----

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
      statusText.textContent = `Dostupná nová verzia v${payload.latestVersion}`;
      toolbarBtn.classList.remove('is-hidden');
      $('toolbar-update-label').textContent = `v${payload.latestVersion}`;

      box.classList.add('is-visible');
      boxTitle.textContent = `Nová verzia ShardPrism v${payload.latestVersion}`;
      boxSub.textContent = (payload.releaseNotes || 'Pripravená na stiahnutie z GitHub Releases.').slice(0, 400);

      if (payload.canAutoInstall) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'btn btn-primary btn-sm';
        dlBtn.textContent = 'Stiahnuť a pripraviť';
        dlBtn.onclick = () => prism.downloadUpdate().catch((e) => showToast(e.message, 'error'));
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
      statusText.textContent = `Sťahujem aktualizáciu (${payload.percent || 0}%)…`;
      box.classList.add('is-visible');
      boxTitle.textContent = 'Sťahujem aktualizáciu…';
      boxSub.textContent = 'Po dokončení môžeš aplikáciu reštartovať.';
      progWrap.style.display = 'block';
      progFill.style.width = `${payload.percent || 0}%`;
      return;
    }

    if (payload.status === 'downloaded') {
      statusText.textContent = `Verzia v${payload.latestVersion} je pripravená`;
      box.classList.add('is-visible');
      boxTitle.textContent = 'Aktualizácia je stiahnutá';
      boxSub.textContent = 'Reštartuj aplikáciu pre dokončenie inštalácie.';
      const installBtn = document.createElement('button');
      installBtn.className = 'btn btn-primary btn-sm';
      installBtn.textContent = 'Reštartovať a nainštalovať';
      installBtn.onclick = () => prism.installUpdate();
      boxActions.appendChild(installBtn);
      return;
    }

    toolbarBtn.classList.add('is-hidden');

    if (payload.status === 'up-to-date') {
      statusText.textContent = `Aktuálna verzia (v${payload.currentVersion})`;
      box.classList.remove('is-visible');
    } else if (payload.status === 'no-release') {
      statusText.textContent = payload.message || 'Zatiaľ bez publikovaného releasu.';
      box.classList.remove('is-visible');
    } else if (payload.status === 'error') {
      statusText.textContent = payload.message || 'Kontrola zlyhala.';
      box.classList.remove('is-visible');
    }
  }

  // ---- Wire Events & Desktop Ergonomics ----

  function bindEvents() {
    document.querySelectorAll('.side-row').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });

    $('engine-pill').addEventListener('click', () => setView('settings'));

    $('win-min').addEventListener('click', () => prism.minimize());
    $('win-max').addEventListener('click', () => prism.maximize());
    $('win-close').addEventListener('click', () => prism.close());

    $('toolbar-update-btn').addEventListener('click', () => setView('settings'));

    $('inline-paste-btn').addEventListener('click', () => pasteFromClipboard(true));
    $('url-clear-btn').addEventListener('click', clearUrlAndMedia);
    $('url-input').addEventListener('input', syncClearButton);
    $('fetch-btn').addEventListener('click', fetchInfo);
    $('url-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        fetchInfo();
      }
    });

    // Global Ctrl/Cmd+V on Download view when no text input is focused
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        const tag = (document.activeElement && document.activeElement.tagName) || '';
        if (state.view === 'download' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
          e.preventDefault();
          pasteFromClipboard(true);
        }
      }
    });

    // Drag & Drop URL anywhere onto the window
    const shell = $('app-shell');
    let dragCounter = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter += 1;
      shell.classList.add('is-drag-over');
    });
    window.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    window.addEventListener('dragleave', () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) shell.classList.remove('is-drag-over');
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      shell.classList.remove('is-drag-over');
      const dropped = (
        e.dataTransfer.getData('text/uri-list') ||
        e.dataTransfer.getData('text/plain') ||
        ''
      ).trim().split(/\r?\n/)[0];
      if (dropped && /^https?:\/\//i.test(dropped)) {
        $('url-input').value = dropped;
        syncClearButton();
        setView('download');
        fetchInfo();
      }
    });

    $('mode-video-btn').addEventListener('click', () => setMode('video'));
    $('mode-audio-btn').addEventListener('click', () => setMode('audio'));

    $('video-container').addEventListener('change', updateDownloadButtonLabel);
    $('video-audio-track').addEventListener('change', updateDownloadButtonLabel);
    $('audio-bitrate').addEventListener('change', updateDownloadButtonLabel);

    document.querySelectorAll('#audio-format-seg button').forEach((btn) => {
      btn.addEventListener('click', () => setAudioFormat(btn.dataset.fmt));
    });

    $('pick-dest-btn').addEventListener('click', pickAndSaveFolder);
    $('download-btn').addEventListener('click', triggerDownload);

    $('clear-history-btn').addEventListener('click', async () => {
      state.history = await prism.clearHistory();
      renderHistory();
      updateToolbarMeta();
      showToast('História bola vymazaná');
    });

    document.querySelectorAll('#theme-seg button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const val = btn.dataset.themeVal;
        state.settings = await prism.saveSettings({ theme: val });
        applyTheme(val);
        refreshRefraction();
      });
    });

    $('settings-pick-dir-btn').addEventListener('click', pickAndSaveFolder);

    const saveRepo = async () => {
      state.settings = await prism.saveSettings({
        githubOwner: $('gh-owner').value,
        githubRepo: $('gh-repo').value
      });
      $('gh-owner').value = state.settings.githubOwner;
      $('gh-repo').value = state.settings.githubRepo;
    };
    $('gh-owner').addEventListener('change', saveRepo);
    $('gh-repo').addEventListener('change', saveRepo);

    $('auto-check-updates').addEventListener('change', async () => {
      state.settings = await prism.saveSettings({
        autoCheckUpdates: $('auto-check-updates').checked
      });
    });

    $('check-updates-btn').addEventListener('click', async () => {
      await saveRepo();
      prism.checkUpdates();
    });

    $('update-ytdlp-btn').addEventListener('click', async () => {
      const btn = $('update-ytdlp-btn');
      btn.disabled = true;
      btn.textContent = 'Sťahujem…';
      try {
        const res = await prism.updateYtDlp();
        showToast(`yt-dlp ${res.version} nainštalované`, 'success');
        await refreshEngineStatus();
      } catch (err) {
        showToast(err.message || 'Aktualizácia yt-dlp zlyhala.', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Aktualizovať z GitHubu';
      }
    });

    prism.onJobUpdate((job) => {
      state.jobs.set(job.id, job);
      updateQueueBadge();
      if (state.view === 'queue') renderQueue();
      if (job.status === 'done') {
        showToast(`Stiahnuté: ${job.title}`, 'success');
        prism.getHistory().then((h) => {
          state.history = h;
          if (state.view === 'history') renderHistory();
          if (state.view === 'download' && !state.media) renderWelcomeRecent();
        });
      } else if (job.status === 'error') {
        showToast(`Chyba: ${job.error || 'Sťahovanie zlyhalo'}`, 'error');
      }
    });

    prism.onUpdateStatus(handleUpdateEvent);

    prism.onEngineProgress((prog) => {
      if (prog.status === 'downloading') {
        $('engine-ytdlp-sub').textContent = prog.percent != null
          ? `Sťahujem yt-dlp z GitHubu… ${prog.percent}%`
          : 'Sťahujem yt-dlp z GitHubu…';
      } else if (prog.status === 'done') {
        $('engine-ytdlp-sub').textContent = `Verzia ${prog.version} (GitHub)`;
      } else if (prog.status === 'error') {
        $('engine-ytdlp-sub').textContent = prog.message || 'Chyba aktualizácie';
      }
    });
  }

  // ---- Bootstrap ----

  async function init() {
    $('sidebar-version').textContent = `v${prism.appVersion}`;
    $('app-version-sub').textContent = `Verzia v${prism.appVersion} (${prism.platform} / ${prism.arch})`;

    bindEvents();

    const [settings, activeJobs, history] = await Promise.all([
      prism.getSettings(),
      prism.getJobs(),
      prism.getHistory()
    ]);

    applySettingsToUi(settings);
    state.history = history || [];
    for (const j of activeJobs) state.jobs.set(j.id, j);
    updateQueueBadge();
    renderWelcomeRecent();

    await refreshEngineStatus();
    refreshRefraction();
  }

  init();
})();
