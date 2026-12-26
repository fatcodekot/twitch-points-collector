/**
 * Twitch Points Collector — content script.
 *
 * Работает на всех страницах twitch.tv: следит за появлением кнопки-сундука
 * с бонусными баллами канала и автоматически забирает бонус.
 */
(() => {
  'use strict';

  if (globalThis.__twitchPointsCollectorLoaded) return;
  globalThis.__twitchPointsCollectorLoaded = true;

  // ------------------------------------------------------------------ настройки
  const CHECK_THROTTLE_MS = 250;   // склейка пачек изменений DOM
  const POLL_INTERVAL_MS = 4000;   // резервная проверка по таймеру
  const CLICK_DELAY_MIN_MS = 700;  // случайная задержка перед кликом
  const CLICK_DELAY_MAX_MS = 2200;
  const RETRY_AFTER_MS = 20000;    // повторная попытка, если сундук не исчез после клика

  // aria-label кнопки получения бонуса в разных языках интерфейса Twitch.
  const CLAIM_LABEL_RE = new RegExp(
    [
      'claim bonus', 'reclamar', 'reivindicar', 'bonificaci', 'bonus', 'bono',
      'r[eé]cup[eé]rer', 'r[eé]cup', 'resgatar', 'resgate', 'abholen', 'einl[oö]sen',
      'belohnung', 'riscatt', 'odbierz', 'получить', 'забрать', 'бонус', 'приз',
      '[oö]d[uü]l', 'talep', 'kazan', '獲得', '受け取', '受けとる', '받기', '획득',
      '领取', '領取',
    ].join('|'),
    'i'
  );

  // Обычная кнопка баланса баллов (не бонус) — её нажимать не нужно.
  const PLAIN_POINTS_LABEL_RE =
    /channel points|баллы канала|очки канала|punten|points|puntos|pontos|punkte|punti|punkt[oó]w|puan/i;

  // Первый сегмент пути, который не является именем канала.
  const RESERVED_PATHS = new Set([
    'directory', 'following', 'browse', 'search', 'downloads', 'settings',
    'subscriptions', 'inventory', 'drops', 'videos', 'wallet', 'turbo', 'prime',
    'popout', 'moderator', 'moderation', 'friends', 'messages', 'notifications',
    'bits', 'products', 'p', 'api', 'login', 'signup', 'jobs', 'security',
    'legal', 'store', 'rewards', 'embed', 'u', 'download', 'activate', 'messaging',
  ]);

  const CHANNEL_RE = /^[a-z0-9_]{2,40}$/;

  // ------------------------------------------------------------------ состояние
  const state = {
    enabled: true,
    pending: false,
    pendingTimer: null,
    throttleTimer: null,
    pollTimer: null,
    observer: null,
    alive: true,
    clickedAt: new WeakMap(), // кнопка -> время последнего клика
    lastClaim: null,          // { channel, at }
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

  // ------------------------------------------------------------------ поиск кнопки
  function isUsable(btn) {
    if (!btn || !btn.isConnected) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (typeof btn.getClientRects === 'function' && btn.getClientRects().length === 0) return false;
    return true;
  }

  function findClaimButton() {
    // 1. Значок сундука — не зависит от языка интерфейса.
    const icon = document.querySelector('.claimable-bonus__icon');
    if (icon) {
      const btn = icon.closest('button') || icon;
      if (isUsable(btn)) return btn;
    }

    // 2. Кнопка с подписью «забрать бонус» внутри блока баллов канала.
    const summaries = document.querySelectorAll(
      '[data-test-selector="community-points-summary"], .community-points-summary'
    );
    for (const summary of summaries) {
      for (const btn of summary.querySelectorAll('button[aria-label]')) {
        const label = btn.getAttribute('aria-label') || '';
        if (CLAIM_LABEL_RE.test(label) && isUsable(btn)) return btn;
      }
    }

    // 3. Запасной вариант: второй элемент в блоке баллов появляется только вместе с бонусом.
    //    Обычную кнопку баланса баллов пропускаем.
    const fallback = document.querySelectorAll('.community-points-summary > *:nth-child(2) button');
    for (const btn of fallback) {
      const label = btn.getAttribute('aria-label') || '';
      if (PLAIN_POINTS_LABEL_RE.test(label) && !CLAIM_LABEL_RE.test(label)) continue;
      if (isUsable(btn)) return btn;
    }

    return null;
  }

  // ------------------------------------------------------------------ клик и статистика
  function reportClaim(channel, at) {
    try {
      if (!isContextAlive()) return;
      chrome.runtime.sendMessage({ type: 'BONUS_CLAIMED', channel, at }, () => {
        // Читаем lastError, чтобы Chrome не писал ошибку, если фон недоступен.
        void chrome.runtime.lastError;
      });
    } catch {
      /* расширение перезагружено — контекст устарел */
    }
  }

  function clickButton(btn) {
    const now = Date.now();
    state.clickedAt.set(btn, now);
    try {
      btn.click();
    } catch (err) {
      console.warn('[Twitch Points Collector] Не удалось нажать кнопку бонуса:', err);
      return;
    }
    const channel = getChannelLogin();
    if (channel) {
      state.lastClaim = { channel, at: now };
      reportClaim(channel, now);
    }
  }

  function cancelPending() {
    if (state.pendingTimer) clearTimeout(state.pendingTimer);
    state.pendingTimer = null;
    state.pending = false;
  }

  function check() {
    if (!state.alive) return;
    if (!isContextAlive()) {
      shutdown();
      return;
    }
    if (!state.enabled || state.pending) return;

    const btn = findClaimButton();
    if (!btn) return;

    const clicked = state.clickedAt.get(btn) || 0;
    if (Date.now() - clicked < RETRY_AFTER_MS) return;

    state.pending = true;
    const delay = CLICK_DELAY_MIN_MS + Math.random() * (CLICK_DELAY_MAX_MS - CLICK_DELAY_MIN_MS);
    state.pendingTimer = setTimeout(() => {
      state.pendingTimer = null;
      state.pending = false;
      if (!state.enabled || !state.alive) return;
      if (!isContextAlive()) {
        shutdown();
        return;
      }

      const button = findClaimButton();
      if (!button) return; // бонус уже забрали или он исчез

      const last = state.clickedAt.get(button) || 0;
      if (Date.now() - last < RETRY_AFTER_MS) return;
      clickButton(button);
    }, delay);
  }

  function scheduleCheck(delay = CHECK_THROTTLE_MS) {
    if (state.throttleTimer || !state.alive) return;
    state.throttleTimer = setTimeout(() => {
      state.throttleTimer = null;
      check();
    }, delay);
  }

  // ------------------------------------------------------------------ наблюдатели и запуск
  function startObserver() {
    if (state.observer || !document.documentElement) return;
    state.observer = new MutationObserver(() => scheduleCheck());
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function shutdown() {
    if (!state.alive) return;
    state.alive = false;
    cancelPending();
    if (state.throttleTimer) clearTimeout(state.throttleTimer);
    state.throttleTimer = null;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    if (state.observer) state.observer.disconnect();
    state.observer = null;
  }

  function init() {
    startObserver();
    state.pollTimer = setInterval(() => scheduleCheck(0), POLL_INTERVAL_MS);

    // Twitch — SPA: после переходов и возврата на вкладку проверяем DOM заново.
    window.addEventListener('popstate', () => scheduleCheck(0));
    window.addEventListener('pageshow', () => scheduleCheck(0));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleCheck(0);
    });

    try {
      chrome.storage.local.get({ enabled: true }, (res) => {
        if (!isContextAlive()) {
          shutdown();
          return;
        }
        state.enabled = !res || res.enabled !== false;
        if (state.enabled) scheduleCheck(0);
      });

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.enabled) return;
        state.enabled = changes.enabled.newValue !== false;
        if (state.enabled) scheduleCheck(0);
        else cancelPending();
      });

      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'GET_STATUS') return undefined;
        sendResponse({
          ok: true,
          channel: getChannelLogin(),
          enabled: state.enabled,
          hasBonus: Boolean(findClaimButton()),
          pending: state.pending,
          lastClaim: state.lastClaim,
        });
        return undefined;
      });
    } catch {
      shutdown();
      return;
    }

    scheduleCheck(0);
  }

  init();
})();
