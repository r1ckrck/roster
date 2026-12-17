# Status

- Homelab's `srv-spawn` (homelab commit 94f2b16) adds two brief lines that `server/bin/srv-spawn` lacks: workers copy the desk (`$SRV_DESK`) on every message to the requester, and a worker whose result asks the requester something stays open until the answer arrives. Fold them into `server/bin/srv-spawn`, so the two copies match again.
