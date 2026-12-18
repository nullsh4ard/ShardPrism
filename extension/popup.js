(() => {
  const api = typeof browser !== 'undefined' ? browser : chrome;
  const $ = (id) => document.getElementById(id);

  function setMsg(text, kind = '') {
    const el = $('msg');
    el.textContent = text;
    el.className = 'msg' + (kind ? ` ${kind}` : '');
  }

  function refreshStatus() {
    api.runtime.sendMessage({ type: 'PING' }, (res) => {
      if (res && res.ok) {
        $('dot').classList.add('is-on');
        $('status-text').textContent = `Pripojené · v${res.version}`;
        $('dl-mp3').disabled = false;
        $('dl-mp4').disabled = false;
        $('sync-btn').disabled = false;
      } else {
        $('dot').classList.remove('is-on');
        $('status-text').textContent = 'Aplikácia nebeží';
        $('dl-mp3').disabled = true;
        $('dl-mp4').disabled = true;
        $('sync-btn').disabled = true;
        setMsg('Spusti ShardPrism (môže bežať na pozadí).', 'err');
      }
    });
  }

  function downloadCurrentTab(format) {
    api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.url || !/^https?:\/\/(www\.|music\.)?(youtube\.com|youtu\.be)/i.test(tab.url)) {
        return setMsg('Otvor YouTube alebo YouTube Music stránku.', 'err');
      }
      const isPlaylist = tab.url.includes('/playlist?') || (tab.url.includes('list=') && !tab.url.includes('v='));
      api.runtime.sendMessage(
        {
          type: 'ENQUEUE',
          payload: { url: tab.url, title: tab.title || 'YouTube', format, isPlaylist }
        },
        (res) => {
          if (res && res.ok) setMsg(`Pridané do fronty (${format.toUpperCase()}) ✓`, 'ok');
          else setMsg((res && res.error) || 'Chyba pri odoslaní.', 'err');
        }
      );
    });
  }

  $('dl-mp3').addEventListener('click', () => downloadCurrentTab('mp3'));
  $('dl-mp4').addEventListener('click', () => downloadCurrentTab('mp4'));
  $('sync-btn').addEventListener('click', () => {
    setMsg('Synchronizujem cookies…');
    api.runtime.sendMessage({ type: 'SYNC_COOKIES' }, (res) => {
      if (res && res.ok) setMsg(`Synchronizovaných ${res.count} cookies ✓`, 'ok');
      else setMsg((res && res.error) || 'Synchronizácia zlyhala.', 'err');
    });
  });

  refreshStatus();
})();
