/**
 * Twitch Points Collector — service worker.
 * Хранит статистику собранных бонусов и обновляет значок расширения.
 */
'use strict';

const DEFAULT_STATS = { total: 0, todayDate: '', todayCount: 0, byChannel: {}, log: [] };
const LOG_LIMIT = 30;
const CHANNEL_RE = /^[a-z0-9_]{2,40}$/;

// Настройки по умолчанию. Флаги аналитики и оформления появились в версии 1.1.0,
// превью каналов — в 1.2.0, подсветка первых сообщений — в 1.3.0.
// В 1.4.0 перевод чата удалён, а попап и новогоднее оформление перерисованы.
// В 1.5.0 в попапе появилась статистика собранных бонусов по каналам.
const DEFAULT_SETTINGS = {
  enabled: true,
  viewersEnabled: true,
  latencyEnabled: true,
  latencyAuto: true,
  holidayEnabled: true,
  firstMessageEnabled: true,
  previewEnabled: true,
};

// Настройки удалённого перевода чата — вычищаются из хранилища при обновлении.
const REMOVED_SETTINGS = ['translateEnabled', 'translateLang', 'translateShowSource'];

// Публичный Client-ID Twitch (используется мобильным клиентом).
// Нужен для запроса числа людей, реально подключённых к чату канала.
const TWITCH_GQL_CLIENT_ID = 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp';
const CHATTERS_QUERY =
  'query GetChannelChattersCount($name: String!) { channel(name: $name) { chatters { count } } }';
const CHATTERS_TTL_MS = 20000;       // кэш успешного ответа
const CHATTERS_ERROR_TTL_MS = 5000;  // кэш ошибки, чтобы не долбить Twitch
const CHATTERS_CACHE_LIMIT = 100;

// Канал -> { ok, count, at }. Отдельно храним запросы в полёте,
// чтобы несколько вкладок не делали одинаковый запрос одновременно.
const chattersCache = new Map();
const chattersPending = new Map();

// Превью канала в боковой панели: информация о стриме по логину канала.
const PREVIEW_QUERY = `query ChannelPreview($login: String!) {
  user(login: $login) {
    login
    displayName
    profileImageURL(width: 70)
    stream {
      id
      title
      viewersCount
      createdAt
      game { name }
    }
  }
}`;
const PREVIEW_TTL_MS = 60000;       // кэш успешного ответа
const PREVIEW_ERROR_TTL_MS = 10000; // кэш ошибки
const PREVIEW_CACHE_LIMIT = 100;
const previewCache = new Map();
const previewPending = new Map();

// Все операции со статистикой выполняем последовательно,
// чтобы несколько вкладок не перезаписывали данные друг друга.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function todayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function normalizeStats(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const byChannel =
    src.byChannel && typeof src.byChannel === 'object' && !Array.isArray(src.byChannel)
      ? { ...src.byChannel }
      : {};
  const log = Array.isArray(src.log)
    ? src.log
        .filter((e) => e && typeof e.channel === 'string' && Number.isFinite(e.at))
        .slice(0, LOG_LIMIT)
    : [];
  return {
    total: Number.isFinite(src.total) && src.total > 0 ? Math.floor(src.total) : 0,
    todayDate: typeof src.todayDate === 'string' ? src.todayDate : '',
    todayCount:
      Number.isFinite(src.todayCount) && src.todayCount > 0 ? Math.floor(src.todayCount) : 0,
    byChannel,
    log,
  };
}

async function updateBadge() {
  try {
    const { enabled = true, stats: raw } = await chrome.storage.local.get(['enabled', 'stats']);
    const stats = normalizeStats(raw);
    const todayCount = stats.todayDate === todayKey() ? stats.todayCount : 0;

    if (enabled === false) {
      await chrome.action.setBadgeBackgroundColor({ color: '#565660' });
      await chrome.action.setBadgeText({ text: 'off' });
      return;
    }

    await chrome.action.setBadgeBackgroundColor({ color: '#9147ff' });
    let text = '';
    if (todayCount > 0) text = todayCount > 999 ? '999+' : String(todayCount);
    await chrome.action.setBadgeText({ text });
  } catch (err) {
    console.warn('[Twitch Points Collector] Не удалось обновить значок:', err);
  }
}

