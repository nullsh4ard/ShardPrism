const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const MAX_HISTORY = 300;
const VALID_COOKIES = ['none', 'extension', 'file', 'firefox', 'chrome', 'edge', 'brave'];
const VALID_TEMPLATES = ['title', 'uploader-title', 'title-id'];

function getDataDir() {
  const dir = app.getPath('userData');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getSettingsPath() {
  return path.join(getDataDir(), 'settings.json');
}

function getHistoryPath() {
  return path.join(getDataDir(), 'history.json');
}

function getDefaultSettings() {
  let downloadDir = '';
  try {
    downloadDir = app.getPath('downloads');
  } catch {
    downloadDir = app.getPath('home');
  }
  return {
    downloadDir,
    theme: 'system', // 'system' | 'light' | 'dark'
    githubOwner: 'nullsh4ard',
    githubRepo: 'ShardPrism',
    autoCheckUpdates: true,
    embedMetadata: true,
    embedChapters: true,
    sponsorBlock: false,
    notifications: true,
    maxConcurrent: 2,
    cookiesBrowser: 'none',
    cookiesFilePath: '',
    extensionCookiesCount: 0,
    betaUnlocked: false,
    runInBackground: true,
    filenameTemplate: 'title',
    defaultContainer: 'mp4-compat',
    defaultAudioFormat: 'mp3',
    defaultAudioBitrate: '320K'
  };
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function getSettings() {
  const defaults = getDefaultSettings();
  const saved = readJson(getSettingsPath(), {});
  const merged = { ...defaults, ...(saved && typeof saved === 'object' ? saved : {}) };
  if (merged.githubOwner === 'NullShard' && merged.githubRepo === 'nullshard-prism') {
    merged.githubOwner = 'nullsh4ard';
    merged.githubRepo = 'ShardPrism';
    try {
      writeJsonAtomic(getSettingsPath(), merged);
    } catch {}
  }
  if (!VALID_COOKIES.includes(merged.cookiesBrowser)) merged.cookiesBrowser = 'none';
  if (!merged.betaUnlocked && merged.cookiesBrowser === 'extension') merged.cookiesBrowser = 'none';
  if (!VALID_TEMPLATES.includes(merged.filenameTemplate)) merged.filenameTemplate = 'title';
  merged.maxConcurrent = Math.min(3, Math.max(1, parseInt(merged.maxConcurrent, 10) || 2));
  return merged;
}

function saveSettings(partial) {
  const current = getSettings();
  const allowedKeys = Object.keys(getDefaultSettings());
  const next = { ...current };
  for (const key of allowedKeys) {
    if (partial && Object.prototype.hasOwnProperty.call(partial, key)) {
      next[key] = partial[key];
    }
  }
  if (!['system', 'light', 'dark'].includes(next.theme)) next.theme = 'system';
  if (!VALID_COOKIES.includes(next.cookiesBrowser)) next.cookiesBrowser = 'none';
  if (!next.betaUnlocked && next.cookiesBrowser === 'extension') next.cookiesBrowser = 'none';
  next.cookiesFilePath = String(next.cookiesFilePath || '').trim();
  if (!VALID_TEMPLATES.includes(next.filenameTemplate)) next.filenameTemplate = 'title';
  next.maxConcurrent = Math.min(3, Math.max(1, parseInt(next.maxConcurrent, 10) || 2));
  next.githubOwner = String(next.githubOwner || 'nullsh4ard').trim().replace(/[^a-zA-Z0-9-]/g, '') || 'nullsh4ard';
  next.githubRepo = String(next.githubRepo || 'ShardPrism').trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'ShardPrism';
  writeJsonAtomic(getSettingsPath(), next);
  return next;
}

function getHistory() {
  const list = readJson(getHistoryPath(), []);
  return Array.isArray(list) ? list : [];
}

function addHistoryItem(item) {
  const list = getHistory();
  const filtered = list.filter((x) => x.id !== item.id);
  filtered.unshift(item);
  const trimmed = filtered.slice(0, MAX_HISTORY);
  writeJsonAtomic(getHistoryPath(), trimmed);
  return trimmed;
}

function removeHistoryItem(id) {
  const list = getHistory().filter((x) => x.id !== id);
  writeJsonAtomic(getHistoryPath(), list);
  return list;
}

function clearHistory() {
  writeJsonAtomic(getHistoryPath(), []);
  return [];
}

module.exports = {
  getSettings,
  saveSettings,
  getHistory,
  addHistoryItem,
  removeHistoryItem,
  clearHistory
};
