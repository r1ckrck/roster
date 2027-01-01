# Status

## Open
- 0.8.0 is published. `axon/test` and `tests/roster-hold.sh` have not run on Windows.
- Two rare gaps in `axon/roster-axon.ts`, found by reading Pi's code and not reproduced. Closing them needs a sign from axon that it is about to close.
  - `/quit` can wait up to 1 s before it aborts the run. If the run ends by itself in that time, a waiting message is handed over and acked, and its answer is cut off.
  - When another extension's shutdown handler is slow, the 30 s tick can hand over a message while axon closes.
