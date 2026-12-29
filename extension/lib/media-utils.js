/**
 * Pure media detection, URL validation, metadata parsing, and filename utilities.
 * Supports direct HTML5 video files and unencrypted adaptive streams (HLS/DASH).
 */

export const SUPPORTED_MIME_TYPES = Object.freeze({
  'video/mp4': { ext: 'mp4', label: 'MP4' },
  'video/webm': { ext: 'webm', label: 'WEBM' },
  'video/ogg': { ext: 'ogv', label: 'OGG' },
  'video/quicktime': { ext: 'mov', label: 'MOV' },
  'video/x-matroska': { ext: 'mkv', label: 'MKV' },
  'video/x-m4v': { ext: 'm4v', label: 'M4V' },
  'video/m4v': { ext: 'm4v', label: 'M4V' },
  'video/3gpp': { ext: '3gp', label: '3GP' },
  'video/mpeg': { ext: 'mpeg', label: 'MPEG' }
});

export const SUPPORTED_EXTENSIONS = Object.freeze({
  mp4: { ext: 'mp4', label: 'MP4', mimeType: 'video/mp4' },
  webm: { ext: 'webm', label: 'WEBM', mimeType: 'video/webm' },
  ogv: { ext: 'ogv', label: 'OGG', mimeType: 'video/ogg' },
  ogg: { ext: 'ogv', label: 'OGG', mimeType: 'video/ogg' },
  mov: { ext: 'mov', label: 'MOV', mimeType: 'video/quicktime' },
  mkv: { ext: 'mkv', label: 'MKV', mimeType: 'video/x-matroska' },
  m4v: { ext: 'm4v', label: 'M4V', mimeType: 'video/x-m4v' },
  '3gp': { ext: '3gp', label: '3GP', mimeType: 'video/3gpp' },
  mpeg: { ext: 'mpeg', label: 'MPEG', mimeType: 'video/mpeg' },
  ts: { ext: 'ts', label: 'TS', mimeType: 'video/mp2t' }
});

export const ADAPTIVE_MIME_TYPES = Object.freeze({
  'application/vnd.apple.mpegurl': { streamType: 'hls', ext: 'mp4', label: 'HLS' },
  'application/x-mpegurl': { streamType: 'hls', ext: 'mp4', label: 'HLS' },
  'audio/mpegurl': { streamType: 'hls', ext: 'mp4', label: 'HLS' },
  'audio/x-mpegurl': { streamType: 'hls', ext: 'mp4', label: 'HLS' },
  'application/mpegurl': { streamType: 'hls', ext: 'mp4', label: 'HLS' },
  'application/dash+xml': { streamType: 'dash', ext: 'mp4', label: 'DASH' }
});

export const ADAPTIVE_EXTENSIONS = Object.freeze({
  m3u8: { streamType: 'hls', ext: 'mp4', label: 'HLS', mimeType: 'application/vnd.apple.mpegurl' },
  mpd: { streamType: 'dash', ext: 'mp4', label: 'DASH', mimeType: 'application/dash+xml' }
});

/** Minimum known full-file size (bytes) for network-detected direct videos to skip tiny probe/init responses. */
export const MIN_NETWORK_VIDEO_BYTES = 10 * 1024;

const SEGMENT_EXTENSION_RE = /\.(m4s|ts|cmfv|cmfa)$/i;
const GENERIC_BASENAMES = new Set([
  'video',
  'media',
  'stream',
  'play',
  'player',
  'index',
  'watch',
  'file',
  'download',
  'content',
  'source',
  'get'
]);

/**
 * Checks whether a string is a valid http: or https: URL.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Normalizes a MIME type header value (strips parameters like charset/codecs).
 * @param {string | null | undefined} value
 * @returns {string}
 */
export function normalizeMimeType(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.split(';')[0].trim().toLowerCase();
}

/**
 * Extracts a lowercase file extension (without leading dot) from a URL pathname.
 * @param {string} rawUrl
 * @returns {string}
 */
