# Status

- Unverified: whether `$.session.send` to the session itself wakes it when idle. The self-wake in `refreshMachine` and the overdue reminder in `tick` rely on it. If it doesn't, a waiter's turn passes to the next after `FIRST_CLAIM_MS`.
- Commit `69d5957` (backgrounded commands keep their holds, and the four smaller fixes) has not run on the PC. Run `claude plugin test` there before the next release.
- A waiter whose roster stopped is skipped after `HEARTBEAT_STALE_MS`. Nothing in the refusal points the person to `/roster free`.
- Roster's refusal tells an agent to do other work or end its turn. Rick's user-level rule tells agents to report the hold's age and holder to him. Decide whether the refusal text should say the same.
- The homelab desk's `srv-*` scripts (`/opt/homelab/scripts/srv/`) are an older copy of `server/bin/`: `lib.sh` and `srv-spawn` there hard-code `SRV_DESK` and `SRV_DIR` and read no `~/.config/srv/env`. Updating them is homelab's call.
