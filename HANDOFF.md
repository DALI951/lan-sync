# HANDOFF — LAN Sync v1.0.0

## Done
- Shared `protocol.js` (PIN, crypto envelopes, validation, stats) and `store.js` (revisions, conflicts, dedupe, delta log).
- PC host: localhost admin UI + LAN-only HTTP/WS + UDP discovery, 5-minute rotating PIN, rate limit, 256-bit session token/key, graceful shutdown notice.
- Client: pairing, discovery bridge, auto-sync, real-time WS changes, exponential reconnect, full-snapshot recovery, conflict UI.
- UI: tasks, completion, focus timer, completion history, statistics, connection status, host console.
- Android WebView shell + asset copy script + GitHub Actions APK build.
- `npm test`: 16/16 green — pairing, rate lock, encryption, UDP discovery, WS change, shutdown notice, conflict, duplicate, session expiry, initial snapshot.
- Live host verified on PC's real LAN IP (192.168.0.122:47611): PIN pair → encrypted snapshot → mutation → delta with derived stats.

## In progress
- Visual browser check of the UI (headless browser install running).
- Android APK local build blocked: no Android SDK present on this machine (`%LOCALAPPDATA%\Android\Sdk` missing). CI workflow will build it.

## Next
1. `npm run assets` then `cd android && gradlew.bat assembleDebug` once an Android SDK is available (or use CI artifact).
2. On PC: `npm run host` → http://127.0.0.1:47610 → Enable LAN Sync → read IP + PIN.
3. On phone: Find hosts (or type IP) → PIN → verify tasks/timer/history/stats move both ways.
4. Test airplane-mode reconnection and a same-task edit on both devices (conflict panel).

## Blocked
- Local APK build: Android SDK missing. Real-device verification: not done.

## Watch-outs
- Host must be enabled; until then only the localhost admin page exists.
- Disabling the host clears paired sessions; re-pair with the new PIN.
- UDP discovery binds INADDR_ANY so broadcast reaches it; replies go only to private peers.
- No TLS in v1: payload encryption over a trusted LAN only.