export function getExtensionFromUrl(rawUrl) {
  try {
    const { pathname } = new URL(rawUrl);
    const lastSegment = pathname.split('/').pop() || '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
      return '';
    }
    return lastSegment.slice(dotIndex + 1).toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Retrieves a case-insensitive header value from a Chrome webRequest responseHeaders array.
 * @param {Array<{name: string, value?: string}> | undefined} headers
 * @param {string} targetName
 * @returns {string}
 */
export function getHeaderValue(headers, targetName) {
  if (!Array.isArray(headers)) {
    return '';
  }
  const needle = targetName.toLowerCase();
  for (const header of headers) {
    if (header && typeof header.name === 'string' && header.name.toLowerCase() === needle) {
      return typeof header.value === 'string' ? header.value : '';
    }
  }
  return '';
}

/**
 * Parses the total resource size in bytes from Content-Range or Content-Length headers.
 * Prefers Content-Range total size so HTTP 206 partial requests report full file size.
 * @param {Array<{name: string, value?: string}> | undefined} headers
 * @param {number} [statusCode]
 * @returns {number | null}
 */
export function parseTotalSizeFromHeaders(headers, statusCode = 200) {
  const contentRange = getHeaderValue(headers, 'content-range');
  if (contentRange) {
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    if (match) {
      const total = Number.parseInt(match[1], 10);
      if (Number.isFinite(total) && total > 0) {
        return total;
      }
    }
  }

  // Only treat Content-Length as the full file size for non-partial responses.
  if (statusCode !== 206) {
    const contentLength = getHeaderValue(headers, 'content-length');
    if (contentLength) {
      const length = Number.parseInt(contentLength, 10);
      if (Number.isFinite(length) && length > 0) {
        return length;
      }
    }
  }

  return null;
}

/**
 * Extracts a suggested filename from a Content-Disposition header, if present.
 * @param {string} headerValue
 * @returns {string}
 */
export function parseContentDispositionFilename(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) {
    return '';
  }

  // RFC 5987 filename*=UTF-8''...
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(headerValue);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return starMatch[1].trim().replace(/^["']|["']$/g, '');
    }
  }

  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(headerValue);
  if (plainMatch) {
    return (plainMatch[1] || plainMatch[2] || '').trim();
  }

  return '';
}

/**
 * Evaluates a webRequest.onHeadersReceived details object and returns normalized
 * video metadata if it represents a direct, unencrypted HTML5 video file, else null.
 * @param {{ url: string, statusCode?: number, method?: string, responseHeaders?: Array<{name: string, value?: string}> }} details
 * @returns {object | null}
 */
export function extractVideoFromWebRequest(details) {
  if (!details || !isHttpUrl(details.url)) {
    return null;
  }

  if (details.method && details.method.toUpperCase() !== 'GET') {
    return null;
  }

  const statusCode = typeof details.statusCode === 'number' ? details.statusCode : 200;
  if (statusCode < 200 || statusCode >= 300) {
    return null;
  }

  // Skip individual segmented streaming chunks (DASH/HLS segments), but allow manifests (.m3u8/.mpd).
  try {
    const parsedUrl = new URL(details.url);
    if (SEGMENT_EXTENSION_RE.test(parsedUrl.pathname)) {
      return null;
    }
    // Skip byte-range query chunk URLs commonly used by MSE adaptive players.
    const rangeParam = parsedUrl.searchParams.get('range') || '';
    if (/^\d+-\d+$/.test(rangeParam)) {
      return null;
    }
  } catch {
    return null;
  }

  const headers = details.responseHeaders || [];
  const mimeType = normalizeMimeType(getHeaderValue(headers, 'content-type'));
  const urlExt = getExtensionFromUrl(details.url);

  // Check for adaptive stream manifests (HLS .m3u8 / DASH .mpd).
  const adaptiveByMime = ADAPTIVE_MIME_TYPES[mimeType] || null;
  const adaptiveByExt = ADAPTIVE_EXTENSIONS[urlExt] || null;
  const isGenericOrTextMime =
    !mimeType ||
    mimeType === 'application/octet-stream' ||
    mimeType === 'binary/octet-stream' ||
    mimeType === 'text/plain' ||
    mimeType === 'application/xml' ||
    mimeType === 'text/xml';

  const adaptive = adaptiveByMime || (isGenericOrTextMime ? adaptiveByExt : null);
  if (adaptive) {
    return {
      url: details.url,
      mimeType: mimeType || adaptive.mimeType || 'application/octet-stream',
      ext: adaptive.ext,
      formatLabel: adaptive.label,
      streamType: adaptive.streamType,
      isAdaptive: true,
      size: null,
      dispositionName: null,
      width: null,
      height: null,
      duration: null,
      title: null,
      source: 'network',
      detectedAt: Date.now()
    };
  }

  let format = SUPPORTED_MIME_TYPES[mimeType] || null;
  let resolvedMime = mimeType;

  // Fallback to URL extension when server uses generic binary MIME or omits Content-Type.
  if (!format && (!mimeType || mimeType === 'application/octet-stream' || mimeType === 'binary/octet-stream')) {
    const extInfo = SUPPORTED_EXTENSIONS[urlExt];
    if (extInfo && urlExt !== 'ts') {
      format = { ext: extInfo.ext, label: extInfo.label };
      resolvedMime = extInfo.mimeType;
    }
  }

  if (!format) {
    return null;
  }

  const size = parseTotalSizeFromHeaders(headers, statusCode);
  if (size !== null && size < MIN_NETWORK_VIDEO_BYTES) {
    return null;
  }

  const dispositionName = parseContentDispositionFilename(
    getHeaderValue(headers, 'content-disposition')
  );

  return {
    url: details.url,
    mimeType: resolvedMime,
    ext: format.ext,
    formatLabel: format.label,
    streamType: 'direct',
    isAdaptive: false,
    size,
    dispositionName: dispositionName || null,
    width: null,
    height: null,
    duration: null,
    title: null,
    source: 'network',
    detectedAt: Date.now()
  };
}

