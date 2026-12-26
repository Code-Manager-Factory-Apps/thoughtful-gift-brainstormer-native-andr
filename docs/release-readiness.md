# Release Readiness & Real-Device Matrix

This document tracks packaging instructions, signing dependencies, the real-device verification matrix, and post-publication artifact checks for **Kindred**.

## 1. Packaging Instructions

### Standalone Web (`dist/`)
1. Run `npm ci && npm run typecheck && npm run build`.
2. Verify `dist/index.html` and assets with `node scripts/verify-release.mjs --check-dist`.
3. Run `npx playwright test` against `vite preview` (or `PLAYWRIGHT_BASE_URL` once deployed).

### Desktop (macOS `.dmg` / `.app.tar.gz`, Windows `.msi` / `.exe`, Linux `.AppImage` / `.deb`)
1. Ensure Rust targets and Tauri v2 system dependencies are installed.
2. Run `npx tauri build` on the target OS (or via CI matrix).
3. Collect installers from `src-tauri/target/release/bundle/`.

### Mobile (Android `.apk` / `.aab`, iOS `.ipa`)
1. **Android**: Install Android SDK/NDK and Java 17+. Run `npx tauri android init` (if not initialized) then `npx tauri android build`.
2. **iOS**: On macOS with Xcode 15+, run `npx tauri ios init` (if not initialized) then `npx tauri ios build`.

---

## 2. Signing Dependencies & Open Gates

Missing signing credentials, physical device test runs, or published release links remain **open gates** and must never be marked complete without recorded evidence.

| Platform | Required Signing / Credentials | Current Gate Status |
| --- | --- | --- |
| **Android** | Release upload keystore (`KEYSTORE_PATH`, alias, passwords) for `.aab` / `.apk` | **OPEN GATE** (requires release keystore) |
| **iOS** | Apple Developer Team ID, distribution certificate, provisioning profile | **OPEN GATE** (requires Apple signing & macOS/Xcode) |
| **macOS** | Developer ID Application certificate + Apple notarization (`xcrun notarytool`) | **OPEN GATE** (requires Apple Developer ID) |
| **Windows** | Authenticode code-signing certificate (`.pfx` / HSM) | **OPEN GATE** (requires Authenticode cert) |
| **Standalone Web** | None (static bundle published to `here.now` / GitHub Pages) | **OPEN GATE** (pending harness publication) |

---

## 3. Real-Device Verification Matrix

Record build, installation, launch, P2P pairing, and export evidence for each platform on the exact release commit.

| Target | Build Status | Install & Launch | Matching & Memory Prompt | Shortlist & PDF/Share | P2P Pair & Unpair | Evidence / Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **Standalone Web** (Desktop + Mobile Chromium) | Pending integration | Pending | Pending | Pending | Pending | Run `npx playwright test` |
| **Android** (Physical phone, API 31+) | Pending | Pending | Pending | Pending | Pending | Test LAN mDNS + `NEARBY_WIFI_DEVICES` |
| **iOS** (Physical iPhone, iOS 16+) | Pending | Pending | Pending | Pending | Pending | Test Local Network permission prompt & share sheet |
| **macOS** (Apple Silicon / Intel) | Pending | Pending | Pending | Pending | Pending | Test DMG mount, Gatekeeper, mDNS + print/PDF |
| **Windows** (Windows 11 x64) | Pending | Pending | Pending | Pending | Pending | Test MSI/NSIS install, Windows Firewall prompt, PDF |

---

## 4. Post-Publication Verification

After the harness publishes the public repository, live web app, and platform installers:

1. Create a manifest JSON listing the published URLs and expected SHA-256 checksums:
   ```json
   [
     { "label": "Web App", "url": "https://<published-url>/" },
     { "label": "Android APK", "url": "https://github.com/<org>/<repo>/releases/download/<tag>/app-release.apk", "sha256": "<hex>" },
     { "label": "macOS DMG", "url": "https://github.com/<org>/<repo>/releases/download/<tag>/Kindred.dmg", "sha256": "<hex>" },
     { "label": "Windows MSI", "url": "https://github.com/<org>/<repo>/releases/download/<tag>/Kindred.msi", "sha256": "<hex>" }
   ]
   ```
2. Verify all local release files and checksums:
   ```bash
   node scripts/verify-release.mjs --artifacts ./release-artifacts
   ```
3. Verify live published URLs and checksums:
   ```bash
   node scripts/verify-release.mjs --verify-urls ./release-manifest.json
   ```
4. Run the full black-box E2E suite against the live web URL:
   ```bash
   PLAYWRIGHT_BASE_URL=https://<published-url> npx playwright test
   ```
