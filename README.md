<div align="center">

<img src="./docs/icon.png" alt="GRabbit Logo" width="96" height="96" />

# GRabbit

**Download anything, faster.**  
A lightweight, 100% standalone 32-connection download manager, 4K social media grabber, and Shazam song recognizer for **Windows**, **macOS**, **Linux**, **Android**, and **Telegram** — with no browser extensions or external apps required.

[![Latest Release](https://img.shields.io/github/v/release/darka1pha/GRabbit-APP?style=flat-square&label=Release&color=38bdf8)](https://github.com/darka1pha/GRabbit-APP/releases/latest)
[![CI Status](https://img.shields.io/github/actions/workflow/status/darka1pha/GRabbit-APP/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/darka1pha/GRabbit-APP/actions/workflows/ci.yml)
[![Release Build](https://img.shields.io/github/actions/workflow/status/darka1pha/GRabbit-APP/release.yml?style=flat-square&label=Release%20Pipeline)](https://github.com/darka1pha/GRabbit-APP/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](./LICENSE)

[**Official Website**](https://grabbit.darkalpha.ir) · [**GitHub Pages Mirror**](https://darka1pha.github.io/GRabbit-APP/) · [**All Releases**](https://github.com/darka1pha/GRabbit-APP/releases) · [**Setup Guide**](#-quick-setup--usage-guide) · [**Report an Issue**](https://github.com/darka1pha/GRabbit-APP/issues)

</div>

---

## ⬇ Download Latest Release (`v1.5.1`)

All official builds are compiled automatically via GitHub Actions and published on the [**GitHub Releases**](https://github.com/darka1pha/GRabbit-APP/releases/latest) page:

| Platform | Package Type | Requirements | Direct Download |
| :--- | :--- | :--- | :--- |
| **Windows Installer** *(Recommended)* | Full NSIS Setup (`.exe`) | Windows 10 / 11 (64-bit) | [**Download `GRabbit-Setup-1.5.1.exe`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-Setup-1.5.1.exe) |
| **Windows Portable** | Zero-Install Standalone (`.exe`) | Windows 10 / 11 (64-bit) | [**Download `GRabbit-1.5.1-portable.exe`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-portable.exe) |
| **macOS (Apple Silicon / Intel)** | Universal DMG (`.dmg`) | macOS 12+ | [**Apple Silicon**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-arm64.dmg) · [**Intel**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-x64.dmg) |
| **Linux (x64)** | AppImage / Debian (`.AppImage`, `.deb`) | Ubuntu / Debian / Arch / Fedora | [**AppImage**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-x86_64.AppImage) · [**`.deb`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-amd64.deb) |
| **Android Mobile App** | Universal APK (`.apk`) | Android 8.0+ | [**Download `GRabbit-v1.5.1.apk`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-v1.5.1.apk) |
| **Checksums** | SHA-256 Hashes (`.txt`) | All Platforms | [**View `SHA256SUMS.txt`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/SHA256SUMS.txt) |

### Package Managers (`winget` & Homebrew)
Ready-to-use manifests are generated automatically with every release under [`packaging/`](packaging/README.md):
```powershell
# Windows (winget manifest: DarkAlpha.GRabbit)
winget validate --manifest packaging/winget/manifests/d/DarkAlpha/GRabbit/1.5.1
```
```bash
# macOS (Homebrew Cask)
brew install --cask packaging/homebrew/Casks/grabbit.rb
```

> 📦 Browse all versions and release notes at **[github.com/darka1pha/GRabbit-APP/releases](https://github.com/darka1pha/GRabbit-APP/releases)**.

---

## ✨ Highlights

| Feature | Description |
| :--- | :--- |
| **⚡ 32-Connection Segmented Engine** | Splits large HTTP downloads into up to 32 parallel byte-range streams with live per-segment progress, exponential-backoff retries, pause/resume, and bandwidth speed limits. |
| **🎬 4K / 8K Social Media Grabber** | Powered by pre-bundled `yt-dlp` and `FFmpeg`. Grab video and MP3/M4A audio from **YouTube** (videos, Shorts, playlists), **Instagram** (Reels, posts), **TikTok** (watermark-free), **Spotify**, **SoundCloud**, and **X / Twitter**. |
| **🎵 Built-In Shazam Song Recognition** | Identify unknown songs from any social media link, local audio/video file, or live microphone (Android) using on-device acoustic fingerprinting—complete with cover art and 1-click *Find & Download*. |
| **🔐 Built-In Sign-In & Media Preview** | Sign in directly inside GRabbit Desktop to capture cookies for age-restricted/private content (no Chrome/Edge needed), pick specific subtitle languages, and preview completed downloads in the built-in player. |
| **📱 Standalone Android App** | Runs `yt-dlp`, `FFmpeg` and Shazam fingerprinting on the phone itself, so it needs no PC. Share links from YouTube, Instagram, or TikTok via the **Android Share Sheet → GRabbit**, pick any quality up to 4K, play media offline, save to Gallery, or optionally forward downloads to your Desktop over Wi-Fi. |
| **🗂️ Smart Queues & Night Scheduler** | Organize tasks into custom queues, auto-sort into category subfolders, schedule start/stop hours, verify MD5/SHA-256 checksums, and trigger post-queue Sleep/Shutdown actions. |
| **🤖 Interactive Telegram Bot & Converter** | Grab social links (including multi-link batches), 1-tap retry, thumbnail previews, multi-window Shazam song ID, plus instant **Voice ↔ MP3**, **Video → MP3 / Voice / Video Note / GIF / Compress / Mute** conversion right inside Telegram. |

---

## 📖 Quick Setup & Usage Guide

### 1. Windows Desktop App
1. Download and run [**`GRabbit-Setup-1.5.1.exe`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-Setup-1.5.1.exe) (or launch [**`GRabbit-1.5.1-portable.exe`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-1.5.1-portable.exe)). Both `yt-dlp` and `FFmpeg` are bundled inside automatically.
2. **Unified Omnibar:** Paste any direct file link (`.iso`, `.zip`, `.mp4`), magnet link, or YouTube/Instagram/TikTok/Spotify/SoundCloud URL right into the top Omnibar—or use **+ Add** / **Batch** for multi-URL lists and URL patterns.
3. **Slide-Over Inspector & 1-Click Speed Limit:** Click any download to open the slide-over inspector drawer (live speed sparkline, segments, checksums), and toggle global speed limits from the bottom status strip.
4. **Global Quick Grab Shortcut:** Press `Ctrl + Alt + G` anywhere in Windows to open the floating Quick Grab bar without leaving your current window.

### 2. Android Mobile App (`.apk`)
1. Download [**`GRabbit-v1.5.1.apk`**](https://github.com/darka1pha/GRabbit-APP/releases/latest/download/GRabbit-v1.5.1.apk) on your Android device and tap to install *(allow "Install unknown apps" if prompted)*.
2. **Share from Any App:** While watching a video in YouTube, Instagram, TikTok, or X, tap **Share → GRabbit** to inspect qualities and start downloading immediately.
3. **Desktop Wi-Fi Sync (Optional):** Go to **Settings → Desktop RPC Bridge**, scan the QR code from Desktop Settings (or enter your PC's local LAN IP and port `31542`), and send heavy downloads straight from your phone to your PC.

### 3. Telegram Bot (`apps/telegram-bot`)
1. Copy `apps/telegram-bot/.env.example` to `apps/telegram-bot/.env` and set `BOT_TOKEN`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `ADMIN_USER_IDS`.
2. For local dev without Docker, run `pnpm --filter @grabbit/telegram-bot run setup:binaries` to download verified `yt-dlp` and `ffmpeg` automatically, or start the full Docker stack:
   ```bash
   cd apps/telegram-bot
   docker compose up -d --build
   ```

---

## 🏗️ Monorepo Architecture

```text
GRabbitApp/
├── apps/
│   ├── desktop/          # Electron + React 19 + Vite desktop app (Windows NSIS & Portable)
│   ├── mobile/           # React Native + Expo SDK 58 mobile app (Android APK)
│   └── telegram-bot/     # Grammy + BullMQ Telegram Bot backend service
│
├── packages/
│   ├── core/             # Platform detection, URL parsers & byte-segment calculation
│   ├── api/              # Typed HTTP & RPC client abstractions
│   ├── types/            # Shared TypeScript interfaces across Desktop, Mobile & Bot
│   ├── schemas/          # Runtime Zod validation schemas
│   ├── utils/            # Formatting, speed/ETA math & filename sanitization
│   └── config/           # Shared constants, default ports & file extension presets
│
├── docs/                 # Official Landing Page (https://grabbit.darkalpha.ir) & Architecture docs
└── .github/workflows/    # Automated CI, Multi-Platform Release & GitHub Pages pipelines
```

---

## 💻 Development & Building from Source

### Prerequisites
- **Node.js** `>= 24` (pinned in [`.nvmrc`](.nvmrc))
- **pnpm** `>= 12` (`corepack enable pnpm`)

### Install & Run
```bash
# Install all workspace dependencies
pnpm install

# Launch Desktop app in development mode
pnpm --filter grabbit-desktop dev

# Launch Mobile app with Expo
pnpm --filter @grabbit/mobile start
```

### Verification & Production Packaging
```bash
# Typecheck all 9 packages & apps
pnpm typecheck

# Run full unit & integration test suite (Vitest)
pnpm test

# Build Windows Installer (.exe) & Portable executable
pnpm build:desktop
```

---

## 📄 License

Released under the **MIT License** · Copyright © [DarkAlpha](https://github.com/darka1pha)