async function ensureDefaults() {
  const keys = [...Object.keys(DEFAULT_SETTINGS), 'stats'];
  const stored = await chrome.storage.local.get(keys);
  const patch = {};
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof stored[key] !== typeof value) patch[key] = value;
  }
  if (!stored.stats || typeof stored.stats !== 'object') patch.stats = normalizeStats(null);
  if (Object.keys(patch).length > 0) await chrome.storage.local.set(patch);
  await updateBadge();
}

// ------------------------------------------------------------------ зрители чата
function normalizeChannel(channel) {
  const login = String(channel || '').toLowerCase().trim();
  return CHANNEL_RE.test(login) ? login : null;
}

async function fetchChatters(login) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-ID': TWITCH_GQL_CLIENT_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: CHATTERS_QUERY, variables: { name: login } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const count = data && data.data && data.data.channel && data.data.channel.chatters
    ? data.data.channel.chatters.count
    : null;
  if (!Number.isFinite(count)) throw new Error('Twitch не вернул число зрителей чата');
  return Math.max(0, Math.floor(count));
}

function trimChattersCache() {
  while (chattersCache.size > CHATTERS_CACHE_LIMIT) {
    const oldest = chattersCache.keys().next().value;
    chattersCache.delete(oldest);
  }
}

function getChatters(channel, force = false) {
  const login = normalizeChannel(channel);
  if (!login) return Promise.resolve({ ok: false, channel: null, count: null, error: 'bad_channel' });

  const now = Date.now();
  const cached = chattersCache.get(login);
  const ttl = cached && cached.ok ? CHATTERS_TTL_MS : CHATTERS_ERROR_TTL_MS;
  if (!force && cached && now - cached.at < ttl) return Promise.resolve({ ...cached, cached: true });

  if (chattersPending.has(login)) return chattersPending.get(login);

  const request = fetchChatters(login)
    .then((count) => {
      const entry = { ok: true, channel: login, count, at: Date.now() };
      chattersCache.set(login, entry);
      trimChattersCache();
      return entry;
    })
    .catch((err) => {
      console.warn('[Twitch Points Collector] Не удалось узнать зрителей чата:', err);
      const entry = {
        ok: false,
        channel: login,
        count: cached && Number.isFinite(cached.count) ? cached.count : null,
        at: Date.now(),
      };
      chattersCache.set(login, entry);
      trimChattersCache();
      return entry;
    })
    .finally(() => chattersPending.delete(login));

  chattersPending.set(login, request);
  return request;
}

// ------------------------------------------------------------------ превью канала
async function fetchChannelPreview(login) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-ID': TWITCH_GQL_CLIENT_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: PREVIEW_QUERY, variables: { login } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const user = data && data.data && data.data.user;
  if (!user) throw new Error('Канал не найден');

  const stream = user.stream && typeof user.stream === 'object' ? user.stream : null;
  const viewers =
    stream && Number.isFinite(stream.viewersCount) ? Math.max(0, Math.floor(stream.viewersCount)) : null;
  const startedAt = stream && stream.createdAt ? Date.parse(stream.createdAt) : NaN;
  const game = stream && stream.game && typeof stream.game.name === 'string' ? stream.game.name : '';

  return {
    live: Boolean(stream),
    login: typeof user.login === 'string' ? user.login : login,
    displayName: typeof user.displayName === 'string' && user.displayName ? user.displayName : login,
    avatar: typeof user.profileImageURL === 'string' ? user.profileImageURL : '',
    title: stream && typeof stream.title === 'string' ? stream.title : '',
    game,
    viewers,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    streamId: stream && stream.id != null ? String(stream.id) : null,
  };
}

