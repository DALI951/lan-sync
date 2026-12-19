# LAN Sync (v1.0.0)

Local network synchronization between a PC (primary host) and an Android device (paired client).
No Supabase, no Firebase, no cloud database, no external sync service. One shared JavaScript
codebase runs on both platforms.

## What syncs
Tasks and edits, completion status, focus timer state, completion history, derived statistics.

## Architecture
```
PC  ── localhost:47610 ── admin UI (Enable LAN Sync, PIN, paired devices)
    └── private LAN IP:47611 ── HTTP API + WebSocket  ── Android WebView client
        UDP :47620 ── discovery (phone finds the PC automatically)

shared/protocol.js + shared/store.js  →  used by BOTH sides unchanged
app/                                  →  same UI served on PC and inside the APK
android/                              →  thin WebView shell + UDP discovery bridge
host/server.js                        →  authoritative database + pairing + transport
```

## PC — run it
Requires Node 24+ (Node 22 also works).

```powershell
cd C:\Users\dali\Projects\lan-sync
npm run host
```

Open `http://127.0.0.1:47610`. LAN Sync is **off** until you click **Enable LAN Sync**.
When enabled, the page shows the LAN address and a six-digit PIN that rotates every 5 minutes.

## Android — build it
```powershell
cd C:\Users\dali\Projects\lan-sync
npm run assets
cd android
.\gradlew.bat assembleDebug
```
APK: `android\app\build\outputs\apk\debug\app-debug.apk`

On the phone: **Find hosts** (UDP discovery) or type `http://<PC-IP>:47611`, enter the PIN and a
device name, then **Pair device**. The status pill shows `CONNECTED`, `RECONNECTING` or
`HOST OFFLINE`. After pairing, changes flow both ways in real time.

## Security model (read this honestly)
- The LAN server binds to a detected **private** IPv4 interface, never `0.0.0.0`, and rejects public-IP peers.
- The six-digit PIN is only for pairing: 5-minute lifetime, 5 attempts per IP, then a 15-minute lockout.
- Pairing issues a separate random 256-bit session token **and** a separate 256-bit session key.
  The PIN is never reused as a credential. Sessions expire after 30 days and are cleared when the host is disabled.
- Every authenticated HTTP body and WebSocket message is an AES-256-GCM envelope encrypted with that
  session key. Incoming records are validated, sanitized and size-limited.
- **No TLS in v1.** Payload encryption protects the data, but the LAN must be trusted. Do not expose
  the port to the internet. WSS/certificate pinning is the intended v2 upgrade, not a claim made here.

## Sync behaviour
- Host is authoritative. Each record carries `rev`; a write carries the `baseRev` it was based on.
- Stale write → `conflict` card on the client: **Keep mine** forces a new revision, **Use host version** dismisses.
- Mutation IDs are deduplicated server-side; history records are append-only; `stats` cannot be written by a device.
- After a reconnect the client resumes from its cursor; if the cursor is invalid it pulls a full snapshot.
- Graceful host shutdown sends a `host_shutdown` notice so the phone shows "host offline" instead of a silent failure.

## Tests
```powershell
cd C:\Users\dali\Projects\lan-sync
npm test
```
16 tests: PIN randomness, AES-GCM round-trip/tamper, IP allowlist, mutation validation, stats,
revisions/conflicts/duplicates/deltas, UDP discovery, pairing, rate lock, encrypted API, WS broadcast,
shutdown notice, session expiry after disable, initial snapshot on re-pair.

## Real-device checklist (not yet performed)
1. Both devices on the same Wi-Fi; run the PC host and enable LAN Sync.
2. Phone finds the host, pairs with the PIN; add a task on each side and confirm it appears on the other.
3. Start/pause the timer on the phone; confirm the PC clock matches.
4. Complete a task on the PC; confirm history + statistics update on the phone.
5. Turn off phone Wi-Fi for 30s, turn it back on; confirm `RECONNECTING` → `CONNECTED` and no duplicates.
6. Edit the same task on both devices while one is offline; confirm the conflict card appears and resolves safely.
7. Disable LAN Sync on the PC; confirm the phone shows `HOST OFFLINE`, and that re-pairing needs the new PIN.
