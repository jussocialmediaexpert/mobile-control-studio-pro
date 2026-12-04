# Mobile Control Studio Pro

Apple macOS-inspired **Android (`adb` + `scrcpy`) & Apple iOS (`pymobiledevice3` / `libimobiledevice` + AirPlay)** Multi-Device Command Center with **Native APK Cloner**, **Fast Web Cloner**, **Storage Analyzer**, **File Explorer**, **Safe Cache Cleaner**, and companion **MCH Cloner PRO** Android app.

## Features
- **Unified Android + iOS Fleet**: Auto-detects connected Android phones (USB/Wi-Fi/Tailscale) and Apple iPhones/iPads (USB + Wireless Wi-Fi Sync) with live battery, OS version, and storage stats.
- **Zero-Scroll Adaptive SaaS UI**: Automatically adapts between wide desktop tables and narrow side-panel compact cards with zero clipping or horizontal scroll.
- **Multi-Device Mirroring**: Auto-tiled multi-phone mirroring for Android (`scrcpy`) and AirPlay Mirroring receiver launch (`UxPlay`) for iOS.
- **iOS Tools**: One-click Wi-Fi Sync enable, live Screenshots, Quick App Launch (auto-mapped to iOS Bundle IDs), and AFC File Explorer (Push / Pull / Delete).
- **App Cloner Pro (Android)**:
  - **Native APK Cloner**: Pulls installed single or multi-split APKs from connected Android phones, rewrites package IDs/authorities/permissions, badges real app icons, auto-heals R8/Meta/API-37 quirks, signs v1+v2+v3, and installs via `adb install-multiple`.
  - **Fast FB / Web Clones**: Builds ultra-lightweight (~17 KB) isolated WebView APKs in ~2 seconds.
  - **MCH Cloner PRO (Android App)**: Companion Apple iOS-style dark Android app (`build-cloner-app.js`) to browse installed apps and trigger native clones directly from the phone.
- **Storage Analyzer, File Explorer & Safe Cache Cleaner**: Visual storage breakdown, large file finder, leftover APK cleanup, `/sdcard` explorer, pull-to-PC, and safe `pm trim-caches` cleaning.

## Quick Start (Windows)
1. Install **Node.js 18+**, **JDK 17+**, **scrcpy** (includes `adb`), and **Android SDK Build-Tools 34** (`C:\Android\Sdk`).
2. Download `apktool.jar` (v2.9.3+) into `tools/apktool.jar` for Native APK Cloning.
3. Run `Mobile Control Studio Pro.vbs` or `start.bat` (opens `http://127.0.0.1:3847`).