function trimPreviewCache() {
  while (previewCache.size > PREVIEW_CACHE_LIMIT) {
    const oldest = previewCache.keys().next().value;
    previewCache.delete(oldest);
  }
}

function getChannelPreview(channel, force = false) {
  const login = normalizeChannel(channel);
  if (!login) return Promise.resolve({ ok: false, channel: null, error: 'bad_channel' });

  const now = Date.now();
  const cached = previewCache.get(login);
  const ttl = cached && cached.ok ? PREVIEW_TTL_MS : PREVIEW_ERROR_TTL_MS;
  if (!force && cached && now - cached.at < ttl) return Promise.resolve({ ...cached, cached: true });

  if (previewPending.has(login)) return previewPending.get(login);

  const request = fetchChannelPreview(login)
    .then((info) => {
      const entry = { ok: true, channel: login, ...info, at: Date.now() };
      previewCache.set(login, entry);
      trimPreviewCache();
      return entry;
    })
    .catch((err) => {
      console.warn('[Twitch Points Collector] Не удалось получить превью канала:', err);
      if (cached && cached.ok) {
        // Сеть моргнула — лучше показать чуть устаревшие данные, чем ничего.
        return { ...cached, at: Date.now(), cached: true, stale: true };
      }
      const entry = {
        ok: false,
        channel: login,
        error: String((err && err.message) || err || 'unknown'),
        at: Date.now(),
        live: false,
        login,
        displayName: login,
        avatar: '',
        title: '',
        game: '',
        viewers: null,
        startedAt: null,
      };
      previewCache.set(login, entry);
      trimPreviewCache();
      return entry;
    })
    .finally(() => previewPending.delete(login));

  previewPending.set(login, request);
  return request;
}

async function recordClaim(channel, at) {
  const login = String(channel || '').toLowerCase();
  if (!CHANNEL_RE.test(login)) return;

  const now = Date.now();
  const time = Number.isFinite(at) ? Math.min(Math.max(Math.floor(at), 0), now + 60_000) : now;

  const { stats: raw } = await chrome.storage.local.get('stats');
  const stats = normalizeStats(raw);
  const today = todayKey();
  if (stats.todayDate !== today) {
    stats.todayDate = today;
    stats.todayCount = 0;
  }
  stats.total += 1;
  stats.todayCount += 1;
  stats.byChannel[login] = (Number(stats.byChannel[login]) || 0) + 1;
  stats.log.unshift({ channel: login, at: time });
  if (stats.log.length > LOG_LIMIT) stats.log.length = LOG_LIMIT;

  await chrome.storage.local.set({ stats });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'BONUS_CLAIMED') {
    enqueue(() => recordClaim(msg.channel, msg.at)).then(
      () => sendResponse({ ok: true }),
      (err) => {
        console.warn('[Twitch Points Collector] Ошибка записи бонуса:', err);
        sendResponse({ ok: false });
      }
    );
    return true;
  }

  if (msg.type === 'GET_CHATTERS') {
    getChatters(msg.channel, msg.force === true).then(
      (result) => sendResponse(result),
      () => sendResponse({ ok: false, count: null })
    );
    return true;
  }

  if (msg.type === 'GET_CHANNEL_PREVIEW') {
    getChannelPreview(msg.channel, msg.force === true).then(
      (result) => sendResponse(result),
      () => sendResponse({ ok: false, live: false })
    );
    return true;
  }

  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.enabled || changes.stats) updateBadge();
});

chrome.runtime.onInstalled.addListener((details) => {
  enqueue(async () => {
    if (details && details.reason === 'update') {
      try {
        await chrome.storage.local.remove(REMOVED_SETTINGS);
      } catch (err) {
        console.warn('[Twitch Points Collector] Не удалось удалить старые настройки:', err);
      }
    }
    await ensureDefaults();
  });
});
chrome.runtime.onStartup.addListener(() => {
  updateBadge();
});

// Сервис-воркер мог проснуться от любого события — гарантируем наличие настроек и актуальный значок.
enqueue(ensureDefaults);