/**
 * Normalizes a direct video entry discovered from a DOM <video>/<source> element.
 * @param {{ url: string, type?: string, width?: number, height?: number, duration?: number, title?: string }} domEntry
 * @returns {object | null}
 */
export function normalizeDomVideoEntry(domEntry) {
  if (!domEntry || !isHttpUrl(domEntry.url)) {
    return null;
  }

  try {
    const parsed = new URL(domEntry.url);
    if (SEGMENT_EXTENSION_RE.test(parsed.pathname)) {
      return null;
    }
  } catch {
    return null;
  }

  const mimeType = normalizeMimeType(domEntry.type);
  const urlExt = getExtensionFromUrl(domEntry.url);
  const adaptive = ADAPTIVE_MIME_TYPES[mimeType] || ADAPTIVE_EXTENSIONS[urlExt] || null;

  const format = adaptive
    ? { ext: adaptive.ext, label: adaptive.label, mimeType: mimeType || adaptive.mimeType }
    : SUPPORTED_MIME_TYPES[mimeType] ||
      SUPPORTED_EXTENSIONS[urlExt] || {
        ext: 'mp4',
        label: 'VIDEO',
        mimeType: mimeType || 'video/mp4'
      };

  const width = Number.isFinite(domEntry.width) && domEntry.width > 0 ? Math.round(domEntry.width) : null;
  const height = Number.isFinite(domEntry.height) && domEntry.height > 0 ? Math.round(domEntry.height) : null;
  const duration =
    Number.isFinite(domEntry.duration) && domEntry.duration > 0 && domEntry.duration < 86400 * 7
      ? domEntry.duration
      : null;

  return {
    url: domEntry.url,
    mimeType: mimeType || format.mimeType || 'video/mp4',
    ext: format.ext,
    formatLabel: format.label,
    streamType: adaptive ? adaptive.streamType : 'direct',
    isAdaptive: Boolean(adaptive),
    size: null,
    dispositionName: null,
    width,
    height,
    duration,
    title: typeof domEntry.title === 'string' && domEntry.title.trim() ? domEntry.title.trim() : null,
    source: 'dom',
    detectedAt: Date.now()
  };
}

/**
 * Merges two records for the same video URL, retaining the richest metadata from both.
 * @param {object} existing
 * @param {object} incoming
 * @returns {object}
 */
export function mergeVideoRecord(existing, incoming) {
  const bestSize =
    existing.size && incoming.size
      ? Math.max(existing.size, incoming.size)
      : existing.size || incoming.size || null;

  const preferIncomingFormat = existing.formatLabel === 'VIDEO' && incoming.formatLabel !== 'VIDEO';

  return {
    url: existing.url,
    mimeType: preferIncomingFormat ? incoming.mimeType : existing.mimeType || incoming.mimeType,
    ext: preferIncomingFormat ? incoming.ext : existing.ext || incoming.ext || 'mp4',
    formatLabel: preferIncomingFormat ? incoming.formatLabel : existing.formatLabel || incoming.formatLabel || 'VIDEO',
    streamType: existing.streamType || incoming.streamType || 'direct',
    isAdaptive: Boolean(existing.isAdaptive || incoming.isAdaptive),
    size: bestSize,
    dispositionName: existing.dispositionName || incoming.dispositionName || null,
    width: incoming.width || existing.width || null,
    height: incoming.height || existing.height || null,
    duration: incoming.duration || existing.duration || null,
    title: incoming.title || existing.title || null,
    source: existing.source === incoming.source ? existing.source : 'both',
    detectedAt: Math.max(existing.detectedAt || 0, incoming.detectedAt || 0)
  };
}

