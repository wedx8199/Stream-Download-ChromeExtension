# Streaming Sites Video Downloader (Chrome Manifest V3 Extension)

A lightweight, original Chrome extension built from scratch with the core video download feature: detecting direct HTML5 video files and unencrypted adaptive streams (HLS `.m3u8` / DASH `.mpd`) on the active tab and downloading them with Chrome's `downloads` API.

## Features

- **Automatic video & adaptive stream detection**: Passively detects direct HTML5 video responses (`MP4`, `WebM`, `OGG`, `MOV`, `MKV`, `M4V`, `3GP`, `MPEG`) and adaptive MSE/`blob:` stream manifests (`HLS` `.m3u8`, `DASH` `.mpd`) via `chrome.webRequest.onHeadersReceived`, plus scans DOM `<video>` / `<source>` elements on the active tab.
- **In-browser HLS/DASH download**: Fetches and assembles unencrypted HLS (TS & fMP4) and DASH segments in an MV3 offscreen document with live progress updates, then saves the combined file via `chrome.downloads`.
- **Toolbar badge counter**: Displays the number of downloadable videos and streams detected on the current tab.
- **One-click download & Copy URL**: Lists each video with format, file size, resolution, duration, and host; lets you download directly (with an optional "Ask where to save" toggle) or copy the direct media/manifest URL.
- **Original & minimal**: Clean Manifest V3 service worker + offscreen document architecture with zero external dependencies.

## Scope & Limitations

- Supports **direct, unencrypted HTML5 video files** (`.mp4`, `.webm`, `.ogv`, `.mov`, etc.) and **unencrypted adaptive streams** (HLS `.m3u8` and DASH `.mpd`).
- Does **not** support DRM-protected content (Widevine, PlayReady, FairPlay, `SAMPLE-AES`).
- Chrome restricts extensions from scanning internal browser pages (`chrome://...`) and Chrome Web Store pages.

## Project Layout

- `extension/` — Loadable unpacked Chrome extension (`manifest.json`, `background.js`, `offscreen.html`, `offscreen.js`, `popup.html`, `popup.css`, `popup.js`, `lib/media-utils.js`, `lib/stream-parser.js`, `icons/`).
- `dist/streaming-sites-video-downloader.crx` — Packaged CRX3 Chrome extension.
- `dist/streaming-sites-video-downloader.zip` — Packaged extension archive (ready for distribution or Web Store upload).
- `tests/` — Automated unit and manifest integrity tests (`media-utils.test.mjs`, `stream-parser.test.mjs`).

## How to Install in Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the `extension/` folder inside this project (`/home/kai/projects/chrome-video-downloader/extension`).
5. Pin **Streaming Sites Video Downloader** from the Chrome puzzle-piece menu, visit a page with an HTML5 video, play it, and click the extension icon to download.

## Running Tests & Repackaging

```bash
# Run unit and manifest validation tests
node --test tests/*.test.mjs

# Repackage the extension zip archive
mkdir -p dist && (cd extension && zip -r -FS ../dist/streaming-sites-video-downloader.zip .)
```
