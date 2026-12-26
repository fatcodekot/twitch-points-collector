/**
 * Twitch Points Collector — page bridge (world: MAIN).
 *
 * Выполняется в контексте страницы Twitch и умеет читать внутреннее состояние
 * плеера (точная задержка трансляции) через React-дерево. Результат публикуется
 * в data-атрибутах <html>, которые читает content.js из изолированного мира.
 *
 * Команды из content.js: выставить data-tpc-cmd="jump" и отправить событие
 * "twitch-points-collector:cmd" на document.
 */
(() => {
  'use strict';

  const COMMAND_EVENT = 'twitch-points-collector:cmd';
  const RATE_HOLD_ATTR = 'data-tpc-rate-hold';
  const FIRST_MSG_ATTR = 'data-tpc-first-msg';
  const MAX_LATENCY_SEC = 300;

  if (window.__tpcPageBridgeLoaded) return;
  window.__tpcPageBridgeLoaded = true;

  function getFiber(element) {
    if (!element) return null;
    try {
      for (const key of Object.keys(element)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
          return element[key];
        }
      }
    } catch {
      /* элемент мог быть удалён */
    }
    return null;
  }

  // Обход React-дерева в ширину: child + sibling, как это делает Enhancer.
  function findFiberNode(root, predicate, limit) {
    if (!root) return null;
    const queue = [root];
    const seen = new Set();
    let visited = 0;

    while (queue.length > 0 && visited < limit) {
      const node = queue.shift();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      visited += 1;

      try {
        if (predicate(node)) return node;
      } catch {
        /* некоторые узлы кидают ошибки при чтении */
      }

      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
    }

    return null;
  }

  function findMediaPlayer() {
    const anchor =
      document.querySelector('.persistent-player') ||
      document.querySelector('.video-player__default-player') ||
      document.querySelector('[data-a-target="video-player"]') ||
      document.querySelector('.video-player');
    const fiber = getFiber(anchor);
    if (!fiber) return null;

    const node = findFiberNode(
      fiber,
      (n) => Boolean(n.stateNode && n.stateNode.props && n.stateNode.props.mediaPlayerInstance),
      1500
    );
    if (!node) return null;

    let instance = node.stateNode.props.mediaPlayerInstance;
    if (instance && typeof instance === 'object' && 'playerInstance' in instance) {
      instance = instance.playerInstance;
    }
    return instance || null;
  }

  function getVideoElement(instance) {
    try {
      const video = instance && instance.core && instance.core.renderSurface &&
        instance.core.renderSurface.video && instance.core.renderSurface.video.element
        ? instance.core.renderSurface.video.element()
        : null;
      if (video) return video;
    } catch {
      /* нет доступа к поверхности видео */
    }
    return document.querySelector('.video-player video, [data-a-target="video-player"] video, video');
  }

  function isChannelLive() {
    return Boolean(
      document.querySelector(
        '[data-a-target="animated-channel-viewers-count"], ' +
        '[data-a-target="channel-viewers-count"], ' +
        '.sunlight-live-indicator, ' +
        '[data-a-target="channel-live-indicator"]'
      )
    );
  }

  function readState() {
    const instance = findMediaPlayer();
    const video = getVideoElement(instance);

    let latency = null;
    let source = '';
    let lowLatency = false;
    let rate = video && Number.isFinite(video.playbackRate) ? video.playbackRate : null;

    if (instance) {
      try {
        const state = instance.core && instance.core.state;
        if (state && Number.isFinite(state.liveLatency) && state.liveLatency > 0) {
          latency = state.liveLatency;
          source = 'player';
        }
        if (state) lowLatency = Boolean(state.liveLowLatency);
      } catch {
        /* плеер мог ещё не инициализироваться */
      }
    }

    if (latency === null && video && !video.paused) {
      try {
        if (video.buffered.length > 0) {
          const fallback = video.buffered.end(video.buffered.length - 1) - video.currentTime;
          if (Number.isFinite(fallback) && fallback > 0.2 && fallback < MAX_LATENCY_SEC) {
            latency = fallback;
            source = 'video';
          }
        }
      } catch {
        /* буфер ещё пуст */
      }
    }

    if (latency !== null && (!Number.isFinite(latency) || latency <= 0 || latency > MAX_LATENCY_SEC)) {
      latency = null;
      source = '';
    }

    return {
      latency,
      source,
      lowLatency,
      rate,
      live: isChannelLive() && Boolean(video),
    };
  }

  function setAttr(name, value) {
    const root = document.documentElement;
    if (!root) return;
    if (root.getAttribute(name) !== value) root.setAttribute(name, value);
  }

  // ------------------------------------------------------------------ удержание скорости
  // Плеер Twitch сам меняет playbackRate видео (сброс на 1 и собственный catch-up).
  // Пока features.js продлевает атрибут data-tpc-rate-hold, блокируем внешние
  // изменения скорости, а после истечения атрибута возвращаем обычную скорость.
  let nativeRateSet = null;
  let rateHoldSeen = false;

  function installRateGuard() {
    try {
      const nativeDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
      if (!nativeDesc || typeof nativeDesc.set !== 'function' || typeof nativeDesc.get !== 'function') return;
      if (Object.prototype.hasOwnProperty.call(HTMLVideoElement.prototype, 'playbackRate')) return;

      nativeRateSet = nativeDesc.set;
      Object.defineProperty(HTMLVideoElement.prototype, 'playbackRate', {
        configurable: true,
        enumerable: Boolean(nativeDesc.enumerable),
        get: nativeDesc.get,
        set(rate) {
          try {
            if (this.__tpcAllowRateChange) return nativeRateSet.call(this, rate);
            const holdUntil = Number(document.documentElement.getAttribute(RATE_HOLD_ATTR) || 0);
            if (holdUntil > Date.now()) return rate;
          } catch {
            /* атрибут недоступен — работаем как обычно */
          }
          return nativeRateSet.call(this, rate);
        },
      });
    } catch {
      /* не критично: запасной путь без удержания скорости */
    }
  }

  function releaseExpiredRateHold() {
    const root = document.documentElement;
    const holdUntil = root ? Number(root.getAttribute(RATE_HOLD_ATTR) || 0) : 0;
    if (holdUntil > Date.now()) {
      rateHoldSeen = true;
      return;
    }
    if (!rateHoldSeen) return;
    rateHoldSeen = false;

    // Авторежим перестал продлевать удержание (выключили расширение и т.п.) —
    // возвращаем обычную скорость, чтобы трансляция не осталась ускоренной.
    const video = getVideoElement(findMediaPlayer());
    if (!video) return;
    try {
      if (Math.abs(video.playbackRate - 1) > 0.001) {
        if (nativeRateSet) nativeRateSet.call(video, 1);
        else video.playbackRate = 1;
      }
    } catch {
      /* видео могло быть пересоздано */
    }
  }

  // ------------------------------------------------------------------ первые сообщения
  // Twitch хранит признак первого сообщения пользователя в канале в React-пропсах
  // строки чата (message.isFirstMsg). Из изолированного мира content-скриптов они
  // не видны, поэтому помечаем строку атрибутом, а подсвечивает её features.js.
  const chatWatch = { root: null, observer: null, timer: 0 };

  function readIsFirstMessage(row) {
    const fiber = getFiber(row);
    if (!fiber) return false;
    let node = fiber;
    for (let depth = 0; depth < 16 && node; depth += 1) {
      let message = null;
      try {
        message = node.memoizedProps && node.memoizedProps.message;
      } catch {
        message = null;
      }
      if (message && typeof message === 'object' && typeof message.isFirstMsg === 'boolean') {
        return message.isFirstMsg;
      }
      node = node.return;
    }
    return false;
  }

  function markFirstMessageRow(row) {
    if (!row || !row.isConnected) return;
    let first = false;
    try {
      first = readIsFirstMessage(row);
    } catch {
      first = false;
    }
    if (first) {
      if (row.getAttribute(FIRST_MSG_ATTR) !== '1') row.setAttribute(FIRST_MSG_ATTR, '1');
    } else if (row.hasAttribute(FIRST_MSG_ATTR)) {
      row.removeAttribute(FIRST_MSG_ATTR);
    }
  }

  function markFirstMessages() {
    for (const row of document.querySelectorAll('div.chat-line__message')) {
      markFirstMessageRow(row);
    }
  }

  function scheduleFirstMessagesScan() {
    if (chatWatch.timer) return;
    chatWatch.timer = setTimeout(() => {
      chatWatch.timer = 0;
      markFirstMessages();
    }, 120);
  }

  function ensureChatWatch() {
    const container = document.querySelector('.chat-scrollable-area__message-container');
    if (!container) {
      if (chatWatch.observer) {
        chatWatch.observer.disconnect();
        chatWatch.observer = null;
        chatWatch.root = null;
      }
      return;
    }
    if (container === chatWatch.root) return;

    if (chatWatch.observer) chatWatch.observer.disconnect();
    chatWatch.root = container;
    chatWatch.observer = new MutationObserver((mutations) => {
      let added = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches && node.matches('div.chat-line__message')) {
            markFirstMessageRow(node);
            added = true;
          } else if (node.querySelector && node.querySelector('div.chat-line__message')) {
            added = true;
          }
        }
      }
      if (added) scheduleFirstMessagesScan();
    });
    chatWatch.observer.observe(container, { childList: true, subtree: true });
  }

  function publish() {
    try {
      releaseExpiredRateHold();
      ensureChatWatch();
      markFirstMessages();
      const info = readState();
      setAttr('data-tpc-latency', info.latency === null ? '' : info.latency.toFixed(2));
      setAttr('data-tpc-latency-source', info.source);
      setAttr('data-tpc-latency-low', info.lowLatency ? '1' : '0');
      setAttr('data-tpc-latency-live', info.live ? '1' : '0');
      setAttr('data-tpc-latency-rate', info.rate === null ? '' : info.rate.toFixed(2));
    } catch {
      /* страница ещё не готова — попробуем на следующем тике */
    }
  }

  function jumpToLive() {
    const instance = findMediaPlayer();
    const video = getVideoElement(instance);

    try {
      if (instance && typeof instance.seekTo === 'function') {
        const state = instance.core && instance.core.state;
        const latency = state && Number.isFinite(state.liveLatency) ? state.liveLatency : 0;
        const position = typeof instance.getPosition === 'function' ? instance.getPosition() : null;

        if (Number.isFinite(position) && latency > 0) {
          instance.seekTo(position + latency);
          return true;
        }

        if (video && video.seekable.length > 0) {
          instance.seekTo(video.seekable.end(video.seekable.length - 1));
          return true;
        }
      }
    } catch {
      /* переключимся на запасной способ */
    }

    try {
      if (video) {
        let edge = null;
        if (video.seekable.length > 0) edge = video.seekable.end(video.seekable.length - 1);
        else if (video.buffered.length > 0) edge = video.buffered.end(video.buffered.length - 1);
        if (Number.isFinite(edge)) {
          video.currentTime = Math.max(0, edge - 0.2);
          return true;
        }
      }
    } catch {
      /* видео недоступно */
    }

    return false;
  }

  document.addEventListener(COMMAND_EVENT, () => {
    const root = document.documentElement;
    if (!root) return;
    const command = root.getAttribute('data-tpc-cmd');
    root.removeAttribute('data-tpc-cmd');
    if (command === 'jump') jumpToLive();
  });

  installRateGuard();
  publish();
  setInterval(publish, 1000);
  window.addEventListener('pageshow', publish);
})();
