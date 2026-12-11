// Flow Batch Downloader — MAIN-world bridge.
//
// Runs inside the Flow page's JS context so it can read Angular's LView tree
// and invoke Flow's internal download/upscale service (`_.IP.prototype.Eu`)
// directly—without scrolling the viewport, hovering tiles, or opening DOM
// context menus.

(() => {
  'use strict';

  if (window.__fbdBridgeLoaded) return;
  window.__fbdBridgeLoaded = true;

  const REQ_EVENT = 'fbd:bridge-req';
  const RES_EVENT = 'fbd:bridge-res';
  const ASYNC_ERR_EVENT = 'fbd:bridge-async-err';
  const TRIGGER_SETTLE_GRACE_MS = 250;

  const getNs = () => window.default_AiSandboxAngularFrontend;

  function bridgeError(message, { fallbackable = false } = {}) {
    const err = new Error(message);
    err.fallbackable = fallbackable;
    return err;
  }

  // Invoke Flow's internal download/upscale method without blocking the RPC on
  // a 1-2 minute server-side upscale. Wait briefly to surface immediate errors,
  // then return control so the side panel tracks the browser download itself.
  async function invokeDownloadService(invokeFn, triggerId) {
    let ret;
    try {
      ret = invokeFn();
    } catch (err) {
      throw bridgeError(String(err?.message || err), { fallbackable: false });
    }
    if (!ret || typeof ret.then !== 'function') return;

    let settled = false;
    let rejectedErr = null;
    const watched = Promise.resolve(ret).then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        rejectedErr = err;
        throw err;
      },
    );

    await Promise.race([
      watched.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, TRIGGER_SETTLE_GRACE_MS)),
    ]);

    if (settled) {
      if (rejectedErr) {
        throw bridgeError(String(rejectedErr?.message || rejectedErr), {
          fallbackable: false,
        });
      }
      return;
    }

    // Still running asynchronously in Flow (upscaling / fetching). Avoid an
    // unhandled rejection and surface late failures scoped to this triggerId.
    watched.catch((err) => {
      window.dispatchEvent(
        new CustomEvent(ASYNC_ERR_EVENT, {
          detail: {
            triggerId: triggerId || 0,
            error: String(err?.message || err),
          },
        }),
      );
    });
  }

  // Capture the LView associated with a `flow-grid-tile-container` element by
  // intercepting Angular's context-restore helper (`_.u`) during a synthetic,
  // side-effect-free `drop` event that we abort immediately via a sentinel.
  function captureTileLView(tileEl) {
    const _ = getNs();
    if (!_ || typeof _.u !== 'function' || !tileEl) return null;
    const origU = _.u;
    let captured = null;
    const sentinel = { __fbdStop: true };
    _.u = function (lView) {
      captured = lView;
      throw sentinel;
    };
    try {
      tileEl.dispatchEvent(new DragEvent('drop', { bubbles: false, cancelable: true }));
    } catch (err) {
      if (err !== sentinel) {
        // Ignore unexpected errors and restore `_.u`.
      }
    } finally {
      _.u = origU;
    }
    return captured;
  }

  function isMediaTileObject(obj) {
    return (
      !!obj &&
      typeof obj === 'object' &&
      (obj.type === 'VIDEO' || obj.type === 'IMAGE') &&
      typeof obj.primaryMediaId === 'string' &&
      obj.primaryMediaId.length > 0
    );
  }

  function findTileDetails(tile) {
    if (!tile || typeof tile !== 'object') return null;
    if (
      tile.Db &&
      typeof tile.Db === 'object' &&
      ('Tc' in tile.Db || 'Yb' in tile.Db || 'prompt' in tile.Db)
    ) {
      return tile.Db;
    }
    for (const val of Object.values(tile)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      if (typeof val.prompt === 'string') return val;
      for (const inner of Object.values(val)) {
        if (typeof inner === 'string' && (inner === 'success' || inner.includes('/asb/'))) {
          return val;
        }
      }
    }
    return tile.Db && typeof tile.Db === 'object' ? tile.Db : null;
  }

  // Extract the tile model (`Oa`) and parent `flow-project-page` component
  // instance from a captured tile LView.
  function resolveFromTileElement(tileEl) {
    const lView = captureTileLView(tileEl);
    if (!lView) return null;

    let tileData = null;
    let pageComp = null;
    let cur = lView;
    for (let depth = 0; depth < 12 && cur; depth++) {
      const ctx = cur[8];
      if (ctx && typeof ctx === 'object') {
        if (!tileData && depth <= 2) {
          if (isMediaTileObject(ctx.Oa)) {
            tileData = ctx.Oa;
          } else if (depth <= 1) {
            for (const val of Object.values(ctx)) {
              if (isMediaTileObject(val)) {
                tileData = val;
                break;
              }
            }
          }
        }
        if (
          !pageComp &&
          typeof ctx.OA === 'function' &&
          ctx.Ya &&
          typeof ctx.Ya.Eu === 'function'
        ) {
          pageComp = ctx;
        }
      }
      cur = cur[14];
    }
    return { tileData, pageComp };
  }

  function getPageComponent() {
    const tiles = document.querySelectorAll('flow-grid-tile-container');
    for (const tileEl of tiles) {
      const res = resolveFromTileElement(tileEl);
      if (res?.pageComp) return res.pageComp;
    }
    return null;
  }

  function isDownloadableMediaData(tile) {
    if (!isMediaTileObject(tile) || tile.wb) return false;
    const details = findTileDetails(tile);
    if (!details) return false;
    if (typeof details.Tc === 'string') return details.Tc === 'success';
    return Object.values(details).includes('success');
  }

  function getTileTitle(tile) {
    const details = findTileDetails(tile);
    return (tile?.displayName || details?.prompt || '').trim() || '(untitled)';
  }

  function getTileThumb(tile) {
    const details = findTileDetails(tile);
    let raw = typeof details?.Yb === 'string' ? details.Yb : '';
    if (!raw && details) {
      raw = Object.values(details).find((v) => typeof v === 'string' && v.includes('/asb/')) || '';
    }
    if (!raw) return { thumb: '', thumbType: '' };
    const normalized = raw.replace(
      'https://lh3.googleusercontent.com/asb/',
      'https://flow.google.com/asb/',
    );
    if (tile.type === 'VIDEO') {
      const url = normalized.includes('=') ? normalized : `${normalized}=mm,22,15`;
      return { thumb: url, thumbType: 'video' };
    }
    const url = normalized.includes('=') ? normalized : `${normalized}=s160-rw`;
    return { thumb: url, thumbType: 'image' };
  }

  // Stamp `data-fbd-media-id`, `data-fbd-title`, and `data-fbd-media-type`
  // onto rendered DOM tiles so the isolated-world content script can identify
  // them without depending on scroll coordinates.
  function syncDomTileAttributes() {
    const tiles = [...document.querySelectorAll('flow-grid-tile-container')];
    const resolved = tiles.map((tileEl) => {
      if (!tileEl.querySelector('flow-video-tile, flow-image-tile')) {
        return { tileEl, data: null };
      }
      const res = resolveFromTileElement(tileEl);
      const data = res?.tileData;
      return {
        tileEl,
        data: data && isDownloadableMediaData(data) ? data : null,
      };
    });

    const matched = resolved.filter((entry) => entry.data);
    const uniqueIds = new Set(matched.map((entry) => entry.data.primaryMediaId));
    if (matched.length >= 2 && uniqueIds.size === 1) {
      // Guard against an ancestor/shared media object leaking onto every tile.
      for (const { tileEl } of resolved) {
        delete tileEl.dataset.fbdMediaId;
        delete tileEl.dataset.fbdTitle;
        delete tileEl.dataset.fbdMediaType;
      }
      return { stamped: 0 };
    }

    let stamped = 0;
    for (const { tileEl, data } of resolved) {
      if (data) {
        tileEl.dataset.fbdMediaId = data.primaryMediaId;
        tileEl.dataset.fbdTitle = getTileTitle(data);
        tileEl.dataset.fbdMediaType = data.type;
        stamped++;
      } else {
        delete tileEl.dataset.fbdMediaId;
        delete tileEl.dataset.fbdTitle;
        delete tileEl.dataset.fbdMediaType;
      }
    }
    return { stamped };
  }

  // Return all downloadable videos & images in the current project view directly
  // from Angular's in-memory state (`pageComp.OA()`), in grid order, without
  // scrolling the page.
  function scanMedia() {
    syncDomTileAttributes();
    const pageComp = getPageComponent();
    if (!pageComp) {
      throw new Error('Media grid not ready. Make sure a project is open in Flow.');
    }
    const allItems = pageComp.OA?.() || [];
    const media = [];
    const seen = new Set();
    for (const item of allItems) {
      if (!isDownloadableMediaData(item)) continue;
      const key = item.primaryMediaId;
      if (seen.has(key)) continue;
      seen.add(key);
      const { thumb, thumbType } = getTileThumb(item);
      media.push({
        key,
        title: getTileTitle(item),
        mediaType: item.type,
        thumb,
        thumbType,
      });
    }
    return media;
  }

  function findMediaData(pageComp, mediaId, title, mediaType, excludeKeys = []) {
    const seen = new Set();
    const allItems = [];
    for (const item of [...(pageComp.OA?.() || []), ...(pageComp.ua?.() || [])]) {
      if (!isDownloadableMediaData(item) || seen.has(item.primaryMediaId)) continue;
      seen.add(item.primaryMediaId);
      allItems.push(item);
    }
    let match = allItems.find((t) => t.primaryMediaId === mediaId);
    if (!match && title) {
      const excluded = new Set(excludeKeys);
      const byTitle = allItems.filter(
        (t) =>
          !excluded.has(t.primaryMediaId) &&
          (!mediaType || t.type === mediaType) &&
          getTileTitle(t) === title,
      );
      if (byTitle.length === 1) match = byTitle[0];
    }
    return match || null;
  }

  // Trigger Flow's internal download / upscale pipeline directly via
  // `ipService.Eu(...)` (video) or `ipService.Xx(...)` (image), bypassing all
  // hover overlays and menus.
  async function triggerMediaDownload({
    key,
    title,
    mediaType,
    resolution,
    excludeKeys = [],
    triggerId = 0,
  }) {
    const _ = getNs();
    const pageComp = getPageComponent();
    if (!_ || !pageComp || !pageComp.Ya) {
      throw bridgeError('Flow internal download service unavailable', {
        fallbackable: true,
      });
    }
    const ipService = pageComp.Ya;
    const tile = findMediaData(pageComp, key, title, mediaType, excludeKeys);
    if (!tile) {
      throw bridgeError('Media item not found in project state', {
        fallbackable: true,
      });
    }

    const isUserUploaded =
      typeof pageComp.o4 === 'function' ? !!pageComp.o4(tile) : false;

    if (tile.type === 'IMAGE') {
      const isUpsampleSupported =
        !isUserUploaded &&
        typeof ipService.qg === 'function' &&
        !!ipService.qg({ wd: tile.Db?.wd, nba: tile.Db?.Tb });

      if (typeof _.uec === 'function') {
        const options = _.uec(ipService, isUpsampleSupported);
        const chosenOption = options.find((opt) => opt.resolution === resolution);
        if (!chosenOption) {
          throw bridgeError(`${resolution} option is not available for this image`, {
            fallbackable: false,
          });
        }
        if (!chosenOption.Yc) {
          throw bridgeError(`${resolution} isn't available for this image on your plan`, {
            fallbackable: false,
          });
        }
      } else if (!['1K', '2K', '4K'].includes(resolution)) {
        throw bridgeError(`Unsupported image resolution: ${resolution}`, {
          fallbackable: false,
        });
      }

      if (typeof ipService.Xx !== 'function') {
        throw bridgeError('Flow image download service unavailable', {
          fallbackable: true,
        });
      }

      const description =
        (tile.displayName || tile.Db?.prompt || title || 'image').trim() || 'image';

      await invokeDownloadService(
        () =>
          ipService.Xx({
            mediaId: tile.primaryMediaId,
            description,
            resolution,
          }),
        triggerId,
      );

      return { key: tile.primaryMediaId, mediaId: tile.primaryMediaId };
    }

    if (typeof ipService.Eu !== 'function') {
      throw bridgeError('Flow video download service unavailable', {
        fallbackable: true,
      });
    }

    const currentRes =
      (typeof pageComp.Ova === 'function' ? pageComp.Ova(tile) : tile.Db?.resolution) ?? 1;
    const isUpsampleSupported =
      !isUserUploaded &&
      (typeof _.c0 === 'function' ? !!_.c0(tile.Db) : true);
    const durationSec = tile.Db?.Hf;
    const trimBounds =
      typeof pageComp.Nva === 'function' ? pageComp.Nva(tile.Db) : undefined;

    let chosenOption = null;
    if (typeof _.g0 === 'function') {
      const options = _.g0(ipService, {
        uq: currentRes,
        qg: isUpsampleSupported,
        ep: durationSec,
      });
      chosenOption = options.find((opt) => opt.label === resolution);
      if (!chosenOption) {
        throw bridgeError(`${resolution} option is not available for this video`, {
          fallbackable: false,
        });
      }
      if (!chosenOption.Yc) {
        throw bridgeError(
          chosenOption.Yf || `${resolution} isn't available for this video on your plan`,
          { fallbackable: false },
        );
      }
    } else {
      const resMap = { '270p': 'gif', '720p': 1, '1080p': 2, '4K': 3 };
      const mapped = resMap[resolution];
      if (mapped === undefined) {
        throw bridgeError(`Unsupported resolution: ${resolution}`, {
          fallbackable: false,
        });
      }
      chosenOption = { resolution: mapped };
    }

    const description =
      (tile.displayName || tile.Db?.prompt || title || 'video').trim() || 'video';

    await invokeDownloadService(
      () =>
        ipService.Eu({
          mediaId: tile.primaryMediaId,
          description,
          resolution: chosenOption.resolution,
          Mk: chosenOption.Mk,
          Ue: trimBounds,
        }),
      triggerId,
    );

    return { key: tile.primaryMediaId, mediaId: tile.primaryMediaId };
  }

  window.addEventListener(REQ_EVENT, async (event) => {
    const detail = event.detail;
    if (!detail || detail.id == null) return;
    const { id, type, payload } = detail;
    try {
      let result;
      if (type === 'sync-dom') {
        result = syncDomTileAttributes();
      } else if (type === 'scan') {
        result = scanMedia();
      } else if (type === 'trigger') {
        result = await triggerMediaDownload(payload);
      } else {
        throw new Error(`Unknown bridge command: ${type}`);
      }
      window.dispatchEvent(new CustomEvent(RES_EVENT, { detail: { id, result } }));
    } catch (err) {
      window.dispatchEvent(
        new CustomEvent(RES_EVENT, {
          detail: {
            id,
            error: String(err?.message || err),
            fallbackable: Boolean(err?.fallbackable),
          },
        }),
      );
    }
  });
})();
