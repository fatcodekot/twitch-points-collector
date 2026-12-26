'use strict';

const DEFAULT_STATS = { total: 0, todayDate: '', todayCount: 0, byChannel: {}, log: [] };
const LOG_VISIBLE = 8;

const RESERVED_PATHS = new Set([
  'directory', 'following', 'browse', 'search', 'downloads', 'settings',
  'subscriptions', 'inventory', 'drops', 'videos', 'wallet', 'turbo', 'prime',
  'popout', 'moderator', 'moderation', 'friends', 'messages', 'notifications',
  'bits', 'products', 'p', 'api', 'login', 'signup', 'jobs', 'security',
  'legal', 'store', 'rewards', 'embed', 'u', 'download', 'activate', 'messaging',
]);
const CHANNEL_RE = /^[a-z0-9_]{2,40}$/;

const els = {
  enabled: document.getElementById('enabled'),
  toggleState: document.getElementById('toggleState'),
  statusCard: document.getElementById('statusCard'),
  statusTitle: document.getElementById('statusTitle'),
  statusSub: document.getElementById('statusSub'),
  statToday: document.getElementById('statToday'),
  statTotal: document.getElementById('statTotal'),
  statChannels: document.getElementById('statChannels'),
  log: document.getElementById('log'),
  logEmpty: document.getElementById('logEmpty'),
  channelList: document.getElementById('channelList'),
  channelEmpty: document.getElementById('channelEmpty'),
  lastClaim: document.getElementById('lastClaim'),
  heroLastBonus: document.getElementById('heroLastBonus'),
  heroLastClaim: document.getElementById('heroLastClaim'),
  version: document.getElementById('version'),
  viewersEnabled: document.getElementById('viewersEnabled'),
  latencyEnabled: document.getElementById('latencyEnabled'),
  latencyAuto: document.getElementById('latencyAuto'),
  latencyAutoRow: document.getElementById('latencyAutoRow'),
  holidayEnabled: document.getElementById('holidayEnabled'),
  firstMessageEnabled: document.getElementById('firstMessageEnabled'),
  previewEnabled: document.getElementById('previewEnabled'),
  holidayBanner: document.getElementById('holidayBanner'),
  holidayQuickBtn: document.getElementById('holidayQuickBtn'),
  snowToggle: document.getElementById('snowToggle'),
  settingsBtn: document.getElementById('settingsBtn'),
  settingsSection: document.getElementById('settingsSection'),
  liveMetrics: document.getElementById('liveMetrics'),
  metricChatters: document.getElementById('metricChatters'),
  metricLatency: document.getElementById('metricLatency'),
  snow: document.getElementById('snow'),
};

const prefersReducedMotion =
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let currentEnabled = true;
let snowEnabled = true;
let activeTab = null;
let activeInfo = { isTwitch: false, channel: null };
let tabStatus = null;
let featureStatus = null;
let lastStats = normalizeStats(null);

const flags = {
  viewersEnabled: true,
  latencyEnabled: true,
  latencyAuto: true,
  holidayEnabled: true,
  firstMessageEnabled: true,
  previewEnabled: true,
};

// ------------------------------------------------------------------ утилиты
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
      ? src.byChannel
      : {};
  const log = Array.isArray(src.log)
    ? src.log.filter((e) => e && typeof e.channel === 'string' && Number.isFinite(e.at))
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

function channelFromUrl(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return { isTwitch: false, channel: null };
    const first = (u.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
    const channel = first && !RESERVED_PATHS.has(first) && CHANNEL_RE.test(first) ? first : null;
    return { isTwitch: true, channel };
  } catch {
    return { isTwitch: false, channel: null };
  }
}

function formatNumber(value) {
  try {
    return Number(value).toLocaleString('ru-RU');
  } catch {
    return String(value);
  }
}

function formatSeconds(value) {
  return Number(value).toFixed(1).replace('.', ',');
}

function timeAgo(ts) {
  const sec = Math.floor(Math.max(0, Date.now() - ts) / 1000);
  if (sec < 20) return 'только что';
  if (sec < 60) return `${sec} сек назад`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} мин назад`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} ч назад`;
  return new Date(ts).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function saveFlag(key, value) {
  try {
    await chrome.storage.local.set({ [key]: value });
  } catch (err) {
    console.warn('[Twitch Points Collector] Не удалось сохранить настройку:', err);
  }
}

