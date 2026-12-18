const BRIDGE_URL = 'http://127.0.0.1:47821';
const EXT_HEADER = { 'X-ShardPrism-Ext': '1', 'Content-Type': 'application/json' };
const AUTH_GOOGLE_NAMES = new Set([
  'SAPISID', 'APISID', 'SSID', 'HSID', 'SID',
  '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID',
  '__Secure-1PSIDTS', '__Secure-3PSIDTS', 'LOGIN_INFO', 'SIDCC',
  '__Secure-1PSIDCC', '__Secure-3PSIDCC'
]);

const api = typeof browser !== 'undefined' ? browser : chrome;

async function collectCookies() {
  try {
    const [yt, google] = await Promise.all([
      api.cookies.getAll({ domain: 'youtube.com' }),
      api.cookies.getAll({ domain: 'google.com' })
    ]);
    const filteredGoogle = (google || []).filter((c) => AUTH_GOOGLE_NAMES.has(c.name));
    const map = new Map();
    for (const c of [...(yt || []), ...filteredGoogle]) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      map.set(key, {
        domain: c.domain,
        hostOnly: Boolean(c.hostOnly),
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        expirationDate: c.expirationDate || null,
        name: c.name,
        value: c.value || ''
      });
    }
    return Array.from(map.values());
  } catch {
    return [];
  }
}

async function pingBridge() {
  const res = await fetch(`${BRIDGE_URL}/api/ping`, {
    method: 'GET',
    headers: { 'X-ShardPrism-Ext': '1' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function syncCookies() {
  const cookies = await collectCookies();
  if (!cookies.length) {
    return { ok: false, error: 'Nenašli sa žiadne YouTube cookies. Prihlás sa na YouTube.' };
  }
  const res = await fetch(`${BRIDGE_URL}/api/cookies`, {
    method: 'POST',
    headers: EXT_HEADER,
    body: JSON.stringify({ cookies })
  });
  return res.json();
}

async function enqueueDownload(payload) {
  const cookies = await collectCookies();
  const res = await fetch(`${BRIDGE_URL}/api/enqueue`, {
    method: 'POST',
    headers: EXT_HEADER,
    body: JSON.stringify({ ...payload, cookies })
  });
  return res.json();
}

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (!message || !message.type) return sendResponse({ ok: false, error: 'Neplatná správa.' });
      if (message.type === 'PING') {
        const data = await pingBridge();
        return sendResponse(data);
      }
      if (message.type === 'SYNC_COOKIES') {
        const data = await syncCookies();
        return sendResponse(data);
      }
      if (message.type === 'ENQUEUE') {
        const data = await enqueueDownload(message.payload || {});
        return sendResponse(data);
      }
      sendResponse({ ok: false, error: 'Neznámy príkaz.' });
    } catch {
      sendResponse({
        ok: false,
        offline: true,
        error: 'ShardPrism nie je spustený. Otvor apku (môže bežať na pozadí).'
      });
    }
  })();
  return true;
});

// Automatically sync cookies quietly when extension loads / updates if ShardPrism is running
api.runtime.onInstalled.addListener(() => {
  syncCookies().catch(() => {});
});
api.runtime.onStartup.addListener(() => {
  syncCookies().catch(() => {});
});
