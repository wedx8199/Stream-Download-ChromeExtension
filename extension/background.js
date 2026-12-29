import {
  buildDownloadFilename,
  extractVideoFromWebRequest,
  isHttpUrl,
  mergeVideoRecord
} from './lib/media-utils.js';

const STORAGE_KEY = 'tabVideosMap';
const MAX_VIDEOS_PER_TAB = 50;
const BADGE_COLOR = '#2563eb';
const OFFSCREEN_PATH = 'offscreen.html';

/** @type {Map<number, Map<string, object>>} */
const tabVideos = new Map();
/** @type {Map<number, string>} */
const blobDownloads = new Map();
let hydrated = false;
let hydratePromise = null;
let creatingOffscreen = null;

/**
 * Ensures the offscreen document exists for assembling adaptive stream blobs.
 */
async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) {
      return;
    }
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['BLOBS'],
    justification: 'Fetch and assemble HLS/DASH stream segments into a Blob for download.'
  });
  try {
    await creatingOffscreen;
  } catch (err) {
    // Ignore if another call already created the single offscreen document.
    if (!String(err?.message || '').includes('Only a single offscreen')) {
      throw err;
    }
  } finally {
    creatingOffscreen = null;
  }
}

// Revoke offscreen Blob URLs once Chrome finishes or interrupts the download.
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !blobDownloads.has(delta.id)) {
    return;
  }
  const state = delta.state?.current;
  if (state === 'complete' || state === 'interrupted') {
    const blobUrl = blobDownloads.get(delta.id);
    blobDownloads.delete(delta.id);
    chrome.runtime
      .sendMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_REVOKE_BLOB_URL',
        blobUrl
      })
      .catch(() => {
        // Offscreen document may already be closed.
      });
  }
});

/**
 * Loads persisted per-tab video records from chrome.storage.session so
 * MV3 service worker restarts do not lose detected videos.
 */
async function ensureHydrated() {
  if (hydrated) {
    return;
  }
  if (!hydratePromise) {
    hydratePromise = (async () => {
      try {
        const stored = await chrome.storage.session.get(STORAGE_KEY);
        const raw = stored?.[STORAGE_KEY];
        if (raw && typeof raw === 'object') {
          for (const [tabIdStr, list] of Object.entries(raw)) {
            const tabId = Number(tabIdStr);
            if (!Number.isInteger(tabId) || !Array.isArray(list)) {
              continue;
            }
            const urlMap = new Map();
            for (const item of list) {
              if (item && isHttpUrl(item.url)) {
                urlMap.set(item.url, item);
              }
            }
            if (urlMap.size > 0) {
              tabVideos.set(tabId, urlMap);
            }
          }
        }
      } catch (err) {
        console.warn('Failed to hydrate session storage:', err);
      } finally {
        hydrated = true;
      }
    })();
  }
  await hydratePromise;
}

/**
 * Persists the in-memory per-tab video cache to chrome.storage.session.
 */
async function persistState() {
  const serialized = {};
  for (const [tabId, urlMap] of tabVideos.entries()) {
    if (urlMap.size > 0) {
      serialized[String(tabId)] = Array.from(urlMap.values());
    }
  }
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: serialized });
  } catch (err) {
    console.warn('Failed to persist session storage:', err);
  }
}

/**
 * Updates the toolbar badge count for a specific tab.
 * @param {number} tabId
 * @param {number} count
 */
async function updateBadge(tabId, count) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    return;
  }
  const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    // Tab may have closed before badge update completed.
  }
}

/**
 * Records a network-detected direct video URL for the given tab.
 * @param {number} tabId
 * @param {object} video
 */
async function recordVideo(tabId, video) {
  await ensureHydrated();

  let urlMap = tabVideos.get(tabId);
  if (!urlMap) {
    urlMap = new Map();
    tabVideos.set(tabId, urlMap);
  }

  if (urlMap.has(video.url)) {
    urlMap.set(video.url, mergeVideoRecord(urlMap.get(video.url), video));
  } else {
    // Evict oldest entry if cap reached.
    if (urlMap.size >= MAX_VIDEOS_PER_TAB) {
      const oldestKey = urlMap.keys().next().value;
      if (oldestKey) {
        urlMap.delete(oldestKey);
      }
    }
    urlMap.set(video.url, video);
  }

  await persistState();
  await updateBadge(tabId, urlMap.size);
}

/**
 * Clears detected videos for a tab (e.g. on navigation or close).
 * @param {number} tabId
 * @param {boolean} resetBadge
 */
async function clearTab(tabId, resetBadge = true) {
  await ensureHydrated();
  if (tabVideos.delete(tabId)) {
    await persistState();
  }
  if (resetBadge) {
    await updateBadge(tabId, 0);
  }
}

// Passively inspect response headers for direct HTML5 video files.
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) {
      return;
    }
    const video = extractVideoFromWebRequest(details);
    if (video) {
      void recordVideo(details.tabId, video);
    }
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders']
);

// Reset per-tab video list when the tab reloads or navigates to a new page.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    void clearTab(tabId, true);
  }
});

// Clean up storage when a tab is closed.
chrome.tabs.onRemoved.addListener((tabId) => {
  void clearTab(tabId, false);
});

// Handle messages from the popup UI.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  if (message.type === 'GET_TAB_VIDEOS') {
    (async () => {
      await ensureHydrated();
      const urlMap = tabVideos.get(message.tabId);
      sendResponse({
        ok: true,
        videos: urlMap ? Array.from(urlMap.values()) : []
      });
    })();
    return true;
  }

  if (message.type === 'CLEAR_TAB_VIDEOS') {
    (async () => {
      await clearTab(message.tabId, true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'SYNC_BADGE') {
    (async () => {
      await updateBadge(message.tabId, Number(message.count) || 0);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'DOWNLOAD_VIDEO') {
    (async () => {
      const video = message.video;
      if (!video || !isHttpUrl(video.url)) {
        sendResponse({ ok: false, error: 'Invalid video URL.' });
        return;
      }

      if (video.isAdaptive && (video.streamType === 'hls' || video.streamType === 'dash')) {
        try {
          await ensureOffscreenDocument();
          const streamResult = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'OFFSCREEN_DOWNLOAD_STREAM',
            downloadKey: message.downloadKey || video.url,
            url: video.url,
            streamType: video.streamType
          });

          if (!streamResult?.ok || !streamResult.blobUrl) {
            sendResponse({
              ok: false,
              error: streamResult?.error || 'Adaptive stream download failed.'
            });
            return;
          }

          const filename = buildDownloadFilename(
            { ...video, ext: streamResult.ext || video.ext },
            message.pageTitle || ''
          );
          const downloadId = await chrome.downloads.download({
            url: streamResult.blobUrl,
            filename,
            saveAs: Boolean(message.saveAs),
            conflictAction: 'uniquify'
          });
          blobDownloads.set(downloadId, streamResult.blobUrl);
          sendResponse({ ok: true, downloadId, filename });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : 'Adaptive stream download failed.'
          });
        }
        return;
      }

      const filename = buildDownloadFilename(video, message.pageTitle || '');
      try {
        const downloadId = await chrome.downloads.download({
          url: video.url,
          filename,
          saveAs: Boolean(message.saveAs),
          conflictAction: 'uniquify'
        });
        sendResponse({ ok: true, downloadId, filename });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Download failed.'
        });
      }
    })();
    return true;
  }

  return false;
});
