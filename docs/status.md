# Status

## Open
- roster 0.7.0 is published and runs on the Mac. The other devices still have to update.
- Two rare gaps in `pi/roster-pi.ts`, found by reading Pi's code and not reproduced. Closing them needs a sign from Pi that it is about to close.
  - `/quit` can wait up to 1 s before it aborts the run. If the run ends by itself in that time, a waiting message is handed over and acked, and its answer is cut off.
  - When another extension's shutdown handler is slow, the 30 s tick can hand over a message while Pi closes.
