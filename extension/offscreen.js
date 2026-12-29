import { parseDashManifest, parseHlsManifest } from './lib/stream-parser.js';

const CONCURRENCY = 4;
const activeBlobUrls = new Set();

/**
 * Fetches a URL as text with credentials included so session-authenticated streams work.
 * @param {string} url
 * @returns {Promise<string>}
 */
async function fetchText(url) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    throw new Error(`Failed to fetch manifest (HTTP ${res.status}).`);
  }
  return res.text();
}

/**
 * Fetches a segment as an ArrayBuffer, supporting optional byte ranges.
 * @param {string} url
 * @param {{ start: number, end: number } | null | undefined} byteRange
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchSegment(url, byteRange) {
  const headers = {};
  if (byteRange && Number.isFinite(byteRange.start) && Number.isFinite(byteRange.end)) {
    headers.Range = `bytes=${byteRange.start}-${byteRange.end}`;
  }
  const res = await fetch(url, { credentials: 'include', headers });
  if (!res.ok) {
    throw new Error(`Segment request failed (HTTP ${res.status}).`);
  }
  return res.arrayBuffer();
}

/**
 * Parses an HLS hex IV string (e.g. "0x00000000000000000000000000000001") or derives
 * the 16-byte IV from the segment sequence number.
 * @param {string | null | undefined} ivHex
 * @param {number} sequenceNumber
 * @returns {Uint8Array}
 */
function buildAesIv(ivHex, sequenceNumber) {
  const iv = new Uint8Array(16);
  if (typeof ivHex === 'string' && /^0x[0-9a-f]+$/i.test(ivHex.trim())) {
    const clean = ivHex.trim().slice(2).padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i += 1) {
      iv[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return iv;
  }
  const view = new DataView(iv.buffer);
  view.setUint32(12, sequenceNumber >>> 0, false);
  return iv;
}

/**
 * Fetches an AES-128 clear-key and imports it for WebCrypto AES-CBC decryption.
 * @param {string} keyUri
 * @returns {Promise<CryptoKey>}
 */
async function importHlsAesKey(keyUri) {
  const keyBuf = await fetchSegment(keyUri, null);
  if (keyBuf.byteLength !== 16) {
    throw new Error('Unsupported encryption key length.');
  }
  return crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
}

/**
 * Sends a progress update to the background service worker / popup.
 */
function notifyProgress(downloadKey, payload) {
  chrome.runtime
    .sendMessage({
      type: 'STREAM_PROGRESS',
      downloadKey,
      ...payload
    })
    .catch(() => {
      // Ignore if no listeners are currently open.
    });
}

/**
 * Resolves an HLS or DASH manifest into a concrete segment plan.
 * @param {{ url: string, streamType: 'hls' | 'dash', variantUrl?: string, variantId?: string }} options
 */
async function resolveStreamPlan({ url, streamType, variantUrl, variantId }) {
  if (streamType === 'hls') {
    let targetUrl = variantUrl || url;
    let text = await fetchText(targetUrl);
    let parsed = parseHlsManifest(text, targetUrl);

    if (parsed.type === 'master') {
      if (!parsed.variants || parsed.variants.length === 0) {
        throw new Error('No playable video variants found in HLS playlist.');
      }
      targetUrl = parsed.variants[0].url;
      text = await fetchText(targetUrl);
      parsed = parseHlsManifest(text, targetUrl);
    }

    if (parsed.drmProtected) {
      throw new Error('DRM-protected HLS streams are not supported.');
    }
    if (!parsed.segments || parsed.segments.length === 0) {
      throw new Error('No media segments found in HLS playlist.');
    }

    return {
      initSegment: parsed.initSegment || null,
      segments: parsed.segments,
      ext: parsed.ext || 'mp4',
      mimeType: parsed.mimeType || 'video/mp2t',
      encryption: parsed.encryption || null
    };
  }

  if (streamType === 'dash') {
    const xml = await fetchText(url);
    const parsed = parseDashManifest(xml, url);
    if (parsed.drmProtected) {
      throw new Error('DRM-protected DASH streams are not supported.');
    }
    if (!parsed.variants || parsed.variants.length === 0) {
      throw new Error('No playable video representations found in DASH manifest.');
    }

    const chosen =
      (variantId ? parsed.variants.find((v) => v.id === variantId) : null) || parsed.variants[0];

    return {
      initSegment: chosen.initSegment || null,
      segments: chosen.segments,
      ext: chosen.ext || 'mp4',
      mimeType: chosen.mimeType || 'video/mp4',
      encryption: null
    };
  }

  throw new Error(`Unsupported stream type: ${streamType}`);
}

/**
 * Downloads all segments of a resolved stream plan and returns a Blob URL.
 */
async function downloadStream(message) {
  const { downloadKey, url, streamType, variantUrl, variantId } = message;
  notifyProgress(downloadKey, { status: 'parsing', completed: 0, total: 0, bytes: 0 });

  const plan = await resolveStreamPlan({ url, streamType, variantUrl, variantId });

  let aesKey = null;
  if (plan.encryption?.method === 'AES-128') {
    if (!plan.encryption.uri) {
      throw new Error('Encrypted HLS stream is missing a key URI.');
    }
    aesKey = await importHlsAesKey(plan.encryption.uri);
  }

  const totalItems = plan.segments.length + (plan.initSegment ? 1 : 0);
  const buffers = new Array(totalItems);
  let completed = 0;
  let totalBytes = 0;

  notifyProgress(downloadKey, {
    status: 'downloading',
    completed: 0,
    total: totalItems,
    bytes: 0
  });

  const tasks = [];
  let offset = 0;
  if (plan.initSegment) {
    tasks.push({ index: 0, seg: plan.initSegment, isInit: true, seq: 0 });
    offset = 1;
  }
  for (let i = 0; i < plan.segments.length; i += 1) {
    tasks.push({ index: offset + i, seg: plan.segments[i], isInit: false, seq: i });
  }

  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor];
      cursor += 1;
      let data = await fetchSegment(task.seg.url, task.seg.byteRange);
      if (aesKey && !task.isInit) {
        const iv = buildAesIv(plan.encryption?.iv, task.seq);
        data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, data);
      }
      buffers[task.index] = data;
      completed += 1;
      totalBytes += data.byteLength;
      notifyProgress(downloadKey, {
        status: 'downloading',
        completed,
        total: totalItems,
        bytes: totalBytes
      });
    }
  }

  const workerCount = Math.min(CONCURRENCY, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  notifyProgress(downloadKey, {
    status: 'assembling',
    completed: totalItems,
    total: totalItems,
    bytes: totalBytes
  });

  const blob = new Blob(buffers, { type: plan.mimeType });
  const blobUrl = URL.createObjectURL(blob);
  activeBlobUrls.add(blobUrl);

  return {
    ok: true,
    blobUrl,
    ext: plan.ext,
    bytes: totalBytes
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') {
    return false;
  }

  if (message.type === 'OFFSCREEN_DOWNLOAD_STREAM') {
    downloadStream(message)
      .then((result) => sendResponse(result))
      .catch((err) => {
        notifyProgress(message.downloadKey, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Stream download failed.'
        });
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Stream download failed.'
        });
      });
    return true;
  }

  if (message.type === 'OFFSCREEN_REVOKE_BLOB_URL') {
    if (message.blobUrl && activeBlobUrls.has(message.blobUrl)) {
      URL.revokeObjectURL(message.blobUrl);
      activeBlobUrls.delete(message.blobUrl);
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
