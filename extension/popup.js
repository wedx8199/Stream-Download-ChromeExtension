import {
  buildDownloadFilename,
  formatBytes,
  formatDuration,
  getHostname,
  isHttpUrl,
  mergeVideoLists,
  normalizeDomVideoEntry
} from './lib/media-utils.js';

const SAVE_AS_KEY = 'saveAsPreference';

const videoListEl = document.getElementById('video-list');
const videoCountEl = document.getElementById('video-count');
const emptyStateEl = document.getElementById('empty-state');
const emptyTitleEl = document.getElementById('empty-title');
const emptyDescEl = document.getElementById('empty-desc');
const statusBannerEl = document.getElementById('status-banner');
const refreshBtn = document.getElementById('refresh-btn');
const saveAsToggle = document.getElementById('save-as-toggle');

let currentTab = null;
/** @type {Map<string, HTMLButtonElement>} */
const activeDownloadButtons = new Map();

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== 'STREAM_PROGRESS') {
    return;
  }
  const btn = activeDownloadButtons.get(message.downloadKey);
  if (!btn) {
    return;
  }
  if (message.status === 'parsing') {
    btn.textContent = 'Parsing…';
  } else if (message.status === 'downloading') {
    const pct =
      message.total > 0 ? Math.round((message.completed / message.total) * 100) : 0;
    btn.textContent = `Fetching ${pct}% (${message.completed}/${message.total})`;
  } else if (message.status === 'assembling') {
    btn.textContent = 'Saving…';
  }
});

/**
 * Executed in the active tab via chrome.scripting.executeScript to discover
 * direct HTML5 <video> and <source> URLs present in the DOM (and open shadow roots).
 * Must be self-contained with no closure references.
 */
function scanDocumentForVideos() {
  const results = [];
  const seen = new Set();
  let blobCount = 0;

  const resolveUrl = (raw) => {
    if (!raw || typeof raw !== 'string') {
      return '';
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('blob:')) {
      return 'blob:';
    }
    try {
      const parsed = new URL(trimmed, document.baseURI);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {
      return '';
    }
    return '';
  };

  const inspectRoot = (root) => {
    const videos = root.querySelectorAll('video');
    for (const video of videos) {
      const title =
        video.getAttribute('title') ||
        video.getAttribute('aria-label') ||
        video.getAttribute('data-title') ||
        '';

      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;

      const candidates = [];
      if (video.currentSrc) {
        candidates.push({ raw: video.currentSrc, type: '' });
      }
      if (video.getAttribute('src')) {
        candidates.push({ raw: video.getAttribute('src'), type: '' });
      }
      for (const source of video.querySelectorAll('source')) {
        const src = source.getAttribute('src');
        if (src) {
          candidates.push({ raw: src, type: source.getAttribute('type') || '' });
        }
      }

      let foundDirectForElement = false;
      let sawBlobForElement = false;

      for (const candidate of candidates) {
        const resolved = resolveUrl(candidate.raw);
        if (resolved === 'blob:') {
          sawBlobForElement = true;
          continue;
        }
        if (resolved && !seen.has(resolved)) {
          seen.add(resolved);
          foundDirectForElement = true;
          results.push({
            url: resolved,
            type: candidate.type,
            width,
            height,
            duration,
            title
          });
        }
      }

      if (!foundDirectForElement && sawBlobForElement) {
        blobCount += 1;
      }
    }

    // Walk open shadow DOM trees so web components with <video> are also detected.
    const allElements = root.querySelectorAll('*');
    for (const el of allElements) {
      if (el.shadowRoot) {
        inspectRoot(el.shadowRoot);
      }
    }
  };

  inspectRoot(document);
  return { videos: results, blobCount };
}

function showBanner(text, isError = false) {
  if (!text) {
    statusBannerEl.classList.add('hidden');
    statusBannerEl.classList.remove('error');
    statusBannerEl.textContent = '';
    return;
  }
  statusBannerEl.textContent = text;
  statusBannerEl.classList.toggle('error', isError);
  statusBannerEl.classList.remove('hidden');
}

function showEmptyState(title, description) {
  videoListEl.replaceChildren();
  emptyTitleEl.textContent = title;
  emptyDescEl.textContent = description;
  emptyStateEl.classList.remove('hidden');
}

function renderVideos(videos, pageTitle) {
  videoListEl.replaceChildren();
  emptyStateEl.classList.add('hidden');

  for (const video of videos) {
    const filename = buildDownloadFilename(video, pageTitle);
    const li = document.createElement('li');
    li.className = 'video-card';

    const header = document.createElement('div');
    header.className = 'video-header';

    const titleEl = document.createElement('p');
    titleEl.className = 'video-name';
    titleEl.textContent = filename;
    titleEl.title = video.url;

    const badge = document.createElement('span');
    badge.className = video.isAdaptive ? 'format-badge adaptive' : 'format-badge';
    badge.textContent = video.formatLabel || 'VIDEO';

    header.append(titleEl, badge);

    const meta = document.createElement('div');
    meta.className = 'video-meta';

    const metaItems = [];
    if (video.size) {
      metaItems.push(formatBytes(video.size));
    }
    if (video.width && video.height) {
      metaItems.push(`${video.width}×${video.height}`);
    }
    if (video.duration) {
      metaItems.push(formatDuration(video.duration));
    }
    const host = getHostname(video.url);
    if (host) {
      metaItems.push(host);
    }

    for (const label of metaItems) {
      const span = document.createElement('span');
      span.className = 'meta-item';
      span.textContent = label;
      meta.appendChild(span);
    }

    const actions = document.createElement('div');
    actions.className = 'video-actions';

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'btn-primary';
    downloadBtn.textContent = 'Download';
    downloadBtn.addEventListener('click', () => handleDownload(video, downloadBtn, pageTitle));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary';
    copyBtn.textContent = 'Copy URL';
    copyBtn.addEventListener('click', () => handleCopyUrl(video.url, copyBtn));

    actions.append(downloadBtn, copyBtn);
    li.append(header, meta, actions);
    videoListEl.appendChild(li);
  }
}

async function handleDownload(video, button, pageTitle) {
  const originalLabel = button.textContent;
  const downloadKey = video.url;
  button.disabled = true;
  button.textContent = video.isAdaptive ? 'Parsing…' : 'Starting…';
  activeDownloadButtons.set(downloadKey, button);
  showBanner('');

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_VIDEO',
      downloadKey,
      video,
      pageTitle,
      saveAs: saveAsToggle.checked
    });

    if (response?.ok) {
      button.textContent = 'Downloading';
      setTimeout(() => {
        button.disabled = false;
        button.textContent = originalLabel;
      }, 1600);
    } else {
      button.disabled = false;
      button.textContent = originalLabel;
      showBanner(response?.error || 'Could not start download.', true);
    }
  } catch (err) {
    button.disabled = false;
    button.textContent = originalLabel;
    showBanner(err instanceof Error ? err.message : 'Download failed.', true);
  } finally {
    activeDownloadButtons.delete(downloadKey);
  }
}

