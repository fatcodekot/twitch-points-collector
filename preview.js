/**
 * Twitch Points Collector — превью каналов в боковой панели.
 *
 * При наведении на канал в боковой панели Twitch показывает карточку:
 * кадр трансляции (static-cdn.jtvnw.net/previews-ttv), название стрима,
 * категорию, число зрителей и время в эфире. Данные о стриме берутся через
 * фоновый service worker (GraphQL), поэтому запросы кэшируются и не грузят Twitch.
 *
 * Идея взята из utkucanyilmaz/twitch-channel-preview-extension, реализация написана
 * заново: без хрупких селекторов и с карточкой канала вместо одной картинки.
 */
(() => {
  'use strict';

  if (globalThis.__tpcPreviewLoaded) return;
  globalThis.__tpcPreviewLoaded = true;

  const CHANNEL_RE = /^[a-z0-9_]{2,40}$/;
  const RESERVED_PATHS = new Set([
    'directory', 'following', 'browse', 'search', 'downloads', 'settings',
    'subscriptions', 'inventory', 'drops', 'videos', 'wallet', 'turbo', 'prime',
    'popout', 'moderator', 'moderation', 'friends', 'messages', 'notifications',
    'bits', 'products', 'p', 'api', 'login', 'signup', 'jobs', 'security',
    'legal', 'store', 'rewards', 'embed', 'u', 'download', 'activate', 'messaging',
  ]);

  const HOVER_DELAY_MS = 280;
  const HIDE_DELAY_MS = 120;
  const PREVIEW_REFRESH_MS = 30000;
  const CARD_ID = 'tpc-channel-preview';
  const STYLE_ID = 'tpc-preview-styles';

  // Боковая панель Twitch (свёрнутая и развёрнутая) и карточки каналов в ней.
  const SIDEBAR_SELECTOR = [
    '[data-test-selector="side-nav"]',
    '[data-a-target="side-nav-bar"]',
    '.side-nav',
    '#side-nav',
  ].join(', ');
  const SIDEBAR_LINK_SELECTOR = [
    '.side-nav-card__link',
    '.side-nav-card',
    '[data-test-selector="followed-channel"]',
    '[data-test-selector="recommended-channel"]',
    '[data-test-selector="similarity-channel"]',
  ].join(', ');

  const state = {
    alive: true,
    enabled: true,
    holidayEnabled: true,
    stylesReady: false,
    card: null,
    activeLink: null,
    activeLogin: null,
    activeInfo: null,
    imageFailed: false,
    requestSeq: 0,
    hoverTimer: null,
    hideTimer: null,
    lastHref: location.href,
    tickTimer: null,
  };

  function isContextAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ утилиты
  function formatNumber(value) {
    try {
      return Number(value).toLocaleString('ru-RU');
    } catch {
      return String(value);
    }
  }

  function formatViewers(value) {
    if (!Number.isFinite(value)) return '';
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace('.', ',')} млн`;
    if (value >= 1000) return `${(value / 1000).toFixed(1).replace('.', ',')} тыс.`;
    return formatNumber(value);
  }

  function formatUptime(startedAt) {
    if (!Number.isFinite(startedAt)) return '';
    const totalMinutes = Math.floor(Math.max(0, Date.now() - startedAt) / 60000);
    if (totalMinutes < 1) return 'только начался';
    if (totalMinutes < 60) return `${totalMinutes} мин`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 24) return minutes ? `${hours} ч ${minutes} мин` : `${hours} ч`;
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return restHours ? `${days} дн. ${restHours} ч` : `${days} дн.`;
  }

  function previewUrl(login) {
    const bucket = Math.floor(Date.now() / PREVIEW_REFRESH_MS);
    return `https://static-cdn.jtvnw.net/previews-ttv/live_user_${encodeURIComponent(login)}-320x180.jpg?t=${bucket}`;
  }

  function channelFromHref(href) {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/(^|\.)twitch\.tv$/i.test(url.hostname)) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length !== 1) return null;
    const login = segments[0].toLowerCase();
    if (RESERVED_PATHS.has(login) || !CHANNEL_RE.test(login)) return null;
    return login;
  }

  function sidebarLoginFor(link) {
    if (!(link instanceof Element)) return null;
    if (link.closest(`#${CARD_ID}`)) return null;
    const inSidebar = Boolean(link.closest(SIDEBAR_SELECTOR) || link.matches(SIDEBAR_LINK_SELECTOR));
    if (!inSidebar) return null;
    return channelFromHref(link.getAttribute('href'));
  }

  // ------------------------------------------------------------------ стили
  const CSS = `
#${CARD_ID} {
  position: fixed;
  left: 0;
  top: 0;
  z-index: 2147482500;
  width: 300px;
  overflow: hidden;
  border: 1px solid #3a3a3d;
  border-radius: 10px;
  background: #18181b;
  color: #efeff1;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55);
  pointer-events: none;
  font: 13px/1.35 "Inter", "Segoe UI", Roboto, Arial, sans-serif;
  opacity: 0;
  transform: translateY(3px);
  transition:
    opacity 0.12s ease,
    transform 0.12s ease,
    border-color 0.4s ease,
    box-shadow 0.4s ease,
    background-color 0.4s ease;
}
#${CARD_ID}[hidden] { display: none !important; }
#${CARD_ID}.is-visible { opacity: 1; transform: translateY(0); }

#${CARD_ID} .tpc-preview-media {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: #0e0e10;
}
#${CARD_ID} .tpc-preview-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
#${CARD_ID} .tpc-preview-img[hidden] { display: none !important; }
#${CARD_ID} .tpc-preview-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: radial-gradient(circle at 50% 30%, #2a2140, #121216 75%);
  color: #adadb8;
  font-size: 12px;
}
#${CARD_ID} .tpc-preview-fallback[hidden] { display: none !important; }
#${CARD_ID} .tpc-preview-avatar {
  width: 64px;
  height: 64px;
  border: 2px solid #3a3a3d;
  border-radius: 50%;
  object-fit: cover;
  background: #26262c;
}
#${CARD_ID} .tpc-preview-avatar[hidden] { display: none !important; }
#${CARD_ID} .tpc-preview-badge {
  position: absolute;
  left: 8px;
  top: 8px;
  padding: 2px 6px;
  border-radius: 4px;
  background: #eb0400;
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.3px;
  text-transform: uppercase;
  transition: background 0.4s ease, box-shadow 0.4s ease;
}
#${CARD_ID} .tpc-preview-badge[hidden] { display: none !important; }
#${CARD_ID} .tpc-preview-viewers {
  position: absolute;
  right: 8px;
  bottom: 8px;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
#${CARD_ID} .tpc-preview-viewers[hidden] { display: none !important; }
#${CARD_ID} .tpc-preview-body { padding: 9px 10px 10px; }
#${CARD_ID} .tpc-preview-name {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
#${CARD_ID} .tpc-preview-display {
  overflow: hidden;
  color: #efeff1;
  font-size: 13.5px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: color 0.4s ease;
}
#${CARD_ID} .tpc-preview-login {
  overflow: hidden;
  color: #adadb8;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${CARD_ID} .tpc-preview-title {
  display: -webkit-box;
  margin-top: 4px;
  overflow: hidden;
  color: #dedee3;
  font-size: 12px;
  line-height: 1.35;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
#${CARD_ID} .tpc-preview-meta {
  margin-top: 5px;
  overflow: hidden;
  color: #adadb8;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${CARD_ID} .tpc-preview-title[hidden],
#${CARD_ID} .tpc-preview-meta[hidden] { display: none !important; }

#${CARD_ID}.tpc-holiday {
  border-color: rgba(255, 211, 122, 0.36);
  box-shadow:
    0 10px 30px rgba(0, 0, 0, 0.55),
    0 0 26px -10px rgba(255, 211, 122, 0.5);
}
#${CARD_ID}.tpc-holiday .tpc-preview-badge {
  background: #2f9e63;
  box-shadow: 0 0 12px -3px rgba(126, 231, 135, 0.7);
}
#${CARD_ID}.tpc-holiday .tpc-preview-display { color: #ffe6a3; }

html.tw-root--theme-light #${CARD_ID} {
  border-color: #d3d3d8;
  background: #ffffff;
  color: #0e0e10;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22);
}
html.tw-root--theme-light #${CARD_ID}.tpc-holiday {
  border-color: #e5c27a;
  box-shadow:
    0 10px 30px rgba(0, 0, 0, 0.22),
    0 0 22px -10px rgba(199, 119, 0, 0.45);
}
html.tw-root--theme-light #${CARD_ID} .tpc-preview-display { color: #0e0e10; }
html.tw-root--theme-light #${CARD_ID}.tpc-holiday .tpc-preview-display { color: #8a5a00; }
html.tw-root--theme-light #${CARD_ID} .tpc-preview-login,
html.tw-root--theme-light #${CARD_ID} .tpc-preview-meta { color: #53535f; }
html.tw-root--theme-light #${CARD_ID} .tpc-preview-title { color: #0e0e10; }
`;

  function ensureStyles() {
    if (state.stylesReady && document.getElementById(STYLE_ID)) return;
    if (!document.head && !document.documentElement) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (document.head || document.documentElement).append(style);
    state.stylesReady = true;
  }

  // ------------------------------------------------------------------ карточка
  function ensureCard() {
    if (state.card && state.card.isConnected) return state.card;
    const card = document.createElement('div');
    card.id = CARD_ID;
    card.setAttribute('role', 'tooltip');
    card.hidden = true;

    const media = document.createElement('div');
    media.className = 'tpc-preview-media';
    const img = document.createElement('img');
    img.className = 'tpc-preview-img';
    img.alt = '';
    img.decoding = 'async';
    img.hidden = true;
    const fallback = document.createElement('div');
    fallback.className = 'tpc-preview-fallback';
    fallback.hidden = true;
    const avatar = document.createElement('img');
    avatar.className = 'tpc-preview-avatar';
    avatar.alt = '';
    avatar.hidden = true;
    const fallbackText = document.createElement('span');
    fallbackText.className = 'tpc-preview-fallback-text';
    fallback.append(avatar, fallbackText);
    const badge = document.createElement('span');
    badge.className = 'tpc-preview-badge';
    badge.textContent = 'В эфире';
    badge.hidden = true;
    const viewers = document.createElement('span');
    viewers.className = 'tpc-preview-viewers';
    viewers.hidden = true;
    media.append(img, fallback, badge, viewers);

    const body = document.createElement('div');
    body.className = 'tpc-preview-body';
    const name = document.createElement('div');
    name.className = 'tpc-preview-name';
    const display = document.createElement('span');
    display.className = 'tpc-preview-display';
    const login = document.createElement('span');
    login.className = 'tpc-preview-login';
    name.append(display, login);
    const title = document.createElement('div');
    title.className = 'tpc-preview-title';
    title.hidden = true;
    const meta = document.createElement('div');
    meta.className = 'tpc-preview-meta';
    meta.hidden = true;
    body.append(name, title, meta);

    card.append(media, body);
    (document.body || document.documentElement).append(card);

    img.addEventListener('load', () => {
      if (state.card === card && !img.hidden) img.style.opacity = '1';
    });
    img.addEventListener('error', () => {
      if (state.card !== card || !state.activeLogin) return;
      state.imageFailed = true;
      img.hidden = true;
      updateCard(state.activeLogin, state.activeInfo, { loading: false });
      positionCard(state.activeLink);
    });

    state.card = card;
    return card;
  }

  function partsOf(card) {
    return {
      img: card.querySelector('.tpc-preview-img'),
      fallback: card.querySelector('.tpc-preview-fallback'),
      avatar: card.querySelector('.tpc-preview-avatar'),
      fallbackText: card.querySelector('.tpc-preview-fallback-text'),
      badge: card.querySelector('.tpc-preview-badge'),
      viewers: card.querySelector('.tpc-preview-viewers'),
      display: card.querySelector('.tpc-preview-display'),
      login: card.querySelector('.tpc-preview-login'),
      title: card.querySelector('.tpc-preview-title'),
      meta: card.querySelector('.tpc-preview-meta'),
    };
  }

  function updateCard(login, info, { loading = false } = {}) {
    const card = ensureCard();
    const el = partsOf(card);
    const data = info && info.ok ? info : null;
    const live = Boolean(data && data.live);
    const displayName = (data && data.displayName) || login;
    const handle = (data && data.login) || login;

    el.display.textContent = displayName;
    el.login.textContent = displayName.toLowerCase() === handle.toLowerCase() ? '' : `@${handle}`;

    card.classList.toggle('is-live', live);
    card.classList.toggle('tpc-holiday', state.holidayEnabled);

    const showImage = live && !state.imageFailed;
    el.img.hidden = !showImage;
    if (showImage) {
      const src = previewUrl(login);
      if (el.img.getAttribute('src') !== src) {
        el.img.style.opacity = '0';
        el.img.src = src;
      }
    } else {
      el.img.removeAttribute('src');
    }

    const showFallback = !showImage;
    el.fallback.hidden = !showFallback;
    if (showFallback) {
      const avatar = data && data.avatar;
      el.avatar.hidden = !avatar;
      if (avatar) {
        if (el.avatar.getAttribute('src') !== avatar) el.avatar.src = avatar;
      } else {
        el.avatar.removeAttribute('src');
      }
      if (loading) el.fallbackText.textContent = 'Загружаем превью…';
      else if (state.imageFailed && live) el.fallbackText.textContent = 'Превью недоступно';
      else if (data && data.ok) el.fallbackText.textContent = 'Не в эфире';
      else el.fallbackText.textContent = 'Нет данных о канале';
    }

    el.badge.hidden = !live;
    const viewersText = live ? formatViewers(data && data.viewers) : '';
    el.viewers.hidden = !viewersText;
    el.viewers.textContent = viewersText;

    if (loading) {
      el.title.hidden = false;
      el.title.textContent = 'Загружаем информацию о канале…';
      el.meta.hidden = true;
    } else if (live) {
      el.title.hidden = false;
      el.title.textContent = data.title || 'Без названия';
      const metaParts = [];
      if (data.game) metaParts.push(data.game);
      const uptime = formatUptime(data.startedAt);
      if (uptime) metaParts.push(`в эфире ${uptime}`);
      el.meta.hidden = metaParts.length === 0;
      el.meta.textContent = metaParts.join(' · ');
    } else {
      el.title.hidden = true;
      el.meta.hidden = true;
    }
  }

  function positionCard(link) {
    const card = state.card;
    if (!card || !link || !link.isConnected) return;
    const rect = link.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hideCard();
      return;
    }
    const cardWidth = card.offsetWidth || 300;
    const cardHeight = card.offsetHeight || 230;
    const margin = 8;

    let left = rect.right + 10;
    if (left + cardWidth > window.innerWidth - margin) left = rect.left - cardWidth - 10;
    if (left < margin) left = Math.max(margin, window.innerWidth - cardWidth - margin);

    let top = rect.top - 6;
    if (top + cardHeight > window.innerHeight - margin) top = window.innerHeight - cardHeight - margin;
    if (top < margin) top = margin;

    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function requestPreview(login, seq) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'GET_CHANNEL_PREVIEW', channel: login }, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        });
      } catch {
        resolve(null);
      }
    }).then((response) => {
      if (!state.alive || seq !== state.requestSeq || state.activeLogin !== login) return;
      if (response && response.ok) {
        state.activeInfo = response;
        updateCard(login, response, { loading: false });
        positionCard(state.activeLink);
      } else {
        // Фон не ответил (например, старая версия расширения) — оставляем картинку и логин.
        state.activeInfo = null;
        updateCard(login, null, { loading: false });
        positionCard(state.activeLink);
      }
    });
  }

  function openCard(link, login, seq) {
    if (!state.alive || !state.enabled) return;
    if (!link.isConnected) return;
    ensureStyles();
    const card = ensureCard();
    state.activeInfo = null;
    state.imageFailed = false;
    card.hidden = false;
    card.classList.toggle('tpc-holiday', state.holidayEnabled);
    updateCard(login, null, { loading: true });
    positionCard(link);
    // Позиционируем ещё раз после отрисовки, когда карточка получила реальные размеры.
    requestAnimationFrame(() => {
      if (seq !== state.requestSeq || state.activeLogin !== login) return;
      positionCard(link);
      card.classList.add('is-visible');
    });
    requestPreview(login, seq);
  }

  // ------------------------------------------------------------------ наведение
  function hideCard() {
    clearTimeout(state.hoverTimer);
    clearTimeout(state.hideTimer);
    state.hoverTimer = null;
    state.hideTimer = null;
    state.activeLink = null;
    state.activeLogin = null;
    state.activeInfo = null;
    state.requestSeq += 1;
    if (state.card) {
      state.card.classList.remove('is-visible');
      state.card.hidden = true;
    }
  }

  function scheduleHide() {
    clearTimeout(state.hoverTimer);
    state.hoverTimer = null;
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(hideCard, HIDE_DELAY_MS);
  }

  function onMouseOver(event) {
    if (!state.alive || !state.enabled) return;
    const target = event.target instanceof Element ? event.target : null;
    const link = target ? target.closest('a[href]') : null;
    const login = link ? sidebarLoginFor(link) : null;
    if (!login) return;

    // Курсор вернулся на ту же ссылку, пока карточка ещё не успела скрыться.
    clearTimeout(state.hideTimer);
    state.hideTimer = null;
    if (state.activeLink === link && state.activeLogin === login) return;

    clearTimeout(state.hoverTimer);
    state.hoverTimer = null;
    state.activeLink = link;
    state.activeLogin = login;
    state.activeInfo = null;
    state.imageFailed = false;
    state.requestSeq += 1;
    const seq = state.requestSeq;
    state.hoverTimer = setTimeout(() => {
      state.hoverTimer = null;
      if (state.activeLink === link && state.activeLogin === login) openCard(link, login, seq);
    }, HOVER_DELAY_MS);
  }

  function onMouseOut(event) {
    const link = state.activeLink;
    if (!link) return;
    const target = event.target instanceof Element ? event.target : null;
    const from = target ? target.closest('a[href]') : null;
    if (from !== link) return;
    const related = event.relatedTarget;
    if (related instanceof Node && link.contains(related)) return;
    scheduleHide();
  }

  function onScroll(event) {
    const link = state.activeLink;
    if (!link) return;
    // Прокрутка чата и других областей не должна закрывать карточку:
    // реагируем только на прокрутку контейнера с самой ссылкой (боковой панели)
    // или страницы целиком.
    const target = event.target;
    const pageScroll = !(target instanceof Node) || target === document || target === document.documentElement;
    if (!pageScroll && !(target instanceof Element && target.contains(link))) return;
    if (!link.isConnected) {
      hideCard();
      return;
    }
    const rect = link.getBoundingClientRect();
    const offscreen =
      rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth;
    if (offscreen) {
      hideCard();
      return;
    }
    if (state.card && !state.card.hidden) positionCard(link);
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') hideCard();
  }

  // ------------------------------------------------------------------ настройки и запуск
  function applySettings(stored) {
    const prevEnabled = state.enabled;
    state.enabled = stored.previewEnabled !== false;
    state.holidayEnabled = stored.holidayEnabled !== false;
    if (!state.enabled) {
      hideCard();
      return;
    }
    if (!prevEnabled && state.card) {
      state.card.classList.toggle('tpc-holiday', state.holidayEnabled);
    }
    if (state.card && state.activeLogin && state.card.classList.contains('is-visible')) {
      updateCard(state.activeLogin, state.activeInfo, { loading: !state.activeInfo });
      positionCard(state.activeLink);
    }
  }

  function tick() {
    if (!state.alive) return;
    if (!isContextAlive()) {
      shutdown();
      return;
    }
    if (location.href !== state.lastHref) {
      state.lastHref = location.href;
      hideCard();
    }
    if (state.activeLink && !state.activeLink.isConnected) hideCard();
  }

  function shutdown() {
    if (!state.alive) return;
    state.alive = false;
    hideCard();
    clearInterval(state.tickTimer);
    state.tickTimer = null;
    state.card?.remove();
    state.card = null;
  }

  function init() {
    ensureStyles();
    try {
      chrome.storage.local.get(
        { previewEnabled: true, holidayEnabled: true },
        (stored) => {
          if (!state.alive) return;
          applySettings(stored || {});
        }
      );
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !state.alive) return;
        const next = {
          previewEnabled: changes.previewEnabled
            ? changes.previewEnabled.newValue !== false
            : state.enabled,
          holidayEnabled: changes.holidayEnabled
            ? changes.holidayEnabled.newValue !== false
            : state.holidayEnabled,
        };
        if (next.previewEnabled === state.enabled && next.holidayEnabled === state.holidayEnabled) {
          return;
        }
        applySettings(next);
      });
    } catch {
      shutdown();
      return;
    }

    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', hideCard);
    window.addEventListener('pageshow', hideCard);
    state.tickTimer = setInterval(tick, 1000);
  }

  init();
})();
