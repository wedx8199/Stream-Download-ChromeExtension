import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildDownloadFilename,
  extractVideoFromWebRequest,
  formatBytes,
  formatDuration,
  isHttpUrl,
  mergeVideoLists,
  normalizeDomVideoEntry,
  parseContentDispositionFilename,
  parseTotalSizeFromHeaders,
  sanitizeFilenameBase
} from '../extension/lib/media-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(__dirname, '..', 'extension');

test('manifest.json is valid Manifest V3 and all referenced assets exist', () => {
  const manifestPath = path.join(EXTENSION_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name && manifest.version);
  assert.equal(manifest.background?.type, 'module');

  const requiredFiles = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon)
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(EXTENSION_DIR, rel);
    assert.ok(fs.existsSync(abs), `Missing referenced asset: ${rel}`);
  }

  // Verify PNG signature and exact dimensions in IHDR for each icon.
  for (const [expectedSizeStr, rel] of Object.entries(manifest.icons)) {
    const expectedSize = Number(expectedSizeStr);
    const buf = fs.readFileSync(path.join(EXTENSION_DIR, rel));
    assert.deepEqual(
      buf.subarray(0, 8),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      `${rel} must be a valid PNG`
    );
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.equal(width, expectedSize, `${rel} width`);
    assert.equal(height, expectedSize, `${rel} height`);
  }
});

test('isHttpUrl validates only http and https URLs', () => {
  assert.equal(isHttpUrl('https://cdn.example.com/clip.mp4'), true);
  assert.equal(isHttpUrl('http://localhost:8080/video.webm'), true);
  assert.equal(isHttpUrl('blob:https://example.com/abc-123'), false);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('chrome://extensions'), false);
  assert.equal(isHttpUrl('file:///tmp/video.mp4'), false);
  assert.equal(isHttpUrl(''), false);
});

test('parseTotalSizeFromHeaders prefers Content-Range total size on 206 responses', () => {
  const headers206 = [
    { name: 'Content-Type', value: 'video/mp4' },
    { name: 'Content-Length', value: '65536' },
    { name: 'Content-Range', value: 'bytes 0-65535/15482912' }
  ];
  assert.equal(parseTotalSizeFromHeaders(headers206, 206), 15482912);

  // Partial 206 without Content-Range should not misreport chunk length as full file size.
  const headers206NoRange = [{ name: 'Content-Length', value: '65536' }];
  assert.equal(parseTotalSizeFromHeaders(headers206NoRange, 206), null);

  // Full 200 response uses Content-Length.
  const headers200 = [{ name: 'content-length', value: '5242880' }];
  assert.equal(parseTotalSizeFromHeaders(headers200, 200), 5242880);
});

test('extractVideoFromWebRequest detects direct HTML5 videos and skips streams/non-videos', () => {
  const mp4 = extractVideoFromWebRequest({
    url: 'https://cdn.example.com/media/demo-clip.mp4?token=abc',
    method: 'GET',
    statusCode: 206,
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4; codecs="avc1.42E01E"' },
      { name: 'Content-Range', value: 'bytes 0-1048575/8388608' }
    ]
  });
  assert.ok(mp4);
  assert.equal(mp4.formatLabel, 'MP4');
  assert.equal(mp4.ext, 'mp4');
  assert.equal(mp4.size, 8388608);

  // Fallback to URL extension when server uses application/octet-stream.
  const octetWebm = extractVideoFromWebRequest({
    url: 'https://files.example.com/sample.webm',
    method: 'GET',
    statusCode: 200,
    responseHeaders: [
      { name: 'Content-Type', value: 'application/octet-stream' },
      { name: 'Content-Length', value: '2048000' }
    ]
  });
  assert.ok(octetWebm);
  assert.equal(octetWebm.formatLabel, 'WEBM');

  // Detect HLS/DASH playlists as adaptive streams, while still skipping individual segment files.
  const hls = extractVideoFromWebRequest({
    url: 'https://stream.example.com/live/master.m3u8',
    method: 'GET',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }]
  });
  assert.ok(hls);
  assert.equal(hls.isAdaptive, true);
  assert.equal(hls.streamType, 'hls');
  assert.equal(hls.formatLabel, 'HLS');

  const dash = extractVideoFromWebRequest({
    url: 'https://stream.example.com/vod/manifest.mpd',
    method: 'GET',
    statusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }]
  });
  assert.ok(dash);
  assert.equal(dash.isAdaptive, true);
  assert.equal(dash.streamType, 'dash');
  assert.equal(dash.formatLabel, 'DASH');

  assert.equal(
    extractVideoFromWebRequest({
      url: 'https://stream.example.com/seg-001.m4s',
      method: 'GET',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }]
    }),
    null
  );

  // Reject MSE byte-range query chunk URLs.
  assert.equal(
    extractVideoFromWebRequest({
      url: 'https://stream.example.com/videoplayback?mime=video/mp4&range=0-65535',
      method: 'GET',
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '65536' }
      ]
    }),
    null
  );

  // Reject tiny probe files (< 10 KB).
  assert.equal(
    extractVideoFromWebRequest({
      url: 'https://example.com/tiny.mp4',
      method: 'GET',
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '1024' }
      ]
    }),
    null
  );

  // Reject non-2xx and non-GET requests.
  assert.equal(
    extractVideoFromWebRequest({
      url: 'https://example.com/clip.mp4',
      method: 'HEAD',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }]
    }),
    null
  );
});

test('mergeVideoLists deduplicates URLs and merges network size with DOM metadata', () => {
  const net = extractVideoFromWebRequest({
    url: 'https://cdn.example.com/tutorial.mp4',
    method: 'GET',
    statusCode: 200,
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '10485760' }
    ]
  });
  const dom = normalizeDomVideoEntry({
    url: 'https://cdn.example.com/tutorial.mp4',
    width: 1920,
    height: 1080,
    duration: 125.4,
    title: 'Intro Tutorial'
  });

  const merged = mergeVideoLists([net], [dom]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].size, 10485760);
  assert.equal(merged[0].width, 1920);
  assert.equal(merged[0].height, 1080);
  assert.equal(merged[0].duration, 125.4);
  assert.equal(merged[0].source, 'both');
});

test('parseContentDispositionFilename and buildDownloadFilename sanitize unsafe filenames', () => {
  assert.equal(
    parseContentDispositionFilename('attachment; filename="my clip.mp4"'),
    'my clip.mp4'
  );
  assert.equal(
    parseContentDispositionFilename("attachment; filename*=UTF-8''summer%20trip.webm"),
    'summer trip.webm'
  );

  assert.equal(sanitizeFilenameBase('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilenameBase('bad:name*with?chars<>|'), 'bad name with chars');

  assert.equal(
    buildDownloadFilename(
      {
        url: 'https://cdn.example.com/watch/video.mp4',
        ext: 'mp4',
        dispositionName: '../evil:clip?.mp4'
      },
      'Fallback Page'
    ),
    'evil clip.mp4'
  );

  // Generic URL basename falls back to sanitized page title without duplicating extension.
  assert.equal(
    buildDownloadFilename(
      { url: 'https://cdn.example.com/stream/video.mp4', ext: 'mp4' },
      'My Awesome Demo: Part 1'
    ),
    'My Awesome Demo Part 1.mp4'
  );
});

test('formatBytes and formatDuration produce readable labels', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(15482912), '14.8 MB');
  assert.equal(formatDuration(65), '01:05');
  assert.equal(formatDuration(3661), '1:01:01');
});
