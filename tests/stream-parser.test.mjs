import assert from 'node:assert/strict';
import test from 'node:test';

import {
  expandDashTemplate,
  parseDashManifest,
  parseHlsManifest,
  parseIso8601Duration
} from '../extension/lib/stream-parser.js';

test('parseHlsManifest parses master playlists and sorts variants by resolution/bandwidth', () => {
  const master = `
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.64001f"
mid/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028"
https://cdn.example.com/hd/index.m3u8
`;

  const parsed = parseHlsManifest(master, 'https://stream.example.com/vod/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.variants[0].height, 1080);
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/hd/index.m3u8');
  assert.equal(parsed.variants[1].height, 720);
  assert.equal(parsed.variants[1].url, 'https://stream.example.com/vod/mid/index.m3u8');
  assert.equal(parsed.variants[2].height, 360);
});

test('parseHlsManifest parses media playlists with TS segments and fMP4 init maps', () => {
  const tsPlaylist = `
#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg-1.ts
#EXTINF:4.5,
seg-2.ts
#EXT-X-ENDLIST
`;
  const tsParsed = parseHlsManifest(tsPlaylist, 'https://cdn.example.com/hls/playlist.m3u8');
  assert.equal(tsParsed.type, 'media');
  assert.equal(tsParsed.ext, 'mp4');
  assert.equal(tsParsed.mimeType, 'video/mp2t');
  assert.equal(tsParsed.segments.length, 2);
  assert.equal(tsParsed.segments[0].url, 'https://cdn.example.com/hls/seg-1.ts');
  assert.equal(tsParsed.duration, 10.5);

  const fmp4Playlist = `
#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
chunk-1.m4s
#EXTINF:4.0,
chunk-2.m4s
`;
  const fmp4Parsed = parseHlsManifest(fmp4Playlist, 'https://cdn.example.com/fmp4/index.m3u8');
  assert.equal(fmp4Parsed.ext, 'mp4');
  assert.equal(fmp4Parsed.mimeType, 'video/mp4');
  assert.equal(fmp4Parsed.initSegment?.url, 'https://cdn.example.com/fmp4/init.mp4');
  assert.equal(fmp4Parsed.segments.length, 2);
});

test('parseHlsManifest flags SAMPLE-AES as DRM-protected and parses AES-128 clear-key metadata', () => {
  const drmPlaylist = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key"
#EXTINF:6.0,
seg-1.ts
`;
  const drmParsed = parseHlsManifest(drmPlaylist, 'https://cdn.example.com/drm/index.m3u8');
  assert.equal(drmParsed.drmProtected, true);

  const aesPlaylist = `
#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001
#EXTINF:6.0,
seg-1.ts
`;
  const aesParsed = parseHlsManifest(aesPlaylist, 'https://cdn.example.com/aes/index.m3u8');
  assert.equal(aesParsed.drmProtected, false);
  assert.equal(aesParsed.encryption?.method, 'AES-128');
  assert.equal(aesParsed.encryption?.uri, 'https://cdn.example.com/aes/key.bin');
});

test('parseIso8601Duration and expandDashTemplate handle standard DASH values', () => {
  assert.equal(parseIso8601Duration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseIso8601Duration('PT45S'), 45);
  assert.equal(parseIso8601Duration('invalid'), null);

  assert.equal(
    expandDashTemplate('video_$RepresentationID$_$Number%04d$.m4s', {
      representationId: '720p',
      number: 12
    }),
    'video_720p_0012.m4s'
  );
});

test('parseDashManifest parses SegmentTemplate + SegmentTimeline and flags ContentProtection', () => {
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1">
        <SegmentTimeline>
          <S t="0" d="4000" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v480" bandwidth="1200000" width="854" height="480"/>
      <Representation id="v1080" bandwidth="4500000" width="1920" height="1080"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/dash/manifest.mpd');
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.duration, 12);
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].id, 'v1080');
  assert.equal(parsed.variants[0].initSegment?.url, 'https://cdn.example.com/dash/init-v1080.mp4');
  assert.equal(parsed.variants[0].segments.length, 3);
  assert.equal(parsed.variants[0].segments[2].url, 'https://cdn.example.com/dash/seg-v1080-3.m4s');

  const drmMpd = `<MPD><Period><AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></Period></MPD>`;
  assert.equal(parseDashManifest(drmMpd, 'https://cdn.example.com/drm.mpd').drmProtected, true);
});
