---
description: Run the LAN Sync verification battery
---
Working directory: `C:\Users\dali\Projects\lan-sync`

1. `npm test` — all 15 tests must pass.
2. `node --check host/server.js`, `node --check app/main.js`, `node --check app/sync-core.js`.
3. `npm run assets` — shared web app must copy into `android/app/src/main/assets/`.
4. Report PASS/FAIL with the actual test count. Never claim real-device verification from these checks.