async function handleCopyUrl(url, button) {
  const originalLabel = button.textContent;
  try {
    await navigator.clipboard.writeText(url);
    button.textContent = 'Copied';
    setTimeout(() => {
      button.textContent = originalLabel;
    }, 1400);
  } catch {
    showBanner('Unable to copy URL to clipboard.', true);
  }
}

async function loadPreferences() {
  try {
    const stored = await chrome.storage.local.get(SAVE_AS_KEY);
    saveAsToggle.checked = Boolean(stored?.[SAVE_AS_KEY]);
  } catch {
    saveAsToggle.checked = false;
  }
}

async function scanActiveTab() {
  showBanner('');
  videoCountEl.textContent = 'Scanning…';

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs[0] || null;

  if (!currentTab || typeof currentTab.id !== 'number') {
    videoCountEl.textContent = '0 found';
    showEmptyState('No active tab', 'Switch to a web page with a video to scan.');
    return;
  }

  const tabUrl = currentTab.url || '';
  if (!isHttpUrl(tabUrl)) {
    videoCountEl.textContent = '0 found';
    showEmptyState(
      'Page not supported',
      'Chrome extensions cannot scan internal browser or Web Store pages.'
    );
    return;
  }

  // 1. Fetch direct videos already observed via webRequest.
  let networkVideos = [];
  try {
    const bgResponse = await chrome.runtime.sendMessage({
      type: 'GET_TAB_VIDEOS',
      tabId: currentTab.id
    });
    if (bgResponse?.ok && Array.isArray(bgResponse.videos)) {
      networkVideos = bgResponse.videos;
    }
  } catch {
    networkVideos = [];
  }

  // 2. Scan DOM <video> / <source> elements in all frames.
  let domVideos = [];
  let blobCount = 0;
  try {
    const frameResults = await chrome.scripting.executeScript({
      target: { tabId: currentTab.id, allFrames: true },
      func: scanDocumentForVideos
    });
    for (const frame of frameResults || []) {
      const payload = frame?.result;
      if (!payload) {
        continue;
      }
      blobCount += Number(payload.blobCount) || 0;
      for (const rawEntry of payload.videos || []) {
        const normalized = normalizeDomVideoEntry(rawEntry);
        if (normalized) {
          domVideos.push(normalized);
        }
      }
    }
  } catch {
    // Some pages (e.g., Chrome Web Store or sandboxed pages) block scripting; network results still apply.
  }

  const merged = mergeVideoLists(networkVideos, domVideos);
  videoCountEl.textContent = `${merged.length} found`;

  // Sync toolbar badge with merged count.
  try {
    await chrome.runtime.sendMessage({
      type: 'SYNC_BADGE',
      tabId: currentTab.id,
      count: merged.length
    });
  } catch {
    // Ignore badge sync errors.
  }

  const hasAdaptive = merged.some((v) => v.isAdaptive);

  if (merged.length > 0) {
    renderVideos(merged, currentTab.title || '');
    if (blobCount > 0 && !hasAdaptive) {
      showBanner(
        'A blob/MSE player was detected. Play or reload the page if its HLS/DASH stream has not appeared yet.'
      );
    }
    return;
  }

  if (blobCount > 0) {
    showEmptyState(
      'Adaptive stream not captured yet',
      'This page uses a blob/MSE player. Start playing or reload the page so its HLS (.m3u8) or DASH (.mpd) manifest can be detected, then click Refresh.'
    );
    return;
  }

  showEmptyState(
    'No downloadable videos found',
    'Start playing a video or adaptive stream (MP4, WebM, HLS, DASH) on this page, then click Refresh.'
  );
}

saveAsToggle.addEventListener('change', async () => {
  try {
    await chrome.storage.local.set({ [SAVE_AS_KEY]: saveAsToggle.checked });
  } catch {
    // Ignore storage error.
  }
});

refreshBtn.addEventListener('click', () => {
  void scanActiveTab();
});

async function init() {
  try {
    await loadPreferences();
    await scanActiveTab();
  } catch (err) {
    videoCountEl.textContent = '0 found';
    showBanner(err instanceof Error ? err.message : 'Unable to scan this tab.', true);
  }
}

void init();
