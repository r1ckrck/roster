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

printf '{"sessionId":"old","name":"old session","since":"2026-12-18T10:00:00.000Z"}' > "$D/gpu.json"; backdate 10
"$RH" --dir "$D" gpu -- true 2>/dev/null; code=$?
check "a claim with no process is not taken at first look" '[ $code = 3 ]'
S=$(date +%s); "$RH" --dir "$D" gpu --wait 70 -- true; code=$?
check "it is taken after two looks 45 s apart" '[ $code = 0 ] && [ $(( $(date +%s) - S )) -ge 45 ]'

sleep 3
rm -f "$D"/gpu.json "$D"/gpu.json.taking*
rmdir "$D"
[ $fails = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
