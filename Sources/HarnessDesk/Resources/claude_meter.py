"""Capture only official Claude Code status-line quota fields. Optional pipeline tap."""
import json
import math
import os
import sys
import tempfile
import time
from pathlib import Path

def capture(record):
    rates=record.get("rate_limits") or {}
    now=int(time.time())
    windows=[]
    specs=(
        ("five_hour","5 小时",300),
        ("seven_day","7 天",10080),
        ("seven_day_sonnet","7 天 · Sonnet",10080),
        ("seven_day_opus","7 天 · Opus",10080),
        ("seven_day_overage_included","7 天 · Fable 5",10080),
        ("spend_limit","消费额度",None),
    )
    for field,label,minutes in specs:
        row=rates.get(field) or {}
        used,reset=row.get("used_percentage"),row.get("resets_at")
        if type(used) not in (int,float) or not math.isfinite(used) or not 0<=used<=100: continue
        resets_at=None
        if type(reset) in (int,float) and math.isfinite(reset):
            if reset<=now: continue
            resets_at=int(reset)
        windows.append(dict(label=label,usedPercent=round(float(used),1),remainingPercent=round(max(0.0,100.0-float(used)),1),windowDurationMins=minutes,resetsAt=resets_at))
    if not windows: return
    root=Path(os.environ.get("HARNESSDESK_HOME") or Path(os.environ.get("XDG_STATE_HOME") or Path.home()/".local/state")/"harnessdesk")
    root.mkdir(parents=True,exist_ok=True,mode=0o700)
    with tempfile.NamedTemporaryFile(dir=root,delete=False,mode="w") as handle:
        try:
            json.dump(dict(fetchedAt=now,limits=windows),handle,ensure_ascii=False)
            handle.flush()
            os.replace(handle.name,root/"claude-quota.json")
        finally:
            Path(handle.name).unlink(missing_ok=True)

if __name__=="__main__":
    raw=sys.stdin.buffer.read()
    try:
        capture(json.loads(raw))
    except (ValueError,OSError,TypeError,AttributeError): pass
    if "--pass-through" in sys.argv: sys.stdout.buffer.write(raw)
