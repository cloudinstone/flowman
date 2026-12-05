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
  const BRIDGE_TIMEOUT_MS = 30000;
  const MENU_TIMEOUT_MS = 5000;
  const RENDER_WAIT_MS = 500;
  const FAILURE_SNACKBAR_RE = /fail|error|unable|couldn.?t|could not|try again|went wrong/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // MAIN-world bridge RPC
  // ---------------------------------------------------------------------------

  let bridgeSeq = 0;
  const bridgePending = new Map();

  window.addEventListener(BRIDGE_RES_EVENT, (event) => {
    const detail = event.detail;
    if (!detail || detail.id == null) return;
    const entry = bridgePending.get(detail.id);
    if (!entry) return;
    bridgePending.delete(detail.id);
    clearTimeout(entry.timer);
    if (detail.error) entry.reject(new Error(detail.error));
    else entry.resolve(detail.result);
  });

  function callBridge(type, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = ++bridgeSeq;
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        reject(new Error(`Page bridge timed out (${type})`));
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
          { el: tile.querySelector('flow-video-tile video[poster], video[poster]'), attr: 'poster', type: 'image' },
          { el: tile.querySelector('flow-video-tile img[src], img[src]'), attr: 'src', type: 'image' },
        ];

    for (const { el, attr, type } of candidates) {
      const raw = el?.getAttribute?.(attr) || el?.[attr] || '';
      if (!/^https:\/\//i.test(raw)) continue;
      const thumb = normalizeAsbUrl(raw);
      const thumbType = thumb.includes('=mm') ? 'video' : type;
      return { thumb, thumbType };
    }
    return { thumb: '', thumbType: '' };
  }

  function extractDomAssetToken(tile) {
    const mediaEls = tile.querySelectorAll('img[src], video[poster], video[src], video source[src]');
    for (const el of mediaEls) {
      for (const attr of ['src', 'poster']) {
        const val = el.getAttribute?.(attr) || '';
        const match = val.match(/(?:flow\.google\.com|lh3\.googleusercontent\.com)\/asb\/([^=?#/]+)/);
        if (match?.[1]) return match[1];
      }
    }
    return '';
  }

  // Failed generations have no context menu.
  const isDownloadableTile = (tile) =>
    !!tile.querySelector('flow-video-tile, flow-image-tile') &&
    !!tile.querySelector('button[aria-haspopup="menu"]');

  const downloadableTiles = () => allTiles().filter(isDownloadableTile);

  // Prefer the stable `data-fbd-media-id` stamped by `page-bridge.js`;
  // fall back to virtual-scroll grid position only if unavailable.
  function tileKey(tile, scroller) {
    if (tile.dataset.fbdMediaId) return tile.dataset.fbdMediaId;
    if (!scroller) return '';
    const r = tile.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    return `${Math.round(r.top - s.top + scroller.scrollTop)}:${Math.round(r.left - s.left)}`;
  }

  const isPositionKey = (key) => /^\d+:\d+$/.test(key);
  const parseKey = (key) => key.split(':').map(Number);

  const compareKeys = (a, b) => {
    if (!isPositionKey(a) || !isPositionKey(b)) return 0;
    const [at, al] = parseKey(a);
    const [bt, bl] = parseKey(b);
    return at - bt || al - bl;
  };

  const keysMatch = (a, b) => {
    if (a === b) return true;
    if (!isPositionKey(a) || !isPositionKey(b)) return false;
    const [at, al] = parseKey(a);
    const [bt, bl] = parseKey(b);
    return Math.abs(at - bt) <= 8 && Math.abs(al - bl) <= 8;
  };

  let lastScanEntries = [];

  function resolveCanonicalKey(rawKey, title, mediaType) {
    if (
      !rawKey ||
      !isPositionKey(rawKey) ||
      view.selected.has(rawKey) ||
      view.statuses.has(rawKey)
    ) {
      return rawKey;
    }
    const candidates = [];
    for (const k of view.selected) {
      if (isPositionKey(k) && keysMatch(k, rawKey)) candidates.push({ key: k, score: 2 });
    }
    for (const k of view.statuses.keys()) {
      if (isPositionKey(k) && keysMatch(k, rawKey)) candidates.push({ key: k, score: 2 });
    }
    for (const entry of lastScanEntries) {
      if (!isPositionKey(entry.key) || !keysMatch(entry.key, rawKey)) continue;
      const sameMeta =
        (!title || entry.title === title) && (!mediaType || entry.mediaType === mediaType);
      candidates.push({ key: entry.key, score: sameMeta ? 3 : 1 });
    }
    if (!candidates.length) return rawKey;
    candidates.sort((a, b) => b.score - a.score);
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
          title: v.title,
          mediaType: v.mediaType || 'VIDEO',
        }));
        return videos;
      }
    } catch (err) {
      console.warn('[Flowman] Page bridge scan unavailable, falling back to DOM scan:', err);
    }

    const scroller = getScroller();
    if (!scroller) throw new Error('Media grid not found. Open a project in Flow first.');
    const original = scroller.scrollTop;
    const entries = [];
    const byExactKey = new Map();
    const byAssetToken = new Map();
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
        const key = tileKey(tile, scroller);
        if (!key) continue;

        const title = tileTitle(tile);
        const mediaType = tileMediaType(tile);
        const top = Math.round(rect.top - scrollerRect.top + scroller.scrollTop);
        const left = Math.round(rect.left - scrollerRect.left);
        const height = Math.round(rect.height);
        const viewportTop = rect.top;
        const assetToken = extractDomAssetToken(tile);
        const { thumb, thumbType } = extractDomThumb(tile);

        let existing = byExactKey.get(key);
        if (!existing && assetToken) {
          existing = byAssetToken.get(assetToken);
        }
        if (!existing) {
          const prev = prevStepByEl.get(tile);
          // Only treat the same DOM node as the same item if it moved upward in the viewport
          // as scrollTop advanced, proving virtual scroll did not recycle it to a new row.
          if (
            prev &&
            viewportTop < prev.viewportTop &&
            prev.title === title &&
            prev.mediaType === mediaType &&
            Math.abs(prev.left - left) <= 16
          ) {
            existing = prev.entry;
          }
        }
        if (!existing && isPositionKey(key)) {
          existing = entries.find(
            (entry) =>
              isPositionKey(entry.key) &&
              entry.title === title &&
              entry.mediaType === mediaType &&
              Math.abs(entry.left - left) <= 12 &&
              Math.abs(entry.top - top) < Math.max(16, Math.min(entry.height, height) * 0.45),
          );
        }

        if (existing) {
          if (!existing.thumb && thumb) {
            existing.thumb = thumb;
            existing.thumbType = thumbType;
          }
          if (assetToken && !byAssetToken.has(assetToken)) {
            byAssetToken.set(assetToken, existing);
          }
          if (!byExactKey.has(key)) {
            byExactKey.set(key, existing);
          }
        } else {
          existing = { key, title, mediaType, thumb, thumbType, top, left, height };
          entries.push(existing);
          byExactKey.set(key, existing);
          if (assetToken) byAssetToken.set(assetToken, existing);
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
    entries.sort((a, b) => compareKeys(a.key, b.key));
    lastScanEntries = entries.map(({ key, title, mediaType, top, left }) => ({
      key,
      title,
      mediaType,
      top,
      left,
    }));
    return entries.map(({ key, title, mediaType, thumb, thumbType }) => ({
      key,
      title,
      mediaType,
      thumb,
      thumbType,
    }));
  }

  async function scrollToKey(scroller, key) {
    if (!isPositionKey(key)) {
      await callBridge('sync-dom').catch(() => {});
      return downloadableTiles().find((t) => t.dataset.fbdMediaId === key);
    }
    const [top] = parseKey(key);
    scroller.scrollTop = Math.max(0, top - 120);
    await sleep(RENDER_WAIT_MS);
    return downloadableTiles().find((t) => keysMatch(tileKey(t, scroller), key));
  }

  async function locateTileFallback(item) {
    const scroller = getScroller();
    if (!scroller) throw new Error('Media grid not found');
    const atPos = await scrollToKey(scroller, item.key);
    if (atPos && tileTitle(atPos) === item.title) return { tile: atPos, key: item.key };

    if (isPositionKey(item.key)) {
      const [targetTop, targetLeft] = parseKey(item.key);
      const nearby = downloadableTiles()
        .filter(
          (t) =>
            tileTitle(t) === item.title &&
            (!item.mediaType || tileMediaType(t) === item.mediaType),
        )
        .map((t) => {
          const k = tileKey(t, scroller);
          if (!isPositionKey(k)) return null;
          const [tt, tl] = parseKey(k);
          return { tile: t, key: k, dist: Math.abs(tt - targetTop) + Math.abs(tl - targetLeft) };
        })
        .filter(Boolean)
        .sort((a, b) => a.dist - b.dist);
      if (nearby.length && (keysMatch(nearby[0].key, item.key) || nearby[0].dist <= 48)) {
        return { tile: nearby[0].tile, key: item.key };
      }
    }

    const matches = (await scanAllVideos()).filter(
      (v) => v.title === item.title && (!item.mediaType || v.mediaType === item.mediaType),
    );
    if (matches.length !== 1) {
      if (matches.length > 1 && isPositionKey(item.key)) {
        const [targetTop, targetLeft] = parseKey(item.key);
        const posMatches = matches
          .filter((v) => isPositionKey(v.key))
          .sort((a, b) => {
            const [at, al] = parseKey(a.key);
            const [bt, bl] = parseKey(b.key);
            return (
              Math.abs(at - targetTop) +
              Math.abs(al - targetLeft) -
              (Math.abs(bt - targetTop) + Math.abs(bl - targetLeft))
            );
          });
        if (posMatches.length) {
          const tile = await scrollToKey(scroller, posMatches[0].key);
          if (tile) return { tile, key: posMatches[0].key };
        }
      }
      throw new Error('The grid layout changed and this item could not be identified');
    }
    const tile = await scrollToKey(scroller, matches[0].key);
    if (!tile) throw new Error('Media tile not found');
    return { tile, key: matches[0].key };
  }

  // Primary trigger: invoke Flow's internal service directly via `page-bridge.js`
  // (zero hover, zero menu popup, zero scrolling).
  // Fallback: click through Flow's menu if internal bridge fails.
  async function trigger(item, resolution) {
    try {
      return await callBridge('trigger', {
        key: item.key,
        title: item.title,
        mediaType: item.mediaType,
        resolution,
      });
    } catch (bridgeErr) {
      // If the bridge reported a plan/availability error, surface it directly
      // rather than falling back to clicking the disabled menu item.
      const msg = String(bridgeErr?.message || bridgeErr);
      if (/isn't available|not available|plan|upgrade|seconds/i.test(msg)) {
        throw bridgeErr;
      }
    }

    const { tile, key } = await locateTileFallback(item);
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
    return { key };
  }

  // ---------------------------------------------------------------------------
  // Port to the side panel
  // ---------------------------------------------------------------------------

  /** @type {chrome.runtime.Port | null} */
  let port = null;
  let view = { selected: new Set(), statuses: new Map(), locked: false };

  const resetView = () => {
    view = { selected: new Set(), statuses: new Map(), locked: false };
  };

  chrome.runtime.onConnect.addListener((p) => {
    if (p.name !== PORT_NAME) return;
    if (port) port.disconnect();
    port = p;
    resetView();
    document.body.classList.add('fbd-active');
    p.onMessage.addListener((msg) => handleMessage(p, msg));
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      port = null;
      resetView();
      document.body.classList.remove('fbd-active');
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
      else if (msg.type === 'trigger') result = await trigger(msg.item, msg.resolution);
      else throw new Error(`Unknown request: ${msg.type}`);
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
  // In-grid checkboxes, status outlines & Alt/Option+Click selection
  // ---------------------------------------------------------------------------

  const CHECK_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

  function toggleTileSelection(tile) {
    if (!port || view.locked) return;
    const scroller = getScroller();
    if (!scroller) return;
    const title = tileTitle(tile);
    const mediaType = tileMediaType(tile);
    const key = resolveCanonicalKey(tileKey(tile, scroller), title, mediaType);
    if (!key) return;

    const nextChecked = !view.selected.has(key);
    if (nextChecked) {
      view.selected.add(key);
      tile.dataset.fbdSelected = 'true';
    } else {
      view.selected.delete(key);
      delete tile.dataset.fbdSelected;
    }

    const cb = tile.querySelector(':scope > .fbd-check');
    if (cb) cb.setAttribute('aria-checked', String(nextChecked));

    const { thumb, thumbType } = extractDomThumb(tile);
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

  function ensureTileCheckbox(tile) {
    let cb = tile.querySelector(':scope > .fbd-check');
    if (cb) return cb;

    cb = document.createElement('button');
    cb.type = 'button';
    cb.className = 'fbd-check';
    cb.setAttribute('role', 'checkbox');
    cb.setAttribute('aria-label', 'Select for batch download');
    cb.title = 'Select for batch download';
    cb.innerHTML = CHECK_SVG;

    for (const evt of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'dblclick']) {
      cb.addEventListener(evt, (e) => e.stopPropagation());
    }
    cb.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggleTileSelection(tile);
    });

    tile.appendChild(cb);
    return cb;
  }

  async function syncTiles() {
    if (port) {
      await callBridge('sync-dom').catch(() => {});
    }
    const scroller = getScroller();
    for (const tile of allTiles()) {
      if (!port || !scroller || !isDownloadableTile(tile)) {
        tile.querySelector(':scope > .fbd-check')?.remove();
        delete tile.dataset.fbdSelected;
        delete tile.dataset.fbdStatus;
        continue;
      }

      const title = tileTitle(tile);
      const mediaType = tileMediaType(tile);
      const key = resolveCanonicalKey(tileKey(tile, scroller), title, mediaType);
      const selected = !!key && view.selected.has(key);
      const status = key ? view.statuses.get(key) : '';

      const cb = ensureTileCheckbox(tile);
      const checkedStr = String(selected);
      if (cb.getAttribute('aria-checked') !== checkedStr) {
        cb.setAttribute('aria-checked', checkedStr);
      }
      if (cb.disabled !== view.locked) {
        cb.disabled = view.locked;
      }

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

  // Support Alt/Option + Click anywhere on a downloadable tile as a quick shortcut.
  for (const evtName of ['pointerdown', 'mousedown', 'click']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (!port || view.locked || !e.altKey) return;
        const tile = e.target?.closest?.('flow-grid-tile-container');
        if (!tile || !isDownloadableTile(tile)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (evtName !== 'click') return;
        toggleTileSelection(tile);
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
  window.addEventListener('resize', () => {
    if (!port) return;
    // Only notify layout-changed if tiles are still using position keys instead of media IDs.
    const anyPosKey = [...view.selected].some(isPositionKey);
    if (anyPosKey) {
      port.postMessage({ type: 'layout-changed' });
    } else {
      scheduleSync();
    }
  });
})();