/**
 * Merges and deduplicates network and DOM video lists by exact URL.
 * @param {Array<object>} networkVideos
 * @param {Array<object>} domVideos
 * @returns {Array<object>}
 */
export function mergeVideoLists(networkVideos = [], domVideos = []) {
  const byUrl = new Map();

  for (const item of [...networkVideos, ...domVideos]) {
    if (!item || !isHttpUrl(item.url)) {
      continue;
    }
    if (byUrl.has(item.url)) {
      byUrl.set(item.url, mergeVideoRecord(byUrl.get(item.url), item));
    } else {
      byUrl.set(item.url, item);
    }
  }

  // Sort most recently detected first, breaking ties by larger file size.
  return Array.from(byUrl.values()).sort((a, b) => {
    const sizeDiff = (b.size || 0) - (a.size || 0);
    if (sizeDiff !== 0) {
      return sizeDiff;
    }
    return (b.detectedAt || 0) - (a.detectedAt || 0);
  });
}

/**
 * Sanitizes a raw base filename into a safe single-segment filename for chrome.downloads.
 * @param {string} rawName
 * @returns {string}
 */
export function sanitizeFilenameBase(rawName) {
  if (typeof rawName !== 'string') {
    return '';
  }

  let cleaned = rawName
    // Strip path components if any slipped through.
    .split(/[\\/]/)
    .pop() || '';

  // Remove control characters and forbidden filesystem characters.
  cleaned = cleaned
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\.\.+/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (cleaned.length > 100) {
    cleaned = cleaned.slice(0, 100).trim();
  }

  return cleaned;
}

/**
 * Builds a clean, safe download filename (with extension) for a detected video.
 * @param {{ url: string, ext?: string, dispositionName?: string | null, title?: string | null }} video
 * @param {string} [pageTitle]
 * @returns {string}
 */
export function buildDownloadFilename(video, pageTitle = '') {
  const safeExt = (video?.ext && SUPPORTED_EXTENSIONS[video.ext.toLowerCase()]?.ext) || 'mp4';

  const stripMatchingExt = (name) => {
    const extRegex = /\.(mp4|webm|ogv|ogg|mov|mkv|m4v|3gp|mpeg|ts|m3u8|mpd)$/i;
    return name.replace(extRegex, '').trim();
  };

  // 1. Prefer server-supplied Content-Disposition filename.
  if (video?.dispositionName) {
    const base = sanitizeFilenameBase(stripMatchingExt(video.dispositionName));
    if (base) {
      return `${base}.${safeExt}`;
    }
  }

  // 2. Try meaningful URL pathname basename.
  if (video?.url && isHttpUrl(video.url)) {
    try {
      const { pathname } = new URL(video.url);
      const rawSegment = pathname.split('/').filter(Boolean).pop() || '';
      let decoded = rawSegment;
      try {
        decoded = decodeURIComponent(rawSegment);
      } catch {
        decoded = rawSegment;
      }
      const candidate = sanitizeFilenameBase(stripMatchingExt(decoded));
      if (candidate && candidate.length >= 3 && !GENERIC_BASENAMES.has(candidate.toLowerCase())) {
        return `${candidate}.${safeExt}`;
      }
    } catch {
      // Fall through to title fallback.
    }
  }

  // 3. Fall back to video element title or page title.
  const titleCandidate = sanitizeFilenameBase(stripMatchingExt(video?.title || pageTitle || ''));
  if (titleCandidate) {
    return `${titleCandidate}.${safeExt}`;
  }

  return `video.${safeExt}`;
}

/**
 * Formats byte count into human-readable units.
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

/**
 * Formats seconds into mm:ss or hh:mm:ss.
 * @param {number | null | undefined} totalSeconds
 * @returns {string}
 */
export function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '';
  }
  const rounded = Math.floor(totalSeconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  const pad = (n) => String(n).padStart(2, '0');

  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Extracts hostname from a URL for compact UI display.
 * @param {string} rawUrl
 * @returns {string}
 */
export function getHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}