// ------------------------------------------------------------------ новогоднее оформление
function applySnow() {
  const on = snowEnabled;
  document.body.classList.toggle('snow-off', !on);
  if (els.snow) els.snow.hidden = !on;
  if (els.snowToggle) {
    els.snowToggle.textContent = on ? 'Снег: Вкл' : 'Снег: Выкл';
    els.snowToggle.setAttribute('aria-pressed', String(on));
  }
}

function applyHoliday(enabled) {
  flags.holidayEnabled = enabled;
  document.body.classList.toggle('holiday', enabled);
  if (els.holidayBanner) els.holidayBanner.hidden = !enabled;
  if (els.holidayEnabled) els.holidayEnabled.checked = enabled;
  if (els.holidayQuickBtn) els.holidayQuickBtn.setAttribute('aria-pressed', String(enabled));
}

function renderToggleState() {
  if (!els.toggleState) return;
  els.toggleState.textContent = currentEnabled
    ? 'Включён · собирает каждые 15 мин'
    : 'Выключен · бонусы не собираются';
}

// ------------------------------------------------------------------ настройки
function updateLatencyAutoAvailability() {
  const enabled = flags.latencyEnabled;
  if (els.latencyAuto) els.latencyAuto.disabled = !enabled;
  if (els.latencyAutoRow) els.latencyAutoRow.classList.toggle('disabled', !enabled);
}

function applyFlags(stored) {
  flags.viewersEnabled = stored.viewersEnabled !== false;
  flags.latencyEnabled = stored.latencyEnabled !== false;
  flags.latencyAuto = stored.latencyAuto !== false;
  flags.holidayEnabled = stored.holidayEnabled !== false;
  flags.firstMessageEnabled = stored.firstMessageEnabled !== false;
  flags.previewEnabled = stored.previewEnabled !== false;

  if (els.viewersEnabled) els.viewersEnabled.checked = flags.viewersEnabled;
  if (els.latencyEnabled) els.latencyEnabled.checked = flags.latencyEnabled;
  if (els.latencyAuto) els.latencyAuto.checked = flags.latencyAuto;
  if (els.holidayEnabled) els.holidayEnabled.checked = flags.holidayEnabled;
  if (els.firstMessageEnabled) els.firstMessageEnabled.checked = flags.firstMessageEnabled;
  if (els.previewEnabled) els.previewEnabled.checked = flags.previewEnabled;

  updateLatencyAutoAvailability();
  applyHoliday(flags.holidayEnabled);
  renderMetrics();
}

// ------------------------------------------------------------------ метрики
function renderMetrics() {
  if (!els.liveMetrics) return;

  const onChannel = activeInfo.isTwitch && Boolean(activeInfo.channel);
  const show = onChannel && (flags.viewersEnabled || flags.latencyEnabled);
  els.liveMetrics.hidden = !show;
  if (!show) return;

  const features = featureStatus && featureStatus.ok ? featureStatus : null;
  const featureChannel = features && features.channel ? features.channel : null;
  const channelMatches = !featureChannel || featureChannel === activeInfo.channel;

  // Реальные зрители чата
  let chattersText = '—';
  let chattersTitle = 'Нет данных. Обновите вкладку Twitch (F5).';
  if (!flags.viewersEnabled) {
    chattersText = 'выкл.';
    chattersTitle = 'Показ реальных зрителей выключен.';
  } else if (features && channelMatches) {
    const data = features.chatters;
    if (data && Number.isFinite(data.count)) {
      chattersText = formatNumber(data.count);
      chattersTitle = `Реальных зрителей в чате: ${chattersText}`;
      if (data.at) {
        chattersTitle += `\nОбновлено: ${new Date(data.at).toLocaleTimeString('ru-RU')}`;
      }
    } else if (data && data.loading) {
      chattersTitle = 'Считаем реальных зрителей чата…';
    } else if (data && data.error) {
      chattersTitle = 'Не удалось получить данные. Кликните по числу на странице Twitch, чтобы повторить.';
    }
  }
  els.metricChatters.textContent = chattersText;
  els.metricChatters.title = chattersTitle;
  els.metricChatters.dataset.state =
    chattersText === '—' || chattersText === 'выкл.' ? 'muted' : 'ok';

  // Задержка трансляции
  let latencyText = '—';
  let quality = '';
  let latencyTitle = 'Нет данных. Обновите вкладку Twitch (F5).';
  if (!flags.latencyEnabled) {
    latencyText = 'выкл.';
    latencyTitle = 'Показ задержки выключен.';
  } else if (features && channelMatches) {
    const data = features.latency;
    if (data && data.live && Number.isFinite(data.seconds)) {
      latencyText = `${formatSeconds(data.seconds)} с`;
      quality = data.seconds <= 3 ? 'low' : data.seconds < 6 ? 'moderate' : 'high';
      latencyTitle =
        `Задержка трансляции: ${data.seconds.toFixed(2).replace('.', ',')} с` +
        (data.low ? '\nРежим низкой задержки включён' : '');
    } else if (data && !data.live) {
      latencyTitle = 'Трансляция не идёт или плеер ещё не готов.';
    }
  }
  els.metricLatency.textContent = latencyText;
  els.metricLatency.title = latencyTitle;
  if (quality) els.metricLatency.dataset.quality = quality;
  else delete els.metricLatency.dataset.quality;
}

