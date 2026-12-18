(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const isMusic = location.hostname === 'music.youtube.com';
  const ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 19h14"/></svg>`;

  let openPopover = null;
  let toastEl = null;
  let toastTimer = null;

  function showToast(text, isError = false) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'sp-ext-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.toggle('is-err', isError);
    toastEl.style.opacity = '1';
    toastEl.style.transform = 'translateY(0)';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) {
        toastEl.style.opacity = '0';
        toastEl.style.transform = 'translateY(8px)';
      }
    }, 3000);
  }

  function closePopover() {
    if (openPopover) {
      openPopover.remove();
      openPopover = null;
    }
  }

  document.addEventListener('click', (e) => {
    if (openPopover && !openPopover.contains(e.target) && !e.target.closest('.sp-ext-btn')) {
      closePopover();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });

  function sendEnqueue(payload, btn) {
    closePopover();
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `${ICON_SVG}<span>Odosielam…</span>`;

    api.runtime.sendMessage({ type: 'ENQUEUE', payload }, (res) => {
      btn.disabled = false;
      if (res && res.ok) {
        btn.classList.add('is-ok');
        btn.innerHTML = `<span>Pridané ✓</span>`;
        showToast(
          payload.isPlaylist
            ? `Playlist pridaný do fronty (${payload.format.toUpperCase()})`
            : `Pridané do ShardPrism (${payload.format.toUpperCase()})`
        );
        setTimeout(() => {
          btn.classList.remove('is-ok');
          btn.innerHTML = prevHtml;
        }, 1800);
      } else {
        btn.classList.add('is-err');
        btn.innerHTML = `<span>Chyba</span>`;
        showToast((res && res.error) || 'Spusti ShardPrism na pozadí.', true);
        setTimeout(() => {
          btn.classList.remove('is-err');
          btn.innerHTML = prevHtml;
        }, 2400);
      }
    });
  }

  function openFormatPopover(anchorBtn, options) {
    closePopover();
    const pop = document.createElement('div');
    pop.className = 'sp-ext-popover';

    const title = document.createElement('div');
    title.className = 'sp-ext-pop-title';
    title.textContent = options.heading || 'Stiahnuť cez ShardPrism';
    pop.appendChild(title);

    for (const item of options.items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'sp-ext-pop-sep';
        pop.appendChild(sep);
        continue;
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sp-ext-pop-item';
      row.innerHTML = `<span>${item.label}</span><span class="sp-ext-pop-sub">${item.sub}</span>`;
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        sendEnqueue(item.payload, anchorBtn);
      });
      pop.appendChild(row);
    }

    document.body.appendChild(pop);
    const rect = anchorBtn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    let top = rect.bottom + 8;
    let left = rect.left;
    if (top + popRect.height > window.innerHeight - 12) {
      top = Math.max(12, rect.top - popRect.height - 8);
    }
    if (left + popRect.width > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popRect.width - 12);
    }
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
    openPopover = pop;
  }

  function createButton(label, compact, getOptions) {
    const wrap = document.createElement('span');
    wrap.className = 'sp-ext-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sp-ext-btn' + (compact ? ' is-compact' : '');
    btn.innerHTML = `${ICON_SVG}<span>${label}</span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (openPopover) {
        closePopover();
        return;
      }
      const opts = getOptions();
      if (!opts || !opts.items || !opts.items.length) {
        showToast('Nenašiel sa žiadny odkaz na stiahnutie.', true);
        return;
      }
      openFormatPopover(btn, opts);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  function getUrlParams() {
    return new URLSearchParams(location.search);
  }

  function getCurrentMusicTrackUrl() {
    const params = getUrlParams();
    if (params.get('v')) {
      return `https://music.youtube.com/watch?v=${encodeURIComponent(params.get('v'))}`;
    }
    const barLink = document.querySelector('ytmusic-player-bar a.yt-simple-endpoint[href*="watch?v="]');
    if (barLink && barLink.href) return barLink.href;
    return '';
  }

  function getCurrentMusicTitle() {
    const el = document.querySelector('ytmusic-player-bar .title');
    return (el && el.textContent || document.title).trim();
  }

  function thumbForVideoId(videoId) {
    return videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg` : '';
  }

  function injectYouTubeMusic() {
    // 1) Playlist / Album header
    const header = document.querySelector(
      'ytmusic-responsive-header-renderer #buttons, ytmusic-detail-header-renderer #top-level-buttons, ytmusic-editable-playlist-detail-header-renderer #buttons'
    );
    if (header && !header.querySelector('.sp-ext-wrap') && getUrlParams().get('list')) {
      const btn = createButton('ShardPrism', false, () => {
        const listId = getUrlParams().get('list');
        const plUrl = `https://music.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
        const hTitle = (document.querySelector('ytmusic-responsive-header-renderer .title, ytmusic-detail-header-renderer .title')?.textContent || 'Playlist').trim();
        const thumb = document.querySelector('ytmusic-responsive-header-renderer img, ytmusic-detail-header-renderer img')?.src || '';
        return {
          heading: 'Stiahnuť celý playlist',
          items: [
            { label: 'MP3 (320 kbps)', sub: 'Audio', payload: { url: plUrl, title: hTitle, thumbnail: thumb, format: 'mp3', isPlaylist: true } },
            { label: 'MP4 (najvyššia)', sub: 'Video', payload: { url: plUrl, title: hTitle, thumbnail: thumb, format: 'mp4', isPlaylist: true } }
          ]
        };
      });
      header.appendChild(btn);
    }

    // 2) Player bar (currently playing track)
    const playerControls = document.querySelector('ytmusic-player-bar .right-controls-buttons');
    if (playerControls && !playerControls.querySelector('.sp-ext-wrap')) {
      const btn = createButton('Stiahnuť', true, () => {
        const url = getCurrentMusicTrackUrl();
        if (!url) return null;
        let vid = '';
        try { vid = new URL(url).searchParams.get('v') || ''; } catch {}
        const title = getCurrentMusicTitle();
        const thumb = document.querySelector('ytmusic-player-bar img.image')?.src || thumbForVideoId(vid);
        return {
          heading: 'Aktuálna skladba',
          items: [
            { label: 'MP3 (320 kbps)', sub: 'Najvyššie audio', payload: { url, title, thumbnail: thumb, format: 'mp3', isPlaylist: false } },
            { label: 'MP4 (najvyššia)', sub: 'Video + zvuk', payload: { url, title, thumbnail: thumb, format: 'mp4', isPlaylist: false } }
          ]
        };
      });
      playerControls.prepend(btn);
    }
  }

  function injectYouTube() {
    // 1) Watch page action bar
    if (location.pathname === '/watch') {
      const actions = document.querySelector('#top-level-buttons-computed');
      if (actions && !actions.querySelector('.sp-ext-wrap')) {
        const btn = createButton('ShardPrism', false, () => {
          const params = getUrlParams();
          const v = params.get('v');
          const list = params.get('list');
          const videoUrl = v ? `https://www.youtube.com/watch?v=${encodeURIComponent(v)}` : location.href;
          const title = (document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent || document.title).trim();
          const thumb = thumbForVideoId(v);
          const items = [
            { label: 'MP3 (320 kbps)', sub: 'Najvyššie audio', payload: { url: videoUrl, title, thumbnail: thumb, format: 'mp3', isPlaylist: false } },
            { label: 'MP4 (najvyššia)', sub: 'Video + zvuk', payload: { url: videoUrl, title, thumbnail: thumb, format: 'mp4', isPlaylist: false } }
          ];
          if (list && !list.startsWith('RD')) {
            const plUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;
            items.push({ separator: true });
            items.push({ label: 'Celý playlist · MP3', sub: '320 kbps', payload: { url: plUrl, title, thumbnail: thumb, format: 'mp3', isPlaylist: true } });
            items.push({ label: 'Celý playlist · MP4', sub: 'Najvyššia', payload: { url: plUrl, title, thumbnail: thumb, format: 'mp4', isPlaylist: true } });
          }
          return { heading: 'Stiahnuť cez ShardPrism', items };
        });
        actions.appendChild(btn);
      }
    }

    // 2) Playlist page header
    if (location.pathname === '/playlist' && getUrlParams().get('list')) {
      const plHeader = document.querySelector('ytd-playlist-header-renderer .play-menu, ytd-playlist-header-renderer .metadata-action-bar');
      if (plHeader && !plHeader.querySelector('.sp-ext-wrap')) {
        const btn = createButton('ShardPrism Playlist', false, () => {
          const plUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(getUrlParams().get('list'))}`;
          const title = (document.querySelector('ytd-playlist-header-renderer #text')?.textContent || 'Playlist').trim();
          return {
            heading: 'Stiahnuť celý playlist',
            items: [
              { label: 'MP3 (320 kbps)', sub: 'Audio', payload: { url: plUrl, title, format: 'mp3', isPlaylist: true } },
              { label: 'MP4 (najvyššia)', sub: 'Video', payload: { url: plUrl, title, format: 'mp4', isPlaylist: true } }
            ]
          };
        });
        plHeader.appendChild(btn);
      }
    }
  }

  function tick() {
    try {
      if (isMusic) injectYouTubeMusic();
      else injectYouTube();
    } catch {}
  }

  let debounce = null;
  const observer = new MutationObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(tick, 350);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('yt-navigate-finish', () => setTimeout(tick, 400));
  setTimeout(tick, 500);
})();
