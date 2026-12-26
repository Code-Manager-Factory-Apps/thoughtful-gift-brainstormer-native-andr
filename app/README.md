# Kindred — Thoughtful Gift Brainstormer

**Kindred** is a local-first, cross-platform gift brainstorming app built with **Tauri v2** (Rust + TypeScript/HTML/CSS) for **Android, iOS, macOS, Windows**, and **standalone web**.

Turn what you know about someone — their personality, hobbies, life events, shared memories, and budget — into personal gift ideas, shortlist and compare favourites, export a printable list or PDF, and optionally sync a shortlist with a small group (2–30 people) over serverless peer-to-peer pairing.

## Honest Limits

> Ideas come from our built-in library and the details you enter. We don’t link to shops or check prices or stock. Price ranges are rough estimates. Please check availability yourself.

## Quickstart

### Prerequisites
- **Node.js** 20+ and **npm**
- **Rust** (`rustup`, `cargo`) + Tauri v2 platform prerequisites (for native desktop/mobile builds)
- **Playwright** (`@playwright/test` + Chromium) for end-to-end browser verification

### Standalone Web
```bash
npm install
npm run typecheck
npm run build
npm run preview
```

The web build uses browser fallbacks (`localStorage` / `IndexedDB`, WebRTC data channels, Web Share / clipboard) and guards all Tauri calls behind `typeof window !== "undefined" && "__TAURI_INTERNALS__" in window`.

### Native Desktop & Mobile (Tauri v2)
```bash
# Desktop dev & build
npx tauri dev
npx tauri build

# Android (.apk / .aab)
npx tauri android build

# iOS (.ipa) — requires macOS + Xcode
npx tauri ios build
```

## Verification & Quality Checks

```bash
# Static security, Tauri-guard, and copy hygiene scan
node scripts/verify-release.mjs --static-only

# Verify built web bundle
node scripts/verify-release.mjs --static-only --check-dist

# Verify native release artifacts and compute SHA-256 checksums
node scripts/verify-release.mjs --artifacts ./release-artifacts

# Verify published URLs and checksums from a manifest
node scripts/verify-release.mjs --verify-urls ./docs/release-manifest.example.json

# End-to-end Playwright suite (desktop 1280px, mobile 390px, narrow 320px)
npx playwright test
# Or against a live published web URL:
PLAYWRIGHT_BASE_URL=https://example.here.now npx playwright test
```

## Documentation

- [Release Readiness & Real-Device Matrix](docs/release-readiness.md)
- [Security, Privacy, Local Network Limits & Recovery](docs/security-and-privacy.md)
- [Accessibility & Black-Box QA](docs/accessibility-and-qa.md)
