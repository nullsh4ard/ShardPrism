# ShardPrism

**ShardPrism** is a native cross-platform **Rust / Tauri v2** YouTube & YouTube Music media studio built with true optical **Apple Liquid Glass (iOS/macOS 26)** for the **NullShard** ecosystem.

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

- **Native Rust / Tauri v2 Core**
  - Tiny native installers, instant startup, minimal memory usage, and zero console popups (`CREATE_NO_WINDOW`).
  - Automatic first-launch installation and updates of managed `yt-dlp` and `FFmpeg` binaries.
  - Single-instance lock, System Tray background mode, and native OS error/completion notifications.
- **Optical Apple Liquid Glass UI (iOS/macOS 26)**
  - Rounded frameless window (`22px` corners flattening cleanly when maximized) with soft concentric radii across controls and cards.
  - Subtle **blue & violet prism ambient glow** flowing seamlessly across both the borderless frosted glass sidebar (soft right-side shadow, zero outline) and main workspace.
  - True SVG squircle-edge lens refraction (`feImage` + `feDisplacementMap`), subtle per-channel **RGB chromatic dispersion** strictly along glass rims, cursor-reactive specular rim light, and spring physics interactions (respects `prefers-reduced-motion`).
  - Opaque high-contrast content cards, **System / Light / Dark** modes (deep obsidian Dark Mode), and **full responsiveness** with a slide-out glass navigation drawer on narrow viewports (`<= 760px`).
- **Video + Audio**
  - Real stream resolution inspection (up to `4K` / `8K`, `60 fps`, `HDR`, codecs, and estimated file sizes).
  - Container selection: `MP4 (H.264 compatible)`, `MP4 (highest bitrate)`, `MKV`, `WebM`.
  - Audio track selection, clip trimming (`--download-sections`), subtitles (embedded or `.srt`), chapter markers, and optional SponsorBlock removal.
- **Audio Extraction**
  - Formats: `MP3`, `M4A`, lossless `FLAC`, `WAV`, `OPUS`.
  - Bitrate control (`Best VBR`, `320`, `256`, `192`, `128 kbps`) with embedded cover art and metadata.
- **Playlists, Queue & Direct Updates**
  - Batch playlist picker, concurrent queue (1–3 downloads), live progress/speed/ETA, retry, cancel, drag-and-drop URLs, smart clipboard pill, and searchable download history.
  - Built-in GitHub Releases updater with a rate-limit-free `releases/latest` `302` redirect fallback against GitHub API `403` limits.
- **NullShard Beta — ShardPrism Connector**
  - Optional MV3 browser extension (Chrome, Edge, Brave, Firefox) for one-click MP3/MP4 queuing and automatic cookie sync via local `127.0.0.1:47821` Rust bridge (`axum`, origin + header gated).
  - Access is gated behind the **[NullShard Beta](https://nullsh4ard.github.io/beta)** program.

---

## Run Locally & Build

Requires **Rust 1.80+**, **Node.js 20+**, and platform build tools (Visual Studio C++ Build Tools on Windows; WebKitGTK deps on Linux).

```bash
npm install
npm run dev     # Launch Tauri dev window
npm run build   # Build native installer bundles
```

*(On Windows PowerShell with restricted script execution policy, use `npm.cmd`.)*

---

## Automated Releases

Pushing a version tag (`v*.*.*`) triggers `.github/workflows/release.yml`, which builds Windows `x64` (`.exe`), Linux `x64` (`.AppImage` & `.deb`), and macOS `arm64` + `x64` (`.dmg`) installers on GitHub Actions and uploads only the clean installer files to **GitHub Releases**.
