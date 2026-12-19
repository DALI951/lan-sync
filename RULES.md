# RULES — LAN Sync

## Stack
- Node 24+, zero npm dependencies. ESM. `shared/` is the single source of truth.
- `shared/protocol.js` + `shared/store.js` run unchanged in Node and in the WebView.
- PC host: `host/server.js` — localhost admin on 127.0.0.1:47610, LAN API/WS on a detected **private** IPv4 at :47611, UDP discovery on :47620.
- Android: thin WebView shell in `android/`, serves the same `app/` + `shared/` files from 127.0.0.1 via `AssetServer` (ES modules need an http origin).
- No Supabase / Firebase / cloud DB / external sync service. Ever in v1.

## Commands (exact working directory)
- `C:\Users\dali\Projects\lan-sync` → `npm test` (all tests), `npm run host` (PC host), `npm run assets` (copy app+shared into Android assets).
- `C:\Users\dali\Projects\lan-sync\android` → `gradlew.bat assembleDebug`, APK at `app\build\outputs\apk\debug\app-debug.apk`.
- Bump version in `package.json`, `android/app/build.gradle` (versionCode + versionName) and `MainActivity.JsBridge.version()` together.

## Conventions
- Records: `{ id, kind: task|timer|history|stats, data, rev, updatedAt, deviceId, deleted }`.
- Mutations: `{ id, kind, recordId, op, baseRev, data, deviceId, ts }`; `baseRev` is the revision the writer saw.
- Host is authoritative. Stale write → `conflict` record, host data wins until the user explicitly forces an overwrite.
- `stats` is server-derived; a device may never write it. History is append-only.
- Cursor = monotonically increasing change seq. `/api/changes?since=<cursor>` is the only incremental path.
- All authenticated payloads (HTTP bodies + WS messages) are AES-256-GCM envelopes keyed by a random 256-bit session key. PIN is only for pairing.
- Every new feature ships with tests in `tests/`. Battery green before commit.

## Do not
- Do not bind the LAN server to `0.0.0.0`; bind to the detected private interface and reject non-private peers.
- Do not log PINs, session tokens or session keys into files or chat.
- Do not store secrets in memory files, RULES.md or HANDOFF.md.
- Do not claim real-device verification from a passing unit test — that is explicitly UNVERIFIED until Dali tests on his phone.

## Decisions
- 2026-12-19: v1 is LAN-only, modular sync layer (`shared/`) so a cloud transport can replace `host/server.js` without touching the app.
- 2026-12-19: WebView + localhost asset server instead of Capacitor, to avoid JS-module/file-origin breakage and keep one codebase.
- 2026-12-19: no TLS in v1; payload encryption + 256-bit session token over a trusted LAN is the stated security boundary. WSS is a later upgrade, not a silent assumption.
- 2026-12-19: pairing sessions are cleared when the host is disabled, so "host off" is an honest security boundary.