async function refreshFeatures() {
  if (!activeTab || !activeInfo.isTwitch || !activeInfo.channel) {
    featureStatus = null;
    renderMetrics();
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(activeTab.id, { type: 'GET_FEATURES' });
    featureStatus = response && response.ok ? response : null;
  } catch {
    featureStatus = null;
  }
  renderMetrics();
}

// ------------------------------------------------------------------ отрисовка статистики
function renderChannels(stats) {
  if (!els.channelList || !els.channelEmpty) return;
  const src =
    stats && stats.byChannel && typeof stats.byChannel === 'object' ? stats.byChannel : {};
  const current = activeInfo.isTwitch && activeInfo.channel ? activeInfo.channel : null;

  const entries = [];
  for (const [channel, raw] of Object.entries(src)) {
    const count = Math.floor(Number(raw) || 0);
    if (count > 0) entries.push({ channel, count });
  }
  entries.sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel));

  // Текущий канал всегда наверху — даже если на нём ещё ничего не собрано.
  if (current) {
    const index = entries.findIndex((entry) => entry.channel === current);
    const own = index >= 0 ? entries.splice(index, 1)[0] : { channel: current, count: 0 };
    entries.unshift(own);
  }

  const max = entries.reduce((top, entry) => Math.max(top, entry.count), 0);
  els.channelList.textContent = '';

  for (const entry of entries) {
    const isCurrent = entry.channel === current;
    const countText = formatNumber(entry.count);

    const li = document.createElement('li');
    li.className = isCurrent ? 'channel-item is-current' : 'channel-item';

    const head = document.createElement('div');
    head.className = 'channel-head';

    const link = document.createElement('a');
    link.className = 'channel-name';
    link.href = `https://www.twitch.tv/${encodeURIComponent(entry.channel)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = `Открыть канал ${entry.channel}`;

    const name = document.createElement('span');
    name.className = 'channel-name-text';
    name.textContent = entry.channel;
    link.append(name);
    head.append(link);

    if (isCurrent) {
      const badge = document.createElement('span');
      badge.className = 'channel-now';
      badge.textContent = 'сейчас';
      head.append(badge);
    }

    const count = document.createElement('span');
    count.className = 'channel-count';
    count.textContent = countText;
    count.title =
      entry.count > 0
        ? `Собрано бонусов на канале ${entry.channel}: ${countText}`
        : 'На этом канале пока ничего не собрано';
    head.append(count);

    const bar = document.createElement('div');
    bar.className = 'channel-bar';
    bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    const share = max > 0 ? Math.round((entry.count / max) * 100) : 0;
    fill.style.width = `${entry.count > 0 ? Math.max(6, share) : 0}%`;
    bar.append(fill);

    li.append(head, bar);
    els.channelList.append(li);
  }

  els.channelList.hidden = entries.length === 0;
  els.channelEmpty.hidden = entries.length > 0;
}

function renderStats(stats) {
  lastStats = stats;

  const today = stats.todayDate === todayKey() ? stats.todayCount : 0;
  els.statToday.textContent = String(today);
  els.statTotal.textContent = String(stats.total);
  els.statChannels.textContent = String(Object.keys(stats.byChannel).length);

  els.log.textContent = '';
  const items = stats.log.slice(0, LOG_VISIBLE);
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'log-item';

    const link = document.createElement('a');
    link.className = 'log-channel';
    link.href = `https://www.twitch.tv/${encodeURIComponent(item.channel)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.channel;

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = timeAgo(item.at);
    time.title = new Date(item.at).toLocaleString('ru-RU');

    li.append(link, time);
    els.log.append(li);
  }
  els.log.hidden = items.length === 0;
  els.logEmpty.hidden = items.length > 0;

  if (stats.log.length > 0) {
    const last = stats.log[0];
    const ago = timeAgo(last.at);
    const fullTime = new Date(last.at).toLocaleString('ru-RU');
    els.lastClaim.textContent = `Последний бонус: ${last.channel} · ${ago}`;
    els.lastClaim.title = fullTime;

    if (els.heroLastClaim) {
      els.heroLastClaim.textContent = '';
      const channel = document.createElement('b');
      channel.textContent = last.channel;
      els.heroLastClaim.append('Последний бонус: ', channel, ` · ${ago}`);
    }
    if (els.heroLastBonus) {
      els.heroLastBonus.classList.remove('is-empty');
      els.heroLastBonus.title = fullTime;
    }
  } else {
    els.lastClaim.textContent = 'Последний бонус: —';
    els.lastClaim.removeAttribute('title');
    if (els.heroLastClaim) els.heroLastClaim.textContent = 'Последний бонус: —';
    if (els.heroLastBonus) {
      els.heroLastBonus.classList.add('is-empty');
      els.heroLastBonus.removeAttribute('title');
    }
  }

  renderChannels(stats);
}

