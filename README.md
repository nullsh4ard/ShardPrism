# ShardPrism

**ShardPrism** is a cross-platform desktop YouTube & YouTube Music media studio built with the **Apple Liquid Glass** design language for the **NullShard** ecosystem.

It downloads video and audio with exact control over resolution, container, codec, bitrate, subtitles, chapters, and clip trimming — powered by `yt-dlp` and `FFmpeg`. Both tools are installed and updated automatically on first launch, and app updates come straight from **GitHub Releases**.

---

## Download

Grab the latest clean installer from **[GitHub Releases](https://github.com/nullsh4ard/ShardPrism/releases/latest)** (installers only — no extra metadata files).

| Platform | Architecture | Package |
| --- | --- | --- |
| **Windows** | `x64` | `.exe` NSIS installer (creates Desktop & Start Menu shortcuts) |
| **macOS** (Apple Silicon) | `arm64` | `.dmg` |
| **macOS** (Intel) | `x64` | `.dmg` |
| **Linux** | `x64` | `.AppImage` & `.deb` |

---

## Features

- **Apple Liquid Glass UI**
  - Rounded frameless window (`22px` corners on Windows & Linux, flattening cleanly when maximized) with soft concentric radii across controls and cards.
  - Full-height edge-to-edge subtle-tone Liquid Glass sidebar with no border/outline and a soft right-side elevation shadow, paired with a seamless translucent toolbar and live SVG refraction.
  - Opaque content cards for high legibility, plus **System / Light / Dark** appearance modes featuring a deep obsidian Dark Mode.
- **Video + Audio**
  - Real stream resolution inspection (up to `4K` / `8K`, `60 fps`, `HDR`, codecs, and estimated file sizes).
  - Container selection: `MP4 (H.264 compatible)`, `MP4 (highest bitrate)`, `MKV`, `WebM`.
  - Audio track selection, clip trimming (`--download-sections`), subtitles (embedded or `.srt`), chapter markers, and optional SponsorBlock removal.
- **Audio Extraction**
  - Formats: `MP3`, `M4A`, lossless `FLAC`, `WAV`, `OPUS`.
  - Bitrate control (`Best VBR`, `320`, `256`, `192`, `128 kbps`) with embedded cover art and metadata.
- **Playlists & Queue**
  - Batch playlist picker and managed concurrent queue (1–3 simultaneous downloads) with real-time progress, speed, ETA, retry, and cancellation.
  - Drag-and-drop URLs, smart clipboard auto-detect pill, searchable download history, background System Tray mode, and native OS error/completion notifications.
- **Zero-Setup Engine & Direct Updates**
  - Automatically downloads and maintains managed `yt-dlp` and `FFmpeg` binaries on first launch.
  - Built-in GitHub Releases updater with a rate-limit-free `releases/latest` redirect fallback (resilient against unauthenticated GitHub API `403` limits).
- **NullShard Beta — ShardPrism Connector**
  - Optional MV3 browser extension for Chrome, Edge, Brave, and Firefox adding one-click MP3/MP4 queuing and automatic cookie sync on YouTube and YouTube Music.
  - Access is gated behind the **[NullShard Beta](https://nullsh4ard.github.io/beta)** program.
- **Studio (Planned)**
  - Upcoming modules for **Video Upscaling** and **Audio Enhancement**.

---

## Run Locally & Build

Requires **Node.js 20+**. On first launch, ShardPrism automatically installs `yt-dlp` and `FFmpeg` if they are missing or outdated.

```bash
npm install
npm start
```

*(On Windows PowerShell with restricted script execution policy, use `npm.cmd start`.)*

Build installers locally:

```bash
npm run build:win     # Windows x64 (.exe)
npm run build:mac     # macOS Apple Silicon (arm64) & Intel (x64) (.dmg)
npm run build:linux   # Linux x64 (.AppImage & .deb)
```

---

## Automated Releases

Pushing a version tag (`v*.*.*`) triggers `.github/workflows/release.yml`, which builds Windows `x64`, Linux `x64`, and macOS `arm64` + `x64` installers on GitHub Actions and publishes only the installer artifacts to **GitHub Releases**.
