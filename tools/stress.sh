#!/bin/sh
# Stress test for main-thread hangs: drives the built app through the interactions that have frozen it
# (switching large conversations, back-to-bottom, scrolling, resizing, find, stats) while sampling CPU.
# Fails if CPU stays above 90% for 5 s in a row, or if the hang watchdog writes a report.
#   tools/stress.sh [seconds-to-warm]
set -u
cd "$(dirname "$0")/.."
WARM=${1:-45}
APP=.build/OneCode.app/Contents/MacOS/OneCode
LOGS="$HOME/Library/Logs/OneCode"
mkdir -p "$LOGS"; before=$(ls "$LOGS" 2>/dev/null | grep -c '^hang-')
steps="size:1280x820;wait:8;select:Greeting;wait:$WARM"
for name in "搭建 LLM" "审查 deepep2-opt" "DSA Offload" "阅读 OneCode" "Greeting"; do
  steps="$steps;select:$name;wait:5;toTop;wait:2;toMiddle;wait:2;toBottom;wait:2;toTop;wait:1;toBottom;wait:2"
done
# A reply streaming in while the reader scrolls up and taps back-to-bottom (the case that froze the app).
steps="$steps;select:审查 deepep2-opt;wait:5;grow:25;wait:2;toTop;wait:2;toBottom;wait:1;toMiddle;wait:2;toBottom;wait:1;toTop;wait:1;toBottom;wait:3;toBottom;wait:12"
steps="$steps;size:900x700;wait:3;toBottom;wait:2;size:1500x950;wait:3;toTop;wait:2;toBottom;wait:2"
steps="$steps;find:import;wait:4;findFirst;wait:6;close;stats;wait:3;shot:stress"
rm -rf /tmp/onecode-stress
ONECODE_TOUR_WARM=1 "$APP" --tour /tmp/onecode-stress "$steps" > /tmp/onecode-stress.log 2>&1 &
sleep 3
streak=0 worst=0 samples=0 high=""
while pid=$(pgrep -f "^$APP" | head -1); [ -n "$pid" ]; do
  cpu=$(ps -o %cpu= -p "$pid" 2>/dev/null | tr -d ' ' | cut -d. -f1)
  [ -z "$cpu" ] && break
  samples=$((samples+1))
  if [ "$cpu" -gt 90 ]; then streak=$((streak+1)); else streak=0; fi
  [ "$streak" -gt "$worst" ] && worst=$streak
  [ "$cpu" -gt 60 ] && high="$high $cpu"
  sleep 1
done
after=$(ls "$LOGS" 2>/dev/null | grep -c '^hang-')
echo "samples=$samples longest-busy-streak=${worst}s peaks:${high:- none}"
echo "hang reports: $((after-before)) new"
grep "hang watchdog" /tmp/onecode-stress.log
if [ "$worst" -ge 5 ] || [ "$after" -gt "$before" ]; then echo "STRESS FAIL"; exit 1; fi
echo "STRESS PASS"