function setStatus(stateName, title, sub) {
  els.statusCard.dataset.state = stateName;
  els.statusTitle.textContent = title;
  els.statusSub.textContent = sub || '';
  els.statusSub.hidden = !sub;
}

function renderStatus() {
  if (!activeInfo.isTwitch) {
    setStatus(
      'idle',
      'Откройте канал на Twitch',
      'Расширение само заберёт бонус, когда он появится.'
    );
    return;
  }

  if (!activeInfo.channel) {
    setStatus(
      'idle',
      'Здесь нет баллов канала',
      'Зайдите на страницу любого стримера — там расширение уже работает.'
    );
    return;
  }

  const channel = (tabStatus && tabStatus.channel) || activeInfo.channel;
  const title = `Канал ${channel}`;

  if (!tabStatus) {
    setStatus(
      'warn',
      title,
      'Обновите вкладку (F5): расширение ещё не загрузилось на этой странице.'
    );
    return;
  }

  if (!currentEnabled) {
    setStatus('off', title, 'Автосбор выключен — включите переключатель выше.');
    return;
  }

  if (tabStatus.pending) {
    setStatus('bonus', title, 'Бонус найден — забираем…');
    return;
  }

  if (tabStatus.hasBonus) {
    setStatus('bonus', title, 'Бонус доступен — забираем…');
    return;
  }

  setStatus('ok', title, 'Следим за бонусами. Можно свернуть окно — бонус заберётся сам.');
}

// ------------------------------------------------------------------ данные вкладки
async function refreshTabStatus() {
  if (!activeTab || !activeInfo.isTwitch || !activeInfo.channel) {
    tabStatus = null;
    renderStatus();
    return;
  }
  try {
    tabStatus = (await chrome.tabs.sendMessage(activeTab.id, { type: 'GET_STATUS' })) || null;
  } catch {
    tabStatus = null;
  }
  renderStatus();
}

