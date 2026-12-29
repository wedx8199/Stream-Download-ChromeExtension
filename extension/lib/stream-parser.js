/**
 * Pure, zero-dependency HLS (.m3u8) and DASH (.mpd) manifest parsers.
 * Supports unencrypted adaptive streams (and detects DRM-protected streams
 * so they can be cleanly rejected).
 */

/**
 * Resolves a relative or absolute URI against a base URL.
 * @param {string} uri
 * @param {string} baseUrl
 * @returns {string}
 */
export function resolveManifestUrl(uri, baseUrl) {
  if (!uri || typeof uri !== 'string') {
    return '';
  }
  const trimmed = uri.trim();
  if (!trimmed) {
    return '';
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return '';
  }
}

/**
 * Parses an HLS attribute list string (e.g. BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.64001f").
 * @param {string} raw
 * @returns {Record<string, string>}
 */
export function parseHlsAttributes(raw) {
  const attrs = {};
  if (typeof raw !== 'string') {
    return attrs;
  }
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[3] !== undefined ? match[3] : match[2].trim();
    attrs[key] = val;
  }
  return attrs;
}

/**
 * Parses an ISO 8601 duration string (e.g. "PT1H2M3.5S", "PT45.2S") into seconds.
 * @param {string} iso
 * @returns {number | null}
 */
export function parseIso8601Duration(iso) {
  if (typeof iso !== 'string' || !iso.trim()) {
    return null;
  }
  const match = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    iso.trim()
  );
  if (!match) {
    return null;
  }
  const days = Number(match[3] || 0);
  const hours = Number(match[4] || 0);
  const minutes = Number(match[5] || 0);
  const seconds = Number(match[6] || 0);
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Formats a human-readable quality label for a stream variant.
 * @param {{ width?: number | null, height?: number | null, bandwidth?: number | null }} variant
 * @returns {string}
 */
