#!/usr/bin/env bash
# bin/roster-hold against real processes, in a temporary claim folder. Run: bash tests/roster-hold.sh
# About a minute: one case waits out the 45 s between two looks.
set -u
RH="$(cd "$(dirname "$0")/.." && pwd)/bin/roster-hold"
D=$(mktemp -d)
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
host=$(hostname | tr '[:upper:]' '[:lower:]' | cut -d. -f1)
backdate() { touch -t "$(date -v-"$1"M +%Y%m%d%H%M.%S 2>/dev/null || date -d "-$1 min" +%Y%m%d%H%M.%S)" "$D/gpu.json"; }
pid_in_claim() { sed 's/.*"pid":\([0-9]*\).*/\1/' "$D/gpu.json"; }

"$RH" --dir "$D" gpu -- sleep 3 & P=$!; sleep 1
check "the claim names the command's own process" '[ "$(pid_in_claim)" = "$P" ]'
"$RH" --dir "$D" gpu -- true 2>/dev/null; code=$?
check "a second taker is refused with 3" '[ $code = 3 ]'
wait $P; sleep 3
check "the claim goes when the command ends" '[ ! -e "$D/gpu.json" ]'

"$RH" --dir "$D" gpu -- sh -c 'trap "" HUP; sleep 20' & P=$!; sleep 1
kill -HUP $P; sleep 1
check "a hangup the command ignores keeps the claim" '[ -e "$D/gpu.json" ]'
kill -9 $P; sleep 3
check "kill -9 of the command frees it" '[ ! -e "$D/gpu.json" ]'

sleep 60 & SP=$!
"$RH" --dir "$D" take gpu --pid $SP; sleep 3; backdate 50
"$RH" --dir "$D" gpu -- true 2>/dev/null; code=$?
check "a live holder's 50-minute-old claim is not taken (a machine that slept)" '[ $code = 3 ]'
kill $SP; sleep 3
check "take's claim goes when its process ends" '[ ! -e "$D/gpu.json" ]'

sleep 60 & SP=$!
"$RH" --dir "$D" take gpu --pid $SP --as 'training: lora-v2'
check "--as names the holder exactly" 'grep -q "\"name\":\"training: lora-v2\"" "$D/gpu.json"'
kill $SP; sleep 3

(umask 077; "$RH" --dir "$D" gpu -- sh -c 'sleep 1' --token secret) & sleep 0.5
check "a claim is readable by every user whatever the umask" '[ "$(ls -l "$D/gpu.json" | cut -c1-10)" = "-rw-r--r--" ]'
check "its default name is the program's, without its arguments" 'grep -q "\"name\":\"roster-hold sh\"" "$D/gpu.json" && ! grep -q secret "$D/gpu.json"'
wait; sleep 3

# pid 1 stands for another user's live process; Git Bash has no MSYS process 1.
if [ "$(uname -o 2>/dev/null)" != Msys ]; then
  printf '{"sessionId":"process:%s:1","name":"daemon","since":"2026-12-18T10:00:00.000Z","pid":1,"host":"%s","user":"nobody-else"}' "$host" "$host" > "$D/gpu.json"
  "$RH" --dir "$D" release gpu 2>/dev/null; code=$?
  check "another user's live hold can't be released" '[ $code = 3 ] && [ -e "$D/gpu.json" ]'
fi

# A claim made a moment ago stands for the grace, even with its process gone: roster's rule.
sleep 0 & DP=$!; wait $DP
printf '{"sessionId":"process:%s:%s","name":"new","since":"%s","pid":%s,"host":"%s"}' "$host" "$DP" "$(date -u +%Y-%m-%dT%H:%M:%S).000Z" "$DP" "$host" > "$D/gpu.json"
"$RH" --dir "$D" gpu -- true 2>/dev/null; code=$?
check "a claim younger than the grace is not taken, its process gone or not" '[ $code = 3 ]'
rm -f "$D/gpu.json"

# The heartbeat keeps nothing its caller had open: a lock held through it would block others for the whole command.
exec 7>"$D/caller.lock"
"$RH" --dir "$D" gpu -- sleep 4 & P=$!; sleep 1
exec 7>&-
# pgrep where there is one; Git Bash has none, and its ps -ef shows the full command line.
if command -v pgrep >/dev/null; then beat=$(pgrep -f "roster-hold __beat $D/gpu.json" | head -1)
else beat=$(ps -ef | grep "[_]_beat $D/gpu.json" | awk '{print $2}' | head -1); fi
check "the heartbeat runs" '[ -n "$beat" ]'
if command -v lsof >/dev/null; then
  check "the heartbeat has not kept its caller's open files" '! lsof -p "$beat" 2>/dev/null | grep -q caller.lock'
else echo "skip the heartbeat's open files: no lsof here"; fi
wait $P; sleep 3; rm -f "$D/caller.lock"

# Its numbers are hooks/core.ts's, their one home.
core="$(dirname "$RH")/../hooks/core.ts"
ms() { sed -n "s/^export const $1 = \([0-9_]*\).*/\1/p" "$core" | tr -d _; }
nums=$(sed -n 's/^tick=\([0-9]*\) guard_stale=\([0-9]*\) two_look=\([0-9]*\) look_max=\([0-9]*\) grace=\([0-9]*\)$/\1 \2 \3 \4 \5/p' "$RH")
want="$(( $(ms TICK_MS) / 1000 )) $(( $(ms GUARD_STALE_MS) / 1000 )) $(( $(ms TWO_LOOK_MS) / 1000 )) $(( $(ms LOOK_MAX_MS) / 1000 )) $(( $(ms LIVE_GRACE_MS) / 1000 ))"
check "its claim numbers are core.ts's ($want)" '[ "$nums" = "$want" ]'

printf '{"sessionId":"old","name":"old session","since":"2026-12-18T10:00:00.000Z"}' > "$D/gpu.json"; backdate 10
"$RH" --dir "$D" gpu -- true 2>/dev/null; code=$?
check "a claim with no process is not taken at first look" '[ $code = 3 ]'
S=$(date +%s); "$RH" --dir "$D" gpu --wait 70 -- true; code=$?
check "it is taken after two looks 45 s apart" '[ $code = 0 ] && [ $(( $(date +%s) - S )) -ge 45 ]'

sleep 3
rm -f "$D"/gpu.json "$D"/gpu.json.taking*
rmdir "$D"
[ $fails = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