// ------------------------------------------------------------------ запуск
async function init() {
  if (els.version) {
    try {
      els.version.textContent = `v${chrome.runtime.getManifest().version}`;
    } catch {
      /* панель могла открыться без доступа к манифесту */
    }
  }

  const stored = await chrome.storage.local.get({
    enabled: true,
    stats: DEFAULT_STATS,
    viewersEnabled: true,
    latencyEnabled: true,
    latencyAuto: true,
    holidayEnabled: true,
    firstMessageEnabled: true,
    previewEnabled: true,
    snowEnabled: true,
  });

  currentEnabled = stored.enabled !== false;
  els.enabled.checked = currentEnabled;
  renderToggleState();
  snowEnabled = stored.snowEnabled !== false;
  applySnow();
  renderStats(normalizeStats(stored.stats));

  applyFlags(stored);

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs && tabs[0] ? tabs[0] : null;
  activeInfo = channelFromUrl(activeTab && activeTab.url);
  renderChannels(lastStats);
  tabStatus = null;
  featureStatus = null;
  renderStatus();
  renderMetrics();
  await refreshTabStatus();
  await refreshFeatures();

  els.enabled.addEventListener('change', async () => {
    currentEnabled = els.enabled.checked;
    renderToggleState();
    renderStatus();
    await saveFlag('enabled', currentEnabled);
    setTimeout(refreshTabStatus, 150);
  });

  els.viewersEnabled.addEventListener('change', async () => {
    flags.viewersEnabled = els.viewersEnabled.checked;
    renderMetrics();
    await saveFlag('viewersEnabled', flags.viewersEnabled);
    setTimeout(refreshFeatures, 150);
  });

  els.latencyEnabled.addEventListener('change', async () => {
    flags.latencyEnabled = els.latencyEnabled.checked;
    updateLatencyAutoAvailability();
    renderMetrics();
    await saveFlag('latencyEnabled', flags.latencyEnabled);
    setTimeout(refreshFeatures, 150);
  });

  els.latencyAuto.addEventListener('change', async () => {
    flags.latencyAuto = els.latencyAuto.checked;
    await saveFlag('latencyAuto', flags.latencyAuto);
  });

  els.holidayEnabled.addEventListener('change', async () => {
    applyHoliday(els.holidayEnabled.checked);
    await saveFlag('holidayEnabled', flags.holidayEnabled);
  });

  els.firstMessageEnabled.addEventListener('change', async () => {
    flags.firstMessageEnabled = els.firstMessageEnabled.checked;
    await saveFlag('firstMessageEnabled', flags.firstMessageEnabled);
    setTimeout(refreshFeatures, 150);
  });

  els.previewEnabled.addEventListener('change', async () => {
    flags.previewEnabled = els.previewEnabled.checked;
    await saveFlag('previewEnabled', flags.previewEnabled);
  });

  // Быстрый переход к настройкам из шапки.
  if (els.settingsBtn && els.settingsSection) {
    els.settingsBtn.addEventListener('click', () => {
      els.settingsSection.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    });
  }

  // Снежинка в шапке — быстрый переключатель новогодней темы.
  if (els.holidayQuickBtn) {
    els.holidayQuickBtn.addEventListener('click', async () => {
      applyHoliday(!flags.holidayEnabled);
      await saveFlag('holidayEnabled', flags.holidayEnabled);
      setTimeout(refreshFeatures, 150);
    });
  }

  // Кнопка «Снег: Вкл/Выкл» в новогодней ленте.
  if (els.snowToggle) {
    els.snowToggle.addEventListener('click', async () => {
      snowEnabled = !snowEnabled;
      applySnow();
      await saveFlag('snowEnabled', snowEnabled);
    });
  }

  // Клик по «i» не должен переключать тумблер строки (строка — это label).
  document.querySelectorAll('.info-wrap').forEach((wrap) => {
    wrap.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      wrap.focus();
    });
    wrap.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') wrap.blur();
    });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    if (changes.enabled) {
      currentEnabled = changes.enabled.newValue !== false;
      els.enabled.checked = currentEnabled;
      renderToggleState();
      renderStatus();
    }
    if (changes.snowEnabled) {
      snowEnabled = changes.snowEnabled.newValue !== false;
      applySnow();
    }

    let flagsChanged = false;
    if (changes.viewersEnabled) {
      flags.viewersEnabled = changes.viewersEnabled.newValue !== false;
      els.viewersEnabled.checked = flags.viewersEnabled;
      flagsChanged = true;
    }
    if (changes.latencyEnabled) {
      flags.latencyEnabled = changes.latencyEnabled.newValue !== false;
      els.latencyEnabled.checked = flags.latencyEnabled;
      flagsChanged = true;
    }
    if (changes.latencyAuto) {
      flags.latencyAuto = changes.latencyAuto.newValue !== false;
      els.latencyAuto.checked = flags.latencyAuto;
      flagsChanged = true;
    }
    if (changes.holidayEnabled) {
      const enabled = changes.holidayEnabled.newValue !== false;
      els.holidayEnabled.checked = enabled;
      if (enabled !== flags.holidayEnabled) applyHoliday(enabled);
      flagsChanged = true;
    }
    if (changes.firstMessageEnabled) {
      flags.firstMessageEnabled = changes.firstMessageEnabled.newValue !== false;
      els.firstMessageEnabled.checked = flags.firstMessageEnabled;
      flagsChanged = true;
    }
    if (changes.previewEnabled) {
      flags.previewEnabled = changes.previewEnabled.newValue !== false;
      els.previewEnabled.checked = flags.previewEnabled;
    }
    if (flagsChanged) {
      updateLatencyAutoAvailability();
      renderMetrics();
      refreshFeatures();
    }

    if (changes.stats) {
      renderStats(normalizeStats(changes.stats.newValue));
      refreshTabStatus();
    }
  });

  // Пока попап открыт — обновляем статус, метрики и относительное время.
  setInterval(() => {
    refreshTabStatus();
    refreshFeatures();
  }, 1500);
  setInterval(() => renderStats(lastStats), 15000);
}

init().catch((err) => {
  console.error('[Twitch Points Collector] Ошибка инициализации попапа:', err);
  setStatus(
    'warn',
    'Не удалось загрузить состояние',
    'Попробуйте закрыть и снова открыть окно расширения.'
  );
});