export function formatVariantLabel(variant) {
  const parts = [];
  if (variant.height) {
    parts.push(`${variant.height}p`);
  } else if (variant.width) {
    parts.push(`${variant.width}w`);
  }
  if (variant.bandwidth && variant.bandwidth > 0) {
    const kbps = Math.round(variant.bandwidth / 1000);
    parts.push(kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`);
  }
  return parts.join(' • ') || 'Default quality';
}

/**
 * Parses an HLS (.m3u8) master or media playlist.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{
 *   type: 'master' | 'media',
 *   variants?: Array<{ url: string, bandwidth: number | null, width: number | null, height: number | null, codecs: string, label: string }>,
 *   initSegment?: { url: string, byteRange?: { start: number, end: number } | null } | null,
 *   segments?: Array<{ url: string, duration: number, byteRange?: { start: number, end: number } | null }>,
 *   duration?: number | null,
 *   ext?: string,
 *   mimeType?: string,
 *   drmProtected?: boolean,
 *   encryption?: { method: string, uri: string | null, iv: string | null } | null
 * }}
 */
export function parseHlsManifest(text, baseUrl) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isMaster = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const variants = [];
    let pendingAttrs = null;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        pendingAttrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
        continue;
      }
      if (line.startsWith('#')) {
        continue;
      }
      if (pendingAttrs) {
        const url = resolveManifestUrl(line, baseUrl);
        if (url) {
          const bandwidth = Number.parseInt(pendingAttrs.BANDWIDTH || '', 10) || null;
          let width = null;
          let height = null;
          if (pendingAttrs.RESOLUTION) {
            const resMatch = /^(\d+)x(\d+)$/i.exec(pendingAttrs.RESOLUTION);
            if (resMatch) {
              width = Number.parseInt(resMatch[1], 10);
              height = Number.parseInt(resMatch[2], 10);
            }
          }
          const codecs = pendingAttrs.CODECS || '';
          const variant = {
            url,
            bandwidth,
            width,
            height,
            codecs,
            label: formatVariantLabel({ width, height, bandwidth })
          };
          variants.push(variant);
        }
        pendingAttrs = null;
      }
    }

    // Sort highest resolution / bandwidth first.
    variants.sort((a, b) => {
      const hDiff = (b.height || 0) - (a.height || 0);
      if (hDiff !== 0) {
        return hDiff;
      }
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });

    return {
      type: 'master',
      variants,
      drmProtected: false
    };
  }

  // Media playlist
  const segments = [];
  let initSegment = null;
  let totalDuration = 0;
  let pendingDuration = 0;
  let pendingByteRange = null;
  let lastByteRangeEnd = 0;
  let drmProtected = false;
  let encryption = null;

  const parseByteRange = (raw) => {
    const match = /^(\d+)(?:@(\d+))?$/.exec(raw.trim());
    if (!match) {
      return null;
    }
    const length = Number.parseInt(match[1], 10);
    const offset = match[2] !== undefined ? Number.parseInt(match[2], 10) : lastByteRangeEnd;
    const end = offset + length - 1;
    lastByteRangeEnd = end + 1;
    return { start: offset, end };
  };

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        encryption = null;
      } else if (method === 'AES-128') {
        encryption = {
          method,
          uri: attrs.URI ? resolveManifestUrl(attrs.URI, baseUrl) : null,
          iv: attrs.IV || null
        };
      } else {
        // SAMPLE-AES, SAMPLE-AES-CTR, FairPlay, etc.
        drmProtected = true;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      const uri = attrs.URI ? resolveManifestUrl(attrs.URI, baseUrl) : '';
      if (uri) {
        let byteRange = null;
        if (attrs.BYTERANGE) {
          const m = /^(\d+)(?:@(\d+))?$/.exec(attrs.BYTERANGE.trim());
          if (m) {
            const len = Number.parseInt(m[1], 10);
            const start = m[2] !== undefined ? Number.parseInt(m[2], 10) : 0;
            byteRange = { start, end: start + len - 1 };
          }
        }
        initSegment = { url: uri, byteRange };
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const dur = Number.parseFloat(durStr);
      pendingDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length));
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    const segUrl = resolveManifestUrl(line, baseUrl);
    if (segUrl) {
      segments.push({
        url: segUrl,
        duration: pendingDuration,
        byteRange: pendingByteRange
      });
      totalDuration += pendingDuration;
      pendingDuration = 0;
      pendingByteRange = null;
    }
  }

  const isFmp4 =
    Boolean(initSegment) ||
    segments.some((s) => /\.(m4s|mp4|cmfv)(\?|$)/i.test(s.url));

  return {
    type: 'media',
    initSegment,
    segments,
    duration: totalDuration > 0 ? totalDuration : null,
    ext: 'mp4',
    mimeType: isFmp4 ? 'video/mp4' : 'video/mp2t',
    drmProtected,
    encryption
  };
}

/**
 * Extracts XML attributes from a tag opening string.
 * @param {string} attrStr
 * @returns {Record<string, string>}
 */
function parseXmlAttributes(attrStr) {
  const attrs = {};
  if (!attrStr) {
    return attrs;
  }
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(attrStr)) !== null) {
    attrs[match[1]] = match[2] !== undefined ? match[2] : match[3];
  }
  return attrs;
}

/**
 * Extracts all matching XML elements (with attributes and inner content) for a tag name.
 * Handles both self-closing and paired tags.
 * @param {string} xml
 * @param {string} tagName
 * @returns {Array<{ attrs: Record<string, string>, inner: string }>}
 */
function findXmlElements(xml, tagName) {
  const results = [];
  const re = new RegExp(`<${tagName}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tagName}>)`, 'gi');
  let match;
  while ((match = re.exec(xml)) !== null) {
    results.push({
      attrs: parseXmlAttributes(match[1] || ''),
      inner: match[2] || ''
    });
  }
  return results;
}

/**
 * Replaces DASH SegmentTemplate placeholders ($RepresentationID$, $Number$, $Time$, $Bandwidth$).
 * @param {string} template
 * @param {{ representationId?: string, number?: number, time?: number, bandwidth?: number }} vars
 * @returns {string}
 */
export function expandDashTemplate(template, vars) {
  if (!template) {
    return '';
  }
  return template
    .replace(/\$\$/g, '\x00DOLLAR\x00')
    .replace(/\$RepresentationID\$/g, String(vars.representationId ?? ''))
    .replace(/\$Bandwidth\$/g, String(vars.bandwidth ?? ''))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, width) => {
      const val = String(vars.number ?? 0);
      return width ? val.padStart(Number(width), '0') : val;
    })
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_m, width) => {
      const val = String(vars.time ?? 0);
      return width ? val.padStart(Number(width), '0') : val;
    })
    .replace(/\x00DOLLAR\x00/g, '$');
}

/**
 * Parses a DASH (.mpd) XML manifest into selectable video variants with segment lists.
 * @param {string} xmlText
 * @param {string} baseUrl
 * @returns {{
 *   type: 'dash',
 *   duration: number | null,
 *   drmProtected: boolean,
 *   variants: Array<{
 *     id: string,
 *     bandwidth: number | null,
 *     width: number | null,
 *     height: number | null,
 *     mimeType: string,
 *     ext: string,
 *     codecs: string,
 *     label: string,
 *     initSegment: { url: string, byteRange?: null } | null,
 *     segments: Array<{ url: string, duration: number }>
 *   }>
 * }}
 */
export function parseDashManifest(xmlText, baseUrl) {
  const xml = String(xmlText || '');

  // Check for DRM ContentProtection elements.
  const drmProtected = /<ContentProtection\b/i.test(xml);

  const mpdMatch = /<MPD\b([^>]*)>/i.exec(xml);
  const mpdAttrs = mpdMatch ? parseXmlAttributes(mpdMatch[1]) : {};
  const duration = parseIso8601Duration(mpdAttrs.mediaPresentationDuration || '');

  // Top-level BaseURL (if present before Period).
  const periodIdx = xml.search(/<Period\b/i);
  const mpdHeader = periodIdx >= 0 ? xml.slice(0, periodIdx) : xml;
  const topBaseEl = findXmlElements(mpdHeader, 'BaseURL')[0];
  const mpdBaseUrl = topBaseEl?.inner ? resolveManifestUrl(topBaseEl.inner, baseUrl) : baseUrl;

  const variants = [];
  const adaptationSets = findXmlElements(xml, 'AdaptationSet');

  for (const as of adaptationSets) {
    const asMime = (as.attrs.mimeType || '').toLowerCase();
    const contentType = (as.attrs.contentType || '').toLowerCase();
    const isAudioOnly = contentType === 'audio' || asMime.startsWith('audio/');
    const isText = contentType === 'text' || asMime.startsWith('text/') || asMime.includes('ttml') || asMime.includes('vtt');
    if (isAudioOnly || isText) {
      continue;
    }

    const asBaseEl = findXmlElements(as.inner, 'BaseURL')[0];
    const asBaseUrl = asBaseEl?.inner ? resolveManifestUrl(asBaseEl.inner, mpdBaseUrl) : mpdBaseUrl;
    const asTemplate = findXmlElements(as.inner, 'SegmentTemplate')[0] || null;
    const reps = findXmlElements(as.inner, 'Representation');

    for (const rep of reps) {
      const mimeType = (rep.attrs.mimeType || asMime || 'video/mp4').toLowerCase();
      if (mimeType.startsWith('audio/') || mimeType.startsWith('text/')) {
        continue;
      }

      const id = rep.attrs.id || '';
      const bandwidth = Number.parseInt(rep.attrs.bandwidth || '', 10) || null;
      const width = Number.parseInt(rep.attrs.width || as.attrs.width || '', 10) || null;
      const height = Number.parseInt(rep.attrs.height || as.attrs.height || '', 10) || null;
      const codecs = rep.attrs.codecs || as.attrs.codecs || '';
      const ext = mimeType.includes('webm') ? 'webm' : 'mp4';

      const repBaseEl = findXmlElements(rep.inner, 'BaseURL')[0];
      const repBaseUrl = repBaseEl?.inner ? resolveManifestUrl(repBaseEl.inner, asBaseUrl) : asBaseUrl;

      const repTemplate = findXmlElements(rep.inner, 'SegmentTemplate')[0] || asTemplate;
      const repSegList = findXmlElements(rep.inner, 'SegmentList')[0] || null;

      let initSegment = null;
      const segments = [];

      if (repTemplate) {
        const tAttrs = repTemplate.attrs;
        const timescale = Number.parseInt(tAttrs.timescale || '1', 10) || 1;
        const startNumber = Number.parseInt(tAttrs.startNumber || '1', 10) || 1;
        const initTmpl = tAttrs.initialization || '';
        const mediaTmpl = tAttrs.media || '';

        if (initTmpl) {
          const initUrl = resolveManifestUrl(
            expandDashTemplate(initTmpl, { representationId: id, bandwidth }),
            repBaseUrl
          );
          if (initUrl) {
            initSegment = { url: initUrl, byteRange: null };
          }
        }

        const timelineEl = findXmlElements(repTemplate.inner, 'SegmentTimeline')[0];
        if (timelineEl && mediaTmpl) {
          const sEls = findXmlElements(timelineEl.inner, 'S');
          let currentTime = 0;
          let segNumber = startNumber;
          for (const sEl of sEls) {
            if (sEl.attrs.t !== undefined) {
              currentTime = Number.parseInt(sEl.attrs.t, 10) || 0;
            }
            const d = Number.parseInt(sEl.attrs.d || '0', 10) || 0;
            const r = Number.parseInt(sEl.attrs.r || '0', 10) || 0;
            const count = r >= 0 ? r + 1 : 1;
            for (let i = 0; i < count; i += 1) {
              const segUrl = resolveManifestUrl(
                expandDashTemplate(mediaTmpl, {
                  representationId: id,
                  bandwidth,
                  number: segNumber,
                  time: currentTime
                }),
                repBaseUrl
              );
              if (segUrl) {
                segments.push({ url: segUrl, duration: d / timescale });
              }
              currentTime += d;
              segNumber += 1;
            }
          }
        } else if (mediaTmpl && tAttrs.duration && duration) {
          const segDurSec = Number.parseInt(tAttrs.duration, 10) / timescale;
          if (segDurSec > 0) {
            const totalSegs = Math.ceil(duration / segDurSec);
            for (let i = 0; i < totalSegs; i += 1) {
              const segNumber = startNumber + i;
              const segUrl = resolveManifestUrl(
                expandDashTemplate(mediaTmpl, {
                  representationId: id,
                  bandwidth,
                  number: segNumber,
                  time: Math.round(i * Number.parseInt(tAttrs.duration, 10))
                }),
                repBaseUrl
              );
              if (segUrl) {
                segments.push({ url: segUrl, duration: segDurSec });
              }
            }
          }
        }
      } else if (repSegList) {
        const initEl = findXmlElements(repSegList.inner, 'Initialization')[0];
        if (initEl?.attrs?.sourceURL) {
          const initUrl = resolveManifestUrl(initEl.attrs.sourceURL, repBaseUrl);
          if (initUrl) {
            initSegment = { url: initUrl, byteRange: null };
          }
        }
        const segUrls = findXmlElements(repSegList.inner, 'SegmentURL');
        for (const s of segUrls) {
          if (s.attrs.media) {
            const segUrl = resolveManifestUrl(s.attrs.media, repBaseUrl);
            if (segUrl) {
              segments.push({ url: segUrl, duration: 0 });
            }
          }
        }
      } else if (repBaseEl?.inner) {
        // Single-file representation (SegmentBase or direct BaseURL).
        segments.push({ url: repBaseUrl, duration: duration || 0 });
      }

      if (segments.length > 0) {
        variants.push({
          id,
          bandwidth,
          width,
          height,
          mimeType,
          ext,
          codecs,
          label: formatVariantLabel({ width, height, bandwidth }),
          initSegment,
          segments
        });
      }
    }
  }

  variants.sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) {
      return hDiff;
    }
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  return {
    type: 'dash',
    duration,
    drmProtected,
    variants
  };
}
