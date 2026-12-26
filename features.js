/**
 * Twitch Points Collector — аналитика трансляции.
 *
 * Дополняет content.js и не вмешивается в сбор бонусов:
 *  - рядом с официальным числом зрителей показывает число людей в чате;
 *  - в шапке чата показывает задержку трансляции и умеет её сокращать;
 *  - подсвечивает первые сообщения пользователей в чате;
 *  - поддерживает новогоднее оформление виджетов.
 */
(() => {
  'use strict';

  if (globalThis.__tpcFeaturesLoaded) return;
  globalThis.__tpcFeaturesLoaded = true;

  // ------------------------------------------------------------------ константы
  const CHANNEL_RE = /^[a-z0-9_]{2,40}$/;
  const RESERVED_PATHS = new Set([
    'directory', 'following', 'browse', 'search', 'downloads', 'settings',
    'subscriptions', 'inventory', 'drops', 'videos', 'wallet', 'turbo', 'prime',
    'popout', 'moderator', 'moderation', 'friends', 'messages', 'notifications',
    'bits', 'products', 'p', 'api', 'login', 'signup', 'jobs', 'security',
    'legal', 'store', 'rewards', 'embed', 'u', 'download', 'activate', 'messaging',
  ]);

  const CHATTERS_REFRESH_MS = 30000;
  const UI_TICK_MS = 1000;
  const COMMAND_EVENT = 'twitch-points-collector:cmd';

  const AUTO_MIN_LATENCY = 3;          // с этой задержки начинаем ускоряться
  const AUTO_MAX_LATENCY = 8;          // при такой задержке ускоряемся максимально
  const AUTO_MAX_RATE = 1.15;          // максимальная скорость догона
  const AUTO_HARD_SYNC_SEC = 25;       // очень большая задержка — прыгаем к live
  const AUTO_HARD_SYNC_COOLDOWN_MS = 30000;
  const AUTO_BLOCK_AFTER_USER_RATE_MS = 60000;
  const RATE_HOLD_ATTR = 'data-tpc-rate-hold';
  const RATE_HOLD_TTL_MS = 4000;

  // ------------------------------------------------------------------ состояние
  const state = {
    alive: true,
    viewersEnabled: true,
    latencyEnabled: true,
    latencyAuto: true,
    holidayEnabled: true,
    firstMessageEnabled: true,
    chatters: { channel: null, count: null, at: 0, loading: false, error: false },
    latency: { seconds: null, rate: 1, low: false, live: false },
    autoRate: null,
    lastAutoTick: 0,
    autoBlockedUntil: 0,
    autoSyncAt: 0,
    lastChannel: null,
    stylesReady: false,
    tickTimer: null,
    chattersTimer: null,
  };

  // ------------------------------------------------------------------ утилиты
  function isContextAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function getChannelLogin() {
    const first = (location.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
    if (!first || RESERVED_PATHS.has(first) || !CHANNEL_RE.test(first)) return null;
    return first;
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

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  // ------------------------------------------------------------------ стили
  function ensureStyles() {
    if (state.stylesReady && document.getElementById('tpc-feature-styles')) return;
    if (!document.head) return;

    const style = document.createElement('style');
    style.id = 'tpc-feature-styles';
    style.textContent = `
      #tpc-chatters {
        margin-left: 4px;
        font-weight: 600;
        color: #bf94ff;
        white-space: nowrap;
        cursor: pointer;
        transition: color 0.35s ease, text-shadow 0.35s ease;
      }
      #tpc-chatters:hover { text-decoration: underline; }
      #tpc-chatters[data-state="loading"],
      #tpc-chatters[data-state="error"] { color: #adadb8; font-weight: 500; }
      #tpc-chatters[hidden] { display: none !important; }
      #tpc-chatters.tpc-holiday {
        color: #ffd37a;
        text-shadow: 0 0 10px rgba(255, 211, 122, 0.4);
      }

      .stream-chat-header.tpc-latency-host { position: relative; }

      /* Виджет задержки не участвует в потоке шапки чата: он живёт в свободном
         промежутке между заголовком и кнопкой списка зрителей и не перекрывает их. */
      .tpc-latency-btn {
        position: absolute;
        top: 50%;
        right: 46px;
        transform: translateY(-50%);
        z-index: 1;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 26px;
        padding: 0 6px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        font: 600 11px/1.1 "Inter", "Segoe UI", Roboto, Arial, sans-serif;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        cursor: pointer;
        transition: color 0.35s ease, background 0.2s ease;
      }
      .tpc-latency-btn:hover { background: rgba(255, 255, 255, 0.08); }
      .tpc-latency-btn:focus-visible { outline: 2px solid #bf94ff; outline-offset: 1px; }
      .tpc-latency-btn[hidden] { display: none !important; }
      .tpc-latency-btn svg { display: block; flex: 0 0 auto; }
      .tpc-latency-btn rect { fill: #7c7c88; transition: fill 0.2s ease; }
      .tpc-latency-btn[data-quality="low"] rect { fill: #00f593; }
      .tpc-latency-btn[data-quality="moderate"] rect:nth-child(-n + 2) { fill: #ffb02e; }
      .tpc-latency-btn[data-quality="high"] rect:first-child { fill: #ff7a7a; }
      .tpc-latency-btn .tpc-col {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 1px;
      }
      .tpc-latency-btn .tpc-rate {
        display: block;
        font-size: 9px;
        line-height: 1;
        font-weight: 500;
        color: #adadb8;
        transition: color 0.35s ease;
      }
      .tpc-latency-btn .tpc-rate[hidden] { display: none; }
      .tpc-latency-btn.tpc-latency-compact .tpc-col { display: none; }
      .tpc-latency-btn.tpc-holiday { color: #ffe6a3; text-shadow: 0 0 10px rgba(255, 211, 122, 0.3); }

      html.tw-root--theme-light #tpc-chatters.tpc-holiday { color: #8a5a00; text-shadow: none; }
      html.tw-root--theme-light .tpc-latency-btn.tpc-holiday { color: #8a5a00; text-shadow: none; }
      html.tw-root--theme-light .tpc-latency-btn:hover { background: rgba(0, 0, 0, 0.06); }
      html.tw-root--theme-light .tpc-latency-btn rect { fill: #5c5c66; }
      html.tw-root--theme-light .tpc-latency-btn[data-quality="low"] rect { fill: #0a8f5b; }
      html.tw-root--theme-light .tpc-latency-btn[data-quality="moderate"] rect:nth-child(-n + 2) { fill: #c77700; }
      html.tw-root--theme-light .tpc-latency-btn[data-quality="high"] rect:first-child { fill: #d93636; }
      html.tw-root--theme-light .tpc-latency-btn .tpc-rate { color: #5c5c66; }

      /* Первые сообщения пользователей в чате. Строку помечает page.js
         атрибутом data-tpc-first-msg="1"; подсветка включается классом на <html>. */
      html.tpc-first-highlight .chat-line__message[data-tpc-first-msg="1"] {
        background: linear-gradient(
          90deg,
          rgba(191, 148, 255, 0.18) 0%,
          rgba(191, 148, 255, 0.07) 55%,
          rgba(191, 148, 255, 0.02) 100%
        );
        box-shadow: inset 3px 0 0 #bf94ff;
        transition: box-shadow 0.4s ease;
      }
      html.tpc-first-highlight .chat-line__message[data-tpc-first-msg="1"]::before {
        content: "✦ Первое сообщение";
        display: block;
        width: fit-content;
        margin: 0 0 3px;
        padding: 1px 7px;
        border-radius: 4px;
        background: rgba(191, 148, 255, 0.22);
        color: #e2d1ff;
        font: 700 10px/1.5 "Inter", "Segoe UI", Roboto, Arial, sans-serif;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        pointer-events: none;
        user-select: none;
        transition: background 0.4s ease, color 0.4s ease, text-shadow 0.4s ease;
      }
      html.tpc-first-highlight.tpc-holiday-ui .chat-line__message[data-tpc-first-msg="1"] {
        background: linear-gradient(
          90deg,
          rgba(255, 211, 122, 0.22) 0%,
          rgba(255, 211, 122, 0.08) 55%,
          rgba(255, 211, 122, 0.02) 100%
        );
        box-shadow: inset 3px 0 0 #ffd37a, 0 0 16px -8px rgba(255, 211, 122, 0.65);
      }
      html.tpc-first-highlight.tpc-holiday-ui .chat-line__message[data-tpc-first-msg="1"]::before {
        content: "❄ Первое сообщение";
        background: rgba(255, 211, 122, 0.22);
        color: #ffe6a3;
        text-shadow: 0 0 10px rgba(255, 211, 122, 0.45);
      }
      html.tw-root--theme-light.tpc-first-highlight .chat-line__message[data-tpc-first-msg="1"] {
        background: linear-gradient(
          90deg,
          rgba(145, 71, 255, 0.14) 0%,
          rgba(145, 71, 255, 0.06) 55%,
          rgba(145, 71, 255, 0.02) 100%
        );
        box-shadow: inset 3px 0 0 #9147ff;
      }
      html.tw-root--theme-light.tpc-first-highlight .chat-line__message[data-tpc-first-msg="1"]::before {
        background: rgba(145, 71, 255, 0.14);
        color: #5b21b6;
      }
      html.tw-root--theme-light.tpc-first-highlight.tpc-holiday-ui .chat-line__message[data-tpc-first-msg="1"] {
        background: linear-gradient(
          90deg,
          rgba(199, 119, 0, 0.16) 0%,
          rgba(199, 119, 0, 0.06) 55%,
          rgba(199, 119, 0, 0.02) 100%
        );
        box-shadow: inset 3px 0 0 #c77700;
      }
      html.tw-root--theme-light.tpc-first-highlight.tpc-holiday-ui .chat-line__message[data-tpc-first-msg="1"]::before {
        background: rgba(199, 119, 0, 0.16);
        color: #8a5a00;
      }
    `;
    document.head.append(style);
    state.stylesReady = true;
  }

  function applyFirstMessageUi() {
    const root = document.documentElement;
    if (!root) return;
    root.classList.toggle('tpc-first-highlight', state.firstMessageEnabled);
    root.classList.toggle('tpc-holiday-ui', state.holidayEnabled);
  }

  // ------------------------------------------------------------------ зрители чата
  function findViewerCountElement() {
    return (
      document.querySelector('strong[data-a-target="animated-channel-viewers-count"]') ||
      document.querySelector('[data-a-target="animated-channel-viewers-count"]') ||
      document.querySelector('div[data-a-target="channel-viewers-count"]') ||
      document.querySelector('.sunlight-live-indicator')
    );
  }

  function requestChatters(channel, force) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'GET_CHATTERS', channel, force: Boolean(force) },
          (response) => {
            if (chrome.runtime.lastError) {
              resolve(null);
              return;
            }
            resolve(response || null);
          }
        );
      } catch {
        resolve(null);
      }
    });
  }

  function renderChatters() {
    const el = document.getElementById('tpc-chatters');
    if (!el) return;

    if (!state.viewersEnabled) {
      el.hidden = true;
      return;
    }
    el.hidden = false;

    const { count, loading, error, at, channel } = state.chatters;

    if (count !== null && Number.isFinite(count)) {
      el.dataset.state = 'ok';
      setText(el, `(${formatNumber(count)})`);
      const time = at ? new Date(at).toLocaleTimeString('ru-RU') : '';
      el.title =
        `Реальных зрителей в чате${channel ? ' ' + channel : ''}: ${formatNumber(count)}\n` +
        (time ? `Обновлено: ${time}\n` : '') +
        'Клик — обновить счётчик.';
    } else if (loading) {
      el.dataset.state = 'loading';
      setText(el, '(…)');
      el.title = 'Считаем реальных зрителей чата…';
    } else if (error) {
      el.dataset.state = 'error';
      setText(el, '(—)');
      el.title = 'Не удалось получить число зрителей чата. Клик — повторить.';
    } else {
      el.dataset.state = 'loading';
      setText(el, '(…)');
      el.title = 'Считаем реальных зрителей чата…';
    }
  }

  async function refreshChatters(force = false) {
    const channel = getChannelLogin();
    if (!state.viewersEnabled || !channel || !isContextAlive()) return;
    if (state.chatters.loading) return;

    if (state.chatters.channel !== channel) {
      state.chatters = { channel, count: null, at: 0, loading: false, error: false };
    }
    state.chatters.loading = true;
    state.chatters.error = false;
    renderChatters();

    const response = await requestChatters(channel, force);

    if (!state.alive || getChannelLogin() !== channel) return;

    const count = response && Number.isFinite(response.count) ? response.count : null;
    state.chatters = {
      channel,
      count,
      at: count !== null && Number.isFinite(response.at) ? response.at : Date.now(),
      loading: false,
      error: count === null,
    };
    renderChatters();
  }

  function removeChattersWidget() {
    const el = document.getElementById('tpc-chatters');
    if (el) el.remove();
  }

  function ensureChattersWidget() {
    if (!state.viewersEnabled) {
      removeChattersWidget();
      return;
    }

    const target = findViewerCountElement();
    if (!target || !target.parentElement) {
      removeChattersWidget();
      return;
    }

    let el = document.getElementById('tpc-chatters');
    if (!el) {
      el = document.createElement('span');
      el.id = 'tpc-chatters';
      el.className = 'tpc-chatters';
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.addEventListener('click', () => refreshChatters(true));
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          refreshChatters(true);
        }
      });
    }

    el.classList.toggle('tpc-holiday', state.holidayEnabled);

    const inside = target.matches('div[data-a-target="channel-viewers-count"]');
    if (inside) {
      if (el.parentElement !== target) target.append(el);
    } else if (el.parentElement !== target.parentElement || el.previousElementSibling !== target) {
      target.insertAdjacentElement('afterend', el);
    }

    renderChatters();
  }

  // ------------------------------------------------------------------ задержка
  function readPageLatency() {
    const root = document.documentElement;
    if (!root) return { seconds: null, rate: null, low: false, live: false, bridge: false };

    const seconds = Number.parseFloat(root.getAttribute('data-tpc-latency') || '');
    const rate = Number.parseFloat(root.getAttribute('data-tpc-latency-rate') || '');
    return {
      seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
      rate: Number.isFinite(rate) && rate > 0 ? rate : null,
      low: root.getAttribute('data-tpc-latency-low') === '1',
      live: root.getAttribute('data-tpc-latency-live') === '1',
      bridge: root.hasAttribute('data-tpc-latency'),
    };
  }

  function measureLatency() {
    const page = readPageLatency();
    const video = document.querySelector('video');
    let { seconds, low, live } = page;
    let rate = page.rate;

    if (!Number.isFinite(rate)) {
      rate = video && Number.isFinite(video.playbackRate) ? video.playbackRate : 1;
    }

    if (seconds === null && video && !video.paused) {
      try {
        if (video.buffered.length > 0) {
          const fallback = video.buffered.end(video.buffered.length - 1) - video.currentTime;
          if (Number.isFinite(fallback) && fallback > 0.2 && fallback < 300) {
            seconds = fallback;
            // Без моста page.js доверяем буферу; с мостом статус live берём у него,
            // чтобы не показывать задержку на VOD и клипах.
            if (!page.bridge) live = true;
          }
        }
      } catch {
        /* буфер ещё не готов */
      }
    }

    return { seconds, rate, low, live };
  }

  function createLatencyButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'tpc-latency';
    btn.className = 'tpc-latency-btn';
    btn.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">' +
      '<rect x="1" y="8" width="3.3" height="6" rx="1.1"></rect>' +
      '<rect x="6.3" y="5" width="3.3" height="9" rx="1.1"></rect>' +
      '<rect x="11.6" y="2" width="3.3" height="12" rx="1.1"></rect>' +
      '</svg>' +
      '<span class="tpc-col">' +
      '<span class="tpc-latency-text">—</span>' +
      '<span class="tpc-rate" hidden></span>' +
      '</span>';

    btn.addEventListener('click', () => jumpToLive());
    return btn;
  }

  function updateLatencyWidget(btn = document.getElementById('tpc-latency')) {
    if (!btn) return;

    const info = state.latency;
    const visible = state.latencyEnabled && info.live && info.seconds !== null;
    btn.hidden = !visible;
    if (!visible) return;

    const seconds = info.seconds;
    const quality = seconds <= 3 ? 'low' : seconds < 6 ? 'moderate' : 'high';
    btn.dataset.quality = quality;

    setText(btn.querySelector('.tpc-latency-text'), `${formatSeconds(seconds)} с`);

    const rateEl = btn.querySelector('.tpc-rate');
    const rate = Number.isFinite(info.rate) && info.rate > 0 ? info.rate : 1;
    const showRate = Math.abs(rate - 1) >= 0.01;
    rateEl.hidden = !showRate;
    setText(rateEl, showRate ? `×${rate.toFixed(2).replace('.', ',')}` : '');

    const qualityText = quality === 'low' ? 'низкая' : quality === 'moderate' ? 'умеренная' : 'высокая';
    btn.title =
      `Задержка трансляции: ${seconds.toFixed(2).replace('.', ',')} с (${qualityText})\n` +
      (showRate ? `Скорость воспроизведения: ×${rate.toFixed(2)}\n` : '') +
      (info.low ? 'Режим низкой задержки включён\n' : '') +
      'Клик — перейти к прямой трансляции.';
    btn.setAttribute(
      'aria-label',
      `Задержка ${formatSeconds(seconds)} секунд. Перейти к прямой трансляции`
    );
  }

  function removeLatencyWidget() {
    const el = document.getElementById('tpc-latency');
    if (!el) return;
    if (el.parentElement) el.parentElement.classList.remove('tpc-latency-host');
    el.remove();
  }

  // Если шапка чата узкая или заголовок длинный, показываем только значок,
  // чтобы виджет не наезжал на заголовок и кнопку списка зрителей.
  function fitLatencyWidget(header, btn) {
    if (!header || !btn || btn.hidden) return;

    const title =
      header.querySelector('#chat-room-header-label') ||
      header.querySelector('[data-test-selector="chat-room-header-label"]');
    const viewerBtn = header.querySelector(
      'button[data-test-selector="chat-viewer-list"], [data-a-target="chat-viewer-list"]'
    );
    if (!title || !viewerBtn) {
      btn.classList.remove('tpc-latency-compact');
      return;
    }

    const available = viewerBtn.getBoundingClientRect().left - title.getBoundingClientRect().right;
    btn.classList.toggle('tpc-latency-compact', available < 66);
  }

  function ensureLatencyWidget() {
    if (!state.latencyEnabled) {
      removeLatencyWidget();
      return;
    }

    const header = document.querySelector('.stream-chat-header');
    if (!header) {
      removeLatencyWidget();
      return;
    }

    let btn = document.getElementById('tpc-latency');
    if (!btn) btn = createLatencyButton();
    if (btn.parentElement !== header) {
      if (btn.parentElement) btn.parentElement.classList.remove('tpc-latency-host');
      header.append(btn);
    }
    header.classList.add('tpc-latency-host');

    btn.classList.toggle('tpc-holiday', state.holidayEnabled);
    updateLatencyWidget(btn);
    fitLatencyWidget(header, btn);
  }

  function directSeek() {
    const video = document.querySelector('video');
    if (!video) return false;
    try {
      let edge = null;
      if (video.seekable.length > 0) edge = video.seekable.end(video.seekable.length - 1);
      else if (video.buffered.length > 0) edge = video.buffered.end(video.buffered.length - 1);
      if (Number.isFinite(edge)) {
        video.currentTime = Math.max(0, edge - 0.2);
        return true;
      }
    } catch {
      /* видео недоступно */
    }
    return false;
  }

  function jumpToLive() {
    const root = document.documentElement;
    try {
      root.setAttribute('data-tpc-cmd', 'jump');
      document.dispatchEvent(new Event(COMMAND_EVENT));
    } catch {
      /* страница ещё не готова */
    }

    // Если мост page.js недоступен — перематываем видео напрямую.
    setTimeout(() => {
      if (!state.alive) return;
      if (root.getAttribute('data-tpc-cmd') === 'jump') {
        root.removeAttribute('data-tpc-cmd');
        directSeek();
      }
    }, 400);

    resetAutoRate();
    state.autoSyncAt = Date.now();
  }

  // Продлеваем удержание скорости в page.js: пока атрибут свежий, плеер Twitch
  // не может менять playbackRate. Если расширение выключится, атрибут истечёт
  // и page.js сам вернёт скорость 1.
  function holdAutoRate() {
    try {
      document.documentElement.setAttribute(RATE_HOLD_ATTR, String(Date.now() + RATE_HOLD_TTL_MS));
    } catch {
      /* страница ещё не готова */
    }
  }

  function releaseAutoRate() {
    try {
      document.documentElement.removeAttribute(RATE_HOLD_ATTR);
    } catch {
      /* страница ещё не готова */
    }
  }

  function setVideoRate(video, rate) {
    try {
      // Флаг разрешает смену скорости, даже если вызов попадёт в патч page.js.
      video.__tpcAllowRateChange = true;
      try {
        video.playbackRate = rate;
      } finally {
        video.__tpcAllowRateChange = false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function resetAutoRate() {
    releaseAutoRate();
    if (state.autoRate === null) return;
    const video = document.querySelector('video');
    if (video) setVideoRate(video, 1);
    state.autoRate = null;
  }

  function applyAutoLatency(video, seconds) {
    if (!state.latencyEnabled || !state.latencyAuto) return;

    const now = Date.now();
    const tickGap = now - state.lastAutoTick;
    state.lastAutoTick = now;

    if (now < state.autoBlockedUntil) return;

    const actual = video.playbackRate;

    // Пользователь сам выставил скорость — не мешаем ему минуту.
    // После долгой паузы (вкладка спала) не считаем изменение скорости ручным.
    if (
      state.autoRate !== null &&
      tickGap < 2500 &&
      Math.abs(actual - state.autoRate) > 0.02 &&
      Math.abs(actual - 1) > 0.02
    ) {
      state.autoBlockedUntil = now + AUTO_BLOCK_AFTER_USER_RATE_MS;
      state.autoRate = null;
      releaseAutoRate();
      return;
    }

    // Совсем большая задержка (например, вкладка спала) — один прыжок к live.
    if (
      seconds > AUTO_HARD_SYNC_SEC &&
      now - state.autoSyncAt > AUTO_HARD_SYNC_COOLDOWN_MS
    ) {
      jumpToLive();
      return;
    }

    let target = 1;
    if (seconds > AUTO_MIN_LATENCY) {
      const ratio = Math.min(
        1,
        (seconds - AUTO_MIN_LATENCY) / (AUTO_MAX_LATENCY - AUTO_MIN_LATENCY)
      );
      target = Math.round((1 + (AUTO_MAX_RATE - 1) * ratio) * 100) / 100;
    }

    if (target > 1) {
      holdAutoRate();
      if (Math.abs(actual - target) > 0.005 && !setVideoRate(video, target)) return;
      state.autoRate = target;
    } else {
      releaseAutoRate();
      if (Math.abs(actual - 1) > 0.005 && !setVideoRate(video, 1)) return;
      state.autoRate = null;
    }
  }

  // ------------------------------------------------------------------ общий тик
  function uiTick() {
    if (!state.alive) return;
    if (!isContextAlive()) {
      shutdown();
      return;
    }

    ensureStyles();
    applyFirstMessageUi();

    const channel = getChannelLogin();
    if (channel !== state.lastChannel) {
      state.lastChannel = channel;
      state.chatters = { channel, count: null, at: 0, loading: false, error: false };
      resetAutoRate();
      state.autoBlockedUntil = 0;
      if (channel && state.viewersEnabled) refreshChatters();
    }

    ensureChattersWidget();
    ensureLatencyWidget();

    const info = measureLatency();
    // Задержка имеет смысл только на странице канала (не на VOD, клипах и т.п.).
    if (!channel) {
      info.seconds = null;
      info.live = false;
    }
    state.latency = info;

    const video = document.querySelector('video');
    if (
      state.latencyEnabled &&
      info.live &&
      info.seconds !== null &&
      video &&
      !video.paused
    ) {
      applyAutoLatency(video, info.seconds);
      if (Number.isFinite(video.playbackRate)) state.latency.rate = video.playbackRate;
    }

    updateLatencyWidget();
  }

  function shutdown() {
    if (!state.alive) return;
    state.alive = false;
    resetAutoRate();
    if (state.tickTimer) clearInterval(state.tickTimer);
    state.tickTimer = null;
    if (state.chattersTimer) clearInterval(state.chattersTimer);
    state.chattersTimer = null;
    removeChattersWidget();
    removeLatencyWidget();
    const root = document.documentElement;
    if (root) root.classList.remove('tpc-first-highlight', 'tpc-holiday-ui');
  }

  // ------------------------------------------------------------------ настройки и запуск
  function applySettings(stored) {
    const prevViewersEnabled = state.viewersEnabled;

    state.viewersEnabled = stored.viewersEnabled !== false;
    state.latencyEnabled = stored.latencyEnabled !== false;
    state.latencyAuto = stored.latencyAuto !== false;
    state.holidayEnabled = stored.holidayEnabled !== false;
    state.firstMessageEnabled = stored.firstMessageEnabled !== false;
    applyFirstMessageUi();

    if (!state.viewersEnabled) {
      removeChattersWidget();
    } else if (!prevViewersEnabled) {
      refreshChatters();
    }

    if (!state.latencyEnabled) {
      resetAutoRate();
      removeLatencyWidget();
    }
    if (!state.latencyAuto) resetAutoRate();

    const chattersEl = document.getElementById('tpc-chatters');
    if (chattersEl) chattersEl.classList.toggle('tpc-holiday', state.holidayEnabled);
    const latencyEl = document.getElementById('tpc-latency');
    if (latencyEl) latencyEl.classList.toggle('tpc-holiday', state.holidayEnabled);
  }

  function init() {
    ensureStyles();

    try {
      chrome.storage.local.get(
        {
          viewersEnabled: true,
          latencyEnabled: true,
          latencyAuto: true,
          holidayEnabled: true,
          firstMessageEnabled: true,
        },
        (stored) => {
          if (!state.alive) return;
          applySettings(stored || {});
        }
      );

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !state.alive) return;
        const next = {
          viewersEnabled: changes.viewersEnabled
            ? changes.viewersEnabled.newValue !== false
            : state.viewersEnabled,
          latencyEnabled: changes.latencyEnabled
            ? changes.latencyEnabled.newValue !== false
            : state.latencyEnabled,
          latencyAuto: changes.latencyAuto
            ? changes.latencyAuto.newValue !== false
            : state.latencyAuto,
          holidayEnabled: changes.holidayEnabled
            ? changes.holidayEnabled.newValue !== false
            : state.holidayEnabled,
          firstMessageEnabled: changes.firstMessageEnabled
            ? changes.firstMessageEnabled.newValue !== false
            : state.firstMessageEnabled,
        };
        if (
          next.viewersEnabled === state.viewersEnabled &&
          next.latencyEnabled === state.latencyEnabled &&
          next.latencyAuto === state.latencyAuto &&
          next.holidayEnabled === state.holidayEnabled &&
          next.firstMessageEnabled === state.firstMessageEnabled
        ) {
          return;
        }
        applySettings(next);
      });

      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'GET_FEATURES') return undefined;
        sendResponse({
          ok: true,
          channel: getChannelLogin(),
          settings: {
            viewersEnabled: state.viewersEnabled,
            latencyEnabled: state.latencyEnabled,
            latencyAuto: state.latencyAuto,
            holidayEnabled: state.holidayEnabled,
            firstMessageEnabled: state.firstMessageEnabled,
          },
          chatters: { ...state.chatters },
          latency: { ...state.latency },
        });
        return undefined;
      });
    } catch {
      shutdown();
      return;
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        uiTick();
        if (state.viewersEnabled) refreshChatters();
      }
    });
    window.addEventListener('pageshow', () => {
      uiTick();
      if (state.viewersEnabled) refreshChatters();
    });

    state.tickTimer = setInterval(uiTick, UI_TICK_MS);
    state.chattersTimer = setInterval(() => {
      if (state.alive && !document.hidden && state.viewersEnabled) refreshChatters();
    }, CHATTERS_REFRESH_MS);

    uiTick();
  }

  init();
})();
