# Status

- Unverified: whether `$.session.send` to the session itself wakes it when idle. The overdue reminder in `tick` relies on it; a waiter has the background-wait hint as well.
- Every waiter's background wait ends when the holder releases, so waiters behind the first spend a turn and find themselves still in line.
- A waiter whose roster stopped is skipped after `HEARTBEAT_STALE_MS`. Nothing in the refusal points the person to `/roster free`.
- 0.3.2 is published. The PC and server updates and the PC test are in progress; neither has had a live two-session check.
