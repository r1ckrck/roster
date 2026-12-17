# Status

- Unverified: whether `$.session.send` to the session itself wakes it when idle. The overdue reminder in `tick` relies on it; a waiter has the background-wait hint as well.
- Every waiter's background wait ends when the holder releases, so waiters behind the first spend a turn and find themselves still in line.
- A waiter whose roster stopped is skipped after `HEARTBEAT_STALE_MS`. Nothing in the refusal points the person to `/roster free`.
- 0.3.1 (refusals lead with "wait:") and 0.3.2 (background-wait hint, stale-claim sweep) are committed, not pushed. Rick pushes. Neither has run on the PC or in a live two-session check.
- The homelab desk's `srv-*` scripts (`/opt/homelab/scripts/srv/`) are an older copy of `server/bin/`: `lib.sh` and `srv-spawn` there hard-code `SRV_DESK` and `SRV_DIR` and read no `~/.config/srv/env`. Rick approved bringing them up to roster's version; the homelab desk is waiting for him to confirm there.
