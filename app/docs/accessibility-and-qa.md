# Accessibility & Black-Box QA

## 1. Accessibility Standards

Kindred is designed to remain legible, keyboard-operable, and screen-reader friendly across phone, tablet, and desktop viewports:

- **Responsive & zoom**: Single-column thumb-reachable layout on phones (`390px` and `320px`), two-pane layout on desktop (`1280px`), with zero horizontal overflow at **320 CSS pixels** and **200% zoom**.
- **Semantic structure**: Landmarks (`<main id="main-content">`, `<nav aria-label="Main navigation">`), single `<h1>` per route (`#page-title`), `aria-current="page"` on active navigation items, and focus management on route/form submission.
- **Live announcements**: `#live-feedback` (`aria-live="polite"`) announces idea counts, save errors, and pairing/connection changes.
- **Non-color-only indicators**: Stars, votes, category tags, and sustainability/DIY badges always pair icons or color with text labels and `aria-pressed` / accessible names.
- **High-contrast warm palette**: Warm paper background (`#f6f2e9`) with dark ink text and visible focus rings.

## 2. Black-Box E2E Test Suite (`tests/e2e/`)

| Spec File | Coverage |
| --- | --- |
| `discovery-and-matching.spec.ts` | Clean web launch (no Tauri runtime errors), hiker + new dad + £60 + new-baby ≥12 ideas, joint-trait match, dynamic trait/filter updates, sustainable/budget narrowing, memory-tied idea, honest disclosure |
| `shortlist-and-export.spec.ts` | Starring into shortlist, personal notes, side-by-side comparison (estimated ratings), printable/PDF export with disclosure, `How it works` route |
| `peer-sync.spec.ts` | Two-context room code invite, peer join, host approval, paired-devices list, unpair/revoke |
| `accessibility-and-security.spec.ts` | 320px no-overflow check, semantic landmarks, `aria-live`, keyboard Tab navigation, XSS payload escaping, zero third-party network calls |

### Running E2E Tests

```bash
# Run against local production preview (starts `npm run preview` automatically)
npx playwright test

# Run a single project (e.g. narrow 320px accessibility checks)
npx playwright test --project=narrow-320

# Run against a live deployed web URL (e.g. here.now)
PLAYWRIGHT_BASE_URL=https://<live-url> npx playwright test
```
