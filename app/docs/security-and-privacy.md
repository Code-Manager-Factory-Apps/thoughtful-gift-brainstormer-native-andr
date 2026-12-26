# Security, Privacy, Local Network Limits & Recovery

## 1. Security-by-Design (OWASP & Discipline 16)

- **Zero hardcoded secrets**: No API keys, tokens, or credentials exist in `src/` or `src-tauri/`. Verified by `node scripts/verify-release.mjs --static-only`.
- **XSS & injection prevention**: All UI rendering uses `document.createElement` and `textContent` (zero `innerHTML`, `outerHTML`, `eval`, or `new Function`). Untrusted user input (descriptions, memories, notes, peer names) is never interpreted as HTML.
- **Parameterized SQLite**: Native storage (`src-tauri/src/storage.rs`) uses parameterized queries via `rusqlite` — no dynamic SQL string concatenation.
- **Strict Tauri capabilities & web isolation**: Native commands are invoked only through `src/platform.ts` after checking `typeof window !== "undefined" && "__TAURI_INTERNALS__" in window`. Static `@tauri-apps/*` imports are forbidden outside `src/platform.ts`.
- **Authenticated P2P transport**:
  - Ephemeral room identifiers are advertised locally without exposing personal board contents.
  - Short room codes authenticate pairing using a password-authenticated exchange, binding verified peer keys to encrypted sessions.
  - Invites are single-use with expiration, attempts are rate-limited, and host approval is required before board replication begins.

## 2. Local Network Limits (Peer-to-Peer Sync)

Kindred uses **serverless peer-to-peer sync** (no central server, no user accounts, no cloud database). Because discovery and transport rely on local or direct peer connectivity, the following platform limits apply:

- **Same-subnet / AP isolation**: On public, hotel, or corporate Wi-Fi networks with **AP/client isolation** enabled, devices cannot discover each other via mDNS/local broadcast. Use a personal mobile hotspot or a standard home Wi-Fi network.
- **iOS**: Requires `NSLocalNetworkUsageDescription` and `NSBonjourServices` in `Info.plist`. If the user denies the iOS "Local Network" permission prompt, local discovery will fail until enabled in **Settings → Privacy & Security → Local Network**.
- **Android**: Android 13+ requires `NEARBY_WIFI_DEVICES` (or location/Wi-Fi multicast permissions on older APIs) and a `WifiManager.MulticastLock` for mDNS discovery. Battery-saver modes may throttle background sockets.
- **macOS & Windows**: First launch of P2P hosting may trigger an OS firewall dialog asking to allow incoming connections on the local network. Denying this blocks peer joins.
- **Standalone Web (WebRTC)**: Browser-to-browser pairing uses WebRTC data channels. Restrictive symmetric NATs or corporate firewalls without STUN/ICE reachability may prevent direct connection; both peers should be on a permissive network.

## 3. Privacy & Data Handling

- **Local-first by default (Tier 1)**: Profile drafts, gift boards, and shortlists stay on-device in SQLite (native) or `localStorage` / `IndexedDB` (web).
- **Opt-in group sync (Tier 2)**: Only boards explicitly shared by creating/joining a room are replicated to approved peers.
- **Zero telemetry or affiliate links**: No analytics SDKs, no third-party tracking scripts, no external shopping/affiliate links, and no public database hosted on vm1 or Code Manager.
- **Sample isolation**: The built-in example ("hiker who just became a new dad") is kept separate from personal boards and can be cleared cleanly without leaving residual data.

## 4. Backup & Recovery

- **Exporting a board bundle**: Use the storage `exportBundle` / board export flow to save a portable JSON backup of your boards and shortlists.
- **Restoring / merging**: Use `importBundle` in **merge** mode (to combine without overwriting newer local edits) or **replace** mode (to restore a clean snapshot).
- **Revoking a peer**: Open the paired-devices list on the shared board and choose **Unpair / Revoke**. The peer's key is removed from the authorized board list and future sync frames from that device are rejected.
- **Clearing local data**: Use **Clear all details** on the profile form to remove drafts, or clear browser site data / app storage to reset the device completely.
