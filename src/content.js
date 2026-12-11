// Flow Batch Downloader — content script (executor).
//
// Coordinates between the Side Panel and the MAIN-world bridge (`page-bridge.js`):
// - Renders selection checkboxes on video tiles and mirrors queue status outlines.
// - Scans all videos and triggers downloads/upscales directly via Flow's
//   internal Angular services (`page-bridge.js`) without scrolling the page,
//   hovering tiles, or opening DOM context menus.
// - Falls back to DOM menu automation only if Flow's internal bridge is unavailable.

(() => {
  'use strict';

  if (window.__fbdLoaded) return;
  window.__fbdLoaded = true;

  const PORT_NAME = 'fbd';
  const BRIDGE_REQ_EVENT = 'fbd:bridge-req';
  const BRIDGE_RES_EVENT = 'fbd:bridge-res';
  const BRIDGE_ASYNC_ERR_EVENT = 'fbd:bridge-async-err';
  const BRIDGE_TIMEOUT_MS = 30000;
  const MENU_TIMEOUT_MS = 5000;
  const RENDER_WAIT_MS = 500;
  const FAILURE_SNACKBAR_RE = /fail|error|unable|couldn.?t|could not|try again|went wrong/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // MAIN-world bridge RPC
  // ---------------------------------------------------------------------------

  let bridgeSeq = 0;
  let bridgeResponded = false;
  const bridgePending = new Map();

  window.addEventListener(BRIDGE_RES_EVENT, (event) => {
    const detail = event.detail;
    if (!detail || detail.id == null) return;
    bridgeResponded = true;
    const entry = bridgePending.get(detail.id);
    if (!entry) return;
    bridgePending.delete(detail.id);
    clearTimeout(entry.timer);
    if (detail.error) {
      const err = new Error(detail.error);
      err.fallbackable = Boolean(detail.fallbackable);
      entry.reject(err);
    } else {
      entry.resolve(detail.result);
    }
  });

  window.addEventListener(BRIDGE_ASYNC_ERR_EVENT, (event) => {
    const detail = event.detail;
    if (!port || !detail?.error) return;
    port.postMessage({
      type: 'flow-error',
      text: String(detail.error),
      triggerId: detail.triggerId || 0,
    });
  });

  function callBridge(type, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = ++bridgeSeq;
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        const err = new Error(`Page bridge timed out (${type})`);
        err.timedOut = true;
        reject(err);
      }, BRIDGE_TIMEOUT_MS);
      bridgePending.set(id, { resolve, reject, timer });
      window.dispatchEvent(
        new CustomEvent(BRIDGE_REQ_EVENT, { detail: { id, type, payload } }),
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Flow DOM helpers
  // ---------------------------------------------------------------------------

  const getScroller = () => document.querySelector('[cdkvirtualscrollingelement]');

  const allTiles = () => [...document.querySelectorAll('flow-grid-tile-container')];

  const tileTitle = (tile) =>
    tile.dataset.fbdTitle || tile.getAttribute('aria-label') || '(untitled)';

  const tileMediaType = (tile) =>
    tile.dataset.fbdMediaType || (tile.querySelector('flow-image-tile') ? 'IMAGE' : 'VIDEO');

  const normalizeAsbUrl = (url) =>
    typeof url === 'string'
      ? url.replace('https://lh3.googleusercontent.com/asb/', 'https://flow.google.com/asb/')
      : '';

  const thumbBaseUrl = (url) => {
    const normalized = normalizeAsbUrl(url);
    return normalized ? normalized.split(/[=?#]/)[0] : '';
  };

  const thumbsMatch = (a, b) => {
    const ba = thumbBaseUrl(a);
    const bb = thumbBaseUrl(b);
    return Boolean(ba && bb && ba === bb);
  };

  function extractDomThumb(tile) {
    const isImageTile = !!tile.querySelector('flow-image-tile');
    const candidates = isImageTile
      ? [{ el: tile.querySelector('flow-image-tile img[src], img[src]'), attr: 'src', type: 'image' }]
      : [
          { el: tile.querySelector('flow-video-tile video[src], video[src]'), attr: 'src', type: 'video' },
          {
            el: tile.querySelector('flow-video-tile video source[src], video source[src]'),
            attr: 'src',
            type: 'video',
          },
        ];

    for (const { el, attr, type } of candidates) {
      const raw = el?.getAttribute?.(attr) || el?.[attr] || '';
      if (!/^https:\/\//i.test(raw)) continue;
      const thumb = normalizeAsbUrl(raw);
      const thumbType = type === 'video' || thumb.includes('=mm') ? 'video' : 'image';
      return { thumb, thumbType };
    }
    return { thumb: '', thumbType: '' };
  }

  // Failed generations have no context menu.
  const isDownloadableTile = (tile) =>
    !!tile.querySelector('flow-video-tile, flow-image-tile') &&
    !!tile.querySelector('button[aria-haspopup="menu"]');

  const downloadableTiles = () => allTiles().filter(isDownloadableTile);

  function tilePositionKey(tile, scroller) {
    if (!scroller) return '';
    const r = tile.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    return `${Math.round(r.top - s.top + scroller.scrollTop)}:${Math.round(r.left - s.left)}`;
  }

  // Prefer the stable `data-fbd-media-id` stamped by `page-bridge.js`;
  // fall back to virtual-scroll grid position only if unavailable.
  function tileKey(tile, scroller) {
    if (tile.dataset.fbdMediaId) return tile.dataset.fbdMediaId;
    return tilePositionKey(tile, scroller);
  }

  const isPositionKey = (key) => typeof key === 'string' && /^\d+:\d+$/.test(key);
  const parseKey = (key) => key.split(':').map(Number);

  const keysMatch = (a, b, tol = 12) => {
    if (!a || !b) return false;
    if (a === b) return true;
    if (!isPositionKey(a) || !isPositionKey(b)) return false;
    const [at, al] = parseKey(a);
    const [bt, bl] = parseKey(b);
    return Math.abs(at - bt) <= tol && Math.abs(al - bl) <= tol;
  };

  function isKeyClaimed(key, posKey, excludeKeys) {
    if (!excludeKeys || !excludeKeys.length) return false;
    for (const ex of excludeKeys) {
      if (!ex) continue;
      if (key && ex === key) return true;
      if (posKey && ex === posKey) return true;
      if (isPositionKey(ex)) {
        if (posKey && keysMatch(posKey, ex)) return true;
        if (key && isPositionKey(key) && keysMatch(key, ex)) return true;
      }
    }
    return false;
  }

  let lastScanEntries = [];

  function resolveCanonicalKey(rawKey, title, mediaType, thumb = '', height = 0) {
    if (
      !rawKey ||
      !isPositionKey(rawKey) ||
      view.selected.has(rawKey) ||
      view.statuses.has(rawKey)
    ) {
      return rawKey;
    }
    const [rawTop, rawLeft] = parseKey(rawKey);
    const candidates = [];
    for (const k of view.selected) {
      if (isPositionKey(k) && keysMatch(k, rawKey)) {
        const [kt, kl] = parseKey(k);
        candidates.push({
          key: k,
          score: 2,
          dist: Math.abs(kt - rawTop) + Math.abs(kl - rawLeft),
        });
      }
    }
    for (const k of view.statuses.keys()) {
      if (isPositionKey(k) && keysMatch(k, rawKey)) {
        const [kt, kl] = parseKey(k);
        candidates.push({
          key: k,
          score: 2,
          dist: Math.abs(kt - rawTop) + Math.abs(kl - rawLeft),
        });
      }
    }
    for (const entry of lastScanEntries) {
      const entryPos = entry.posKey || (isPositionKey(entry.key) ? entry.key : '');
      if (!entryPos) continue;
      const [et, el] = parseKey(entryPos);
      const dist = Math.abs(et - rawTop) + Math.abs(el - rawLeft);
      const sameMeta =
        (!title || entry.title === title) && (!mediaType || entry.mediaType === mediaType);
      const sameThumb = thumbsMatch(thumb, entry.thumb);
      const nearExact = keysMatch(entryPos, rawKey);
      const maxVertDrift = Math.max(24, (entry.height || height || 120) * 0.5);
      const sameColumnDrift =
        Math.abs(el - rawLeft) <= 16 && Math.abs(et - rawTop) < maxVertDrift;
      if (nearExact) {
        candidates.push({
          key: entry.key,
          score: sameThumb ? 5 : sameMeta ? 4 : 1,
          dist,
        });
      } else if (sameColumnDrift && (sameThumb || (sameMeta && title && title !== '(untitled)'))) {
        candidates.push({
          key: entry.key,
          score: sameThumb ? 5 : 3,
          dist,
        });
      }
    }
    if (!candidates.length) return rawKey;
    candidates.sort((a, b) => b.score - a.score || a.dist - b.dist);
    return candidates[0].key;
  }

  const menuItems = () => [
    ...document.querySelectorAll('.cdk-overlay-container [role="menu"] [role="menuitem"]'),
  ];
  const menuItemLabel = (el) => (el.querySelector('.label')?.textContent || '').trim();
  const menuItemIcon = (el) => (el.querySelector('mat-icon')?.textContent || '').trim();

  async function waitFor(fn, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = fn();
      if (v) return v;
      await sleep(50);
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  function closeMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelectorAll('.cdk-overlay-backdrop').forEach((b) => b.click());
  }

  // Primary scan: read all videos in memory via `page-bridge.js` without scrolling.
  // Fallback: scroll through the grid if the bridge fails.
  async function scanAllVideos() {
    try {
      const videos = await callBridge('scan');
      if (Array.isArray(videos) && videos.length > 0) {
        lastScanEntries = videos.map((v) => ({
          key: v.key,
          posKey: '',
          title: v.title,
          mediaType: v.mediaType || 'VIDEO',
          thumb: v.thumb || '',
        }));
        return videos;
      }
    } catch (err) {
      console.warn('[Flowman] Page bridge scan unavailable, falling back to DOM scan:', err);
    }

    const scroller = getScroller();
    if (!scroller) throw new Error('Media grid not found. Open a project in Flow first.');
    if (scroller.clientWidth > 0) lastScrollerWidth = scroller.clientWidth;
    const original = scroller.scrollTop;
    const entries = [];
    const byExactKey = new Map();
    const byMediaId = new Map();
    let prevStepByEl = new Map();

    scroller.scrollTop = 0;
    await sleep(RENDER_WAIT_MS);
    for (;;) {
      await callBridge('sync-dom').catch(() => {});
      const scrollerRect = scroller.getBoundingClientRect();
      const currStepByEl = new Map();

      for (const tile of downloadableTiles()) {
        const rect = tile.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const posKey = tilePositionKey(tile, scroller);
        const mediaId = tile.dataset.fbdMediaId || '';
        const key = mediaId || posKey;
        if (!key) continue;

        const title = tileTitle(tile);
        const mediaType = tileMediaType(tile);
        const top = Math.round(rect.top - scrollerRect.top + scroller.scrollTop);
        const left = Math.round(rect.left - scrollerRect.left);
        const height = Math.round(rect.height);
        const viewportTop = rect.top;
        const { thumb, thumbType } = extractDomThumb(tile);

        let existing = mediaId ? byMediaId.get(mediaId) : null;
        if (!existing) {
          const exact = byExactKey.get(key) || (posKey ? byExactKey.get(posKey) : null);
          if (exact && (!mediaId || !exact.mediaId || exact.mediaId === mediaId)) {
            existing = exact;
          }
        }
        if (!existing) {
          const prev = prevStepByEl.get(tile);
          const prevMediaId = prev?.entry?.mediaId || '';
          const mediaIdsConflict = Boolean(mediaId && prevMediaId && mediaId !== prevMediaId);
          // Only treat the same DOM node as the same item if it moved upward in the viewport
          // as scrollTop advanced, proving virtual scroll did not recycle it to a new row.
          if (
            prev &&
            !mediaIdsConflict &&
            viewportTop < prev.viewportTop &&
            (prev.title === title || prev.title === '(untitled)' || title === '(untitled)') &&
            prev.mediaType === mediaType &&
            Math.abs(prev.left - left) <= 16
          ) {
            existing = prev.entry;
          }
        }
        if (!existing) {
          existing = entries.find((entry) => {
            if (mediaId && entry.mediaId && mediaId !== entry.mediaId) return false;
            if (entry.mediaType !== mediaType) return false;
            if (Math.abs(entry.left - left) > 16) return false;
            const sameTitle =
              entry.title === title || entry.title === '(untitled)' || title === '(untitled)';
            const sameThumb = thumbsMatch(thumb, entry.thumb);
            if (!sameTitle && !sameThumb) return false;
            const minH = Math.min(entry.height, height);
            const maxDelta = sameThumb ? Math.max(24, minH * 0.9) : Math.max(16, minH * 0.7);
            return Math.abs(entry.top - top) < maxDelta;
          });
        }

        if (existing) {
          if (existing.title === '(untitled)' && title !== '(untitled)') {
            existing.title = title;
          }
          if (!existing.thumb && thumb) {
            existing.thumb = thumb;
            existing.thumbType = thumbType;
          }
          if (!existing.mediaId && mediaId) {
            existing.mediaId = mediaId;
            existing.key = mediaId;
            byMediaId.set(mediaId, existing);
          }
          if (!byExactKey.has(key)) byExactKey.set(key, existing);
          if (posKey && !byExactKey.has(posKey)) byExactKey.set(posKey, existing);
        } else {
          existing = { key, mediaId, posKey, title, mediaType, thumb, thumbType, top, left, height };
          entries.push(existing);
          byExactKey.set(key, existing);
          if (posKey) byExactKey.set(posKey, existing);
          if (mediaId) byMediaId.set(mediaId, existing);
        }

        currStepByEl.set(tile, { entry: existing, viewportTop, left, title, mediaType });
      }

      prevStepByEl = currStepByEl;
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) break;
      const prev = scroller.scrollTop;
      scroller.scrollTop += Math.floor(scroller.clientHeight * 0.7);
      await sleep(RENDER_WAIT_MS);
      if (scroller.scrollTop === prev) break;
    }
    scroller.scrollTop = original;
    entries.sort((a, b) => a.top - b.top || a.left - b.left);
    lastScanEntries = entries.map(({ key, posKey, title, mediaType, thumb, top, left, height }) => ({
      key,
      posKey,
      title,
      mediaType,
      thumb,
      top,
      left,
      height,
    }));
    return entries.map(({ key, posKey, title, mediaType, thumb, thumbType }) => ({
      key,
      posKey,
      title,
      mediaType,
      thumb,
      thumbType,
    }));
  }

  async function scrollToKey(scroller, key) {
    if (!isPositionKey(key)) {
      await callBridge('sync-dom').catch(() => {});
      const visible = downloadableTiles().find((t) => t.dataset.fbdMediaId === key);
      if (visible) return visible;

      // Media ID isn't currently mounted in the virtual scroller; scan to bring it into view.
      scroller.scrollTop = 0;
      await sleep(RENDER_WAIT_MS);
      for (;;) {
        await callBridge('sync-dom').catch(() => {});
        const found = downloadableTiles().find((t) => t.dataset.fbdMediaId === key);
        if (found) return found;
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) break;
        const prev = scroller.scrollTop;
        scroller.scrollTop += Math.floor(scroller.clientHeight * 0.7);
        await sleep(RENDER_WAIT_MS);
        if (scroller.scrollTop === prev) break;
      }
      return null;
    }
    const [top] = parseKey(key);
    scroller.scrollTop = Math.max(0, top - 120);
    await sleep(RENDER_WAIT_MS);
    await callBridge('sync-dom').catch(() => {});
    return downloadableTiles().find((t) => keysMatch(tilePositionKey(t, scroller), key));
  }

  async function locateTileFallback(item, { excludeKeys = [] } = {}) {
    const scroller = getScroller();
    if (!scroller) throw new Error('Media grid not found');

    const isTileExcluded = (tile) => {
      const posKey = tilePositionKey(tile, scroller);
      const mediaId = tile.dataset.fbdMediaId || '';
      return isKeyClaimed(mediaId || posKey, posKey, excludeKeys);
    };

    const buildLocated = (tile) => {
      const posKey = tilePositionKey(tile, scroller);
      const mediaId = tile.dataset.fbdMediaId || '';
      return {
        tile,
        key: mediaId || posKey || item.key,
        posKey,
        mediaId,
      };
    };

    const atPos = await scrollToKey(scroller, item.key);
    if (atPos && !isTileExcluded(atPos)) {
      if (!isPositionKey(item.key)) {
        return buildLocated(atPos);
      }
      if (
        tileTitle(atPos) === item.title &&
        (!item.mediaType || tileMediaType(atPos) === item.mediaType)
      ) {
        return buildLocated(atPos);
      }
    }

    if (isPositionKey(item.key)) {
      const [targetTop, targetLeft] = parseKey(item.key);
      const nearby = downloadableTiles()
        .filter(
          (t) =>
            !isTileExcluded(t) &&
            tileTitle(t) === item.title &&
            (!item.mediaType || tileMediaType(t) === item.mediaType),
        )
        .map((t) => {
          const posKey = tilePositionKey(t, scroller);
          if (!isPositionKey(posKey)) return null;
          const [tt, tl] = parseKey(posKey);
          const thumbMatch = thumbsMatch(item.thumb, extractDomThumb(t).thumb);
          return {
            tile: t,
            posKey,
            thumbMatch,
            dist: Math.abs(tt - targetTop) + Math.abs(tl - targetLeft),
          };
        })
        .filter(Boolean)
        .sort((a, b) => Number(b.thumbMatch) - Number(a.thumbMatch) || a.dist - b.dist);
      if (
        nearby.length &&
        (nearby[0].thumbMatch || keysMatch(nearby[0].posKey, item.key) || nearby[0].dist <= 48)
      ) {
        return buildLocated(nearby[0].tile);
      }
    }

    const matches = (await scanAllVideos()).filter(
      (v) =>
        v.title === item.title &&
        (!item.mediaType || v.mediaType === item.mediaType) &&
        !isKeyClaimed(v.key, v.posKey || '', excludeKeys),
    );
    if (!matches.length) {
      throw new Error('Could not locate an un-downloaded matching tile (layout may have changed)');
    }

    let chosen = null;
    if (item.thumb) {
      const thumbMatches = matches.filter((v) => thumbsMatch(v.thumb, item.thumb));
      if (thumbMatches.length === 1) chosen = thumbMatches[0];
    }
    if (!chosen && matches.length === 1) {
      chosen = matches[0];
    }
    if (!chosen && matches.length > 1 && isPositionKey(item.key)) {
      const [targetTop, targetLeft] = parseKey(item.key);
      const posMatches = matches
        .map((v) => {
          const pk = v.posKey || (isPositionKey(v.key) ? v.key : '');
          if (!isPositionKey(pk)) return null;
          const [at, al] = parseKey(pk);
          return {
            entry: v,
            dist: Math.abs(at - targetTop) + Math.abs(al - targetLeft),
          };
        })
        .filter(Boolean)
        .sort((a, b) => a.dist - b.dist);
      if (posMatches.length) chosen = posMatches[0].entry;
    }

    if (!chosen) {
      throw new Error('The grid layout changed and this item could not be identified');
    }

    const targetKey = !isPositionKey(chosen.key) ? chosen.key : chosen.posKey || chosen.key;
    const tile = await scrollToKey(scroller, targetKey);
    if (!tile || isTileExcluded(tile)) {
      throw new Error('Media tile not found');
    }
    return buildLocated(tile);
  }

  // Primary trigger: invoke Flow's internal service directly via `page-bridge.js`
  // (zero hover, zero menu popup, zero scrolling).
  // Fallback: click through Flow's menu ONLY if the internal bridge failed
  // before invoking Flow's download service (never after a timeout or dispatch).
  async function trigger(item, resolution, { excludeKeys = [], triggerId = 0 } = {}) {
    try {
      return await callBridge('trigger', {
        key: item.key,
        title: item.title,
        mediaType: item.mediaType,
        resolution,
        excludeKeys,
        triggerId,
      });
    } catch (bridgeErr) {
      const canFallback =
        bridgeErr?.fallbackable === true || (!bridgeResponded && bridgeErr?.timedOut === true);
      if (!canFallback) {
        throw bridgeErr;
      }
    }

    const { tile, key, posKey, mediaId } = await locateTileFallback(item, { excludeKeys });
    if (menuItems().length) {
      closeMenus();
      await sleep(150);
    }
    tile.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    tile.querySelector('button[aria-haspopup="menu"]').click();

    const downloadEntry = await waitFor(
      () => menuItems().find((el) => menuItemIcon(el) === 'download'),
      MENU_TIMEOUT_MS,
      'the Download menu item',
    );
    downloadEntry.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    downloadEntry.click();

    const resEntry = await waitFor(
      () => menuItems().find((el) => menuItemLabel(el) === resolution),
      MENU_TIMEOUT_MS,
      `the ${resolution} option`,
    );
    if (resEntry.disabled || resEntry.getAttribute('aria-disabled') === 'true') {
      throw new Error(`${resolution} isn't available for this video on your plan`);
    }
    resEntry.click();
    return { key, posKey, mediaId };
  }

  // ---------------------------------------------------------------------------
  // Port to the side panel
  // ---------------------------------------------------------------------------

  /** @type {chrome.runtime.Port | null} */
  let port = null;
  let view = { selected: new Set(), statuses: new Map(), locked: false };
  let lastScrollerWidth = 0;

  const resetView = () => {
    view = { selected: new Set(), statuses: new Map(), locked: false };
  };

  chrome.runtime.onConnect.addListener((p) => {
    if (p.name !== PORT_NAME) return;
    if (port) port.disconnect();
    port = p;
    resetView();
    lastScrollerWidth = getScroller()?.clientWidth || 0;
    document.body.classList.add('fbd-active');
    document.body.classList.remove('fbd-locked');
    p.onMessage.addListener((msg) => handleMessage(p, msg));
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      port = null;
      resetView();
      document.body.classList.remove('fbd-active', 'fbd-locked');
      syncTiles();
    });
    scheduleSync();
  });

  async function handleMessage(p, msg) {
    if (msg.type === 'view') {
      view = {
        selected: new Set(msg.selected),
        statuses: new Map(Object.entries(msg.statuses)),
        locked: msg.locked,
      };
      scheduleSync();
      return;
    }
    if (msg.id == null) return;
    try {
      let result;
      if (msg.type === 'scan') result = await scanAllVideos();
      else if (msg.type === 'trigger') {
        result = await trigger(msg.item, msg.resolution, {
          excludeKeys: msg.excludeKeys || [],
          triggerId: msg.triggerId || 0,
        });
      } else throw new Error(`Unknown request: ${msg.type}`);
      p.postMessage({ id: msg.id, result });
    } catch (err) {
      closeMenus();
      p.postMessage({ id: msg.id, error: String(err?.message || err) });
    }
  }

  // Report Flow error snackbars so the panel can fail the current item.
  new MutationObserver((mutations) => {
    if (!port) return;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        const bar = node.matches?.('flow-snackbar') ? node : node.querySelector?.('flow-snackbar');
        const text = bar?.textContent?.replace(/\s+/g, ' ').replace(/\bDismiss\b/g, '').trim();
        if (text && FAILURE_SNACKBAR_RE.test(text)) {
          port.postMessage({ type: 'flow-error', text });
          return;
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });

  // ---------------------------------------------------------------------------
  // In-grid selection overlay & status outlines (only active with side panel)
  // ---------------------------------------------------------------------------

  const CHECK_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

  function toggleTileSelection(tile) {
    if (!port || view.locked) return;
    const scroller = getScroller();
    if (!scroller) return;
    const title = tileTitle(tile);
    const mediaType = tileMediaType(tile);
    const { thumb, thumbType } = extractDomThumb(tile);
    const height = Math.round(tile.getBoundingClientRect().height);
    const key = resolveCanonicalKey(tileKey(tile, scroller), title, mediaType, thumb, height);
    if (!key) return;

    const nextChecked = !view.selected.has(key);
    if (nextChecked) {
      view.selected.add(key);
      tile.dataset.fbdSelected = 'true';
    } else {
      view.selected.delete(key);
      delete tile.dataset.fbdSelected;
    }

    port.postMessage({
      type: 'toggle',
      key,
      title,
      mediaType,
      thumb,
      thumbType,
      checked: nextChecked,
    });
  }

  function ensureTileOverlay(tile) {
    let overlay = tile.querySelector(':scope > .fbd-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.className = 'fbd-overlay';
    overlay.setAttribute('aria-hidden', 'true');

    const mark = document.createElement('div');
    mark.className = 'fbd-check-mark';
    mark.innerHTML = CHECK_SVG;
    overlay.appendChild(mark);

    tile.appendChild(overlay);
    return overlay;
  }

  async function syncTiles() {
    if (port) {
      await callBridge('sync-dom').catch(() => {});
    }
    const scroller = getScroller();
    if (port && scroller && !lastScrollerWidth && scroller.clientWidth > 0) {
      lastScrollerWidth = scroller.clientWidth;
    }
    document.body.classList.toggle('fbd-locked', !!port && !!view.locked);

    for (const tile of allTiles()) {
      tile.querySelector(':scope > .fbd-check')?.remove();
      if (!port || !scroller || !isDownloadableTile(tile)) {
        tile.querySelector(':scope > .fbd-overlay')?.remove();
        delete tile.dataset.fbdSelected;
        delete tile.dataset.fbdStatus;
        continue;
      }

      const title = tileTitle(tile);
      const mediaType = tileMediaType(tile);
      const { thumb } = extractDomThumb(tile);
      const height = Math.round(tile.getBoundingClientRect().height);
      const key = resolveCanonicalKey(tileKey(tile, scroller), title, mediaType, thumb, height);
      const selected = !!key && view.selected.has(key);
      const status = key ? view.statuses.get(key) : '';

      ensureTileOverlay(tile);

      if (selected) {
        if (tile.dataset.fbdSelected !== 'true') tile.dataset.fbdSelected = 'true';
      } else if ('fbdSelected' in tile.dataset) {
        delete tile.dataset.fbdSelected;
      }

      if (status) {
        if (tile.dataset.fbdStatus !== status) tile.dataset.fbdStatus = status;
      } else if ('fbdStatus' in tile.dataset) {
        delete tile.dataset.fbdStatus;
      }
    }
  }

  // While the side panel is open and idle, intercept clicks anywhere on a
  // downloadable Flow tile in capture phase to toggle selection directly.
  for (const evtName of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'dblclick', 'click']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (!port || view.locked || !e.isTrusted) return;
        if ('button' in e && e.button !== 0) return;
        const tile = e.target?.closest?.('flow-grid-tile-container');
        if (!tile || !isDownloadableTile(tile)) return;
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (evtName === 'click' || evtName === 'dblclick') {
          e.preventDefault();
        }
        if (evtName === 'click') {
          toggleTileSelection(tile);
        }
      },
      true,
    );
  }

  let syncScheduled = false;
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      syncTiles();
    });
  }

  new MutationObserver(() => {
    if (port) scheduleSync();
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener(
    'scroll',
    () => {
      if (port) scheduleSync();
    },
    true,
  );
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!port) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!port) return;
      const scroller = getScroller();
      const anyPosKey = [...view.selected].some(isPositionKey);
      const width = scroller?.clientWidth || 0;
      const widthChanged =
        lastScrollerWidth > 0 && width > 0 && Math.abs(width - lastScrollerWidth) >= 40;
      if (anyPosKey && widthChanged) {
        lastScrollerWidth = width;
        port.postMessage({ type: 'layout-changed' });
      } else {
        if (width > 0 && !lastScrollerWidth) lastScrollerWidth = width;
        scheduleSync();
      }
    }, 250);
  });
})();
