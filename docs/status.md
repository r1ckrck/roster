# Status

- Unverified: whether `$.session.send` to the session itself wakes it when idle. The self-wake in `refreshMachine` and the overdue reminder in `tick` rely on it. If it doesn't, a waiter's turn passes to the next after `FIRST_CLAIM_MS`.
- A waiter whose roster stopped is skipped after `HEARTBEAT_STALE_MS`. Nothing in the refusal points the person to `/roster free`.
- 0.3.1 (one-at-a-time refusals lead with "wait:") is committed, not pushed. Rick pushes.
- The homelab desk's `srv-*` scripts (`/opt/homelab/scripts/srv/`) are an older copy of `server/bin/`: `lib.sh` and `srv-spawn` there hard-code `SRV_DESK` and `SRV_DIR` and read no `~/.config/srv/env`. Updating them is homelab's call.
