---
description: Battery → commit → push LAN Sync
---
Working directory: `C:\Users\dali\Projects\lan-sync`

1. Run the `/battery` checks. Stop on any failure.
2. Refresh `HANDOFF.md` with honest current state.
3. `git add -A && git commit -m "LAN Sync: <what changed>" && git push` (author: DALI951 <dali951@users.noreply.github.com> if the repo has no local identity).
4. Report commit hash and test count. Never push PINs, tokens or session keys (the `data/` folder is gitignored).
