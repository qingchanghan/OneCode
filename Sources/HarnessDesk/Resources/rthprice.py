"""Read regular online token rates from the authenticated maas CLI on this Mac."""
import json
import re
import shutil
import subprocess
from decimal import Decimal, InvalidOperation
from pathlib import Path

FIELDS = {"input":"prompt_price", "output":"completion_price",
          "cacheRead":"cache_read_price", "cacheWrite":"cache_write_price"}

def normalise(rows):
    intervals = {}
    for row in rows:
        unit = "".join(str(row.get("price_unit","")).lower().split()).replace("／","/")
        scale = {"元/千token":1000,"元/百万token":1}.get(unit)
        if scale is None:
            raise ValueError("未知计价单位，请核对 RTH 在线平台价")
        try:
            values = {k:Decimal(str(row[v]))*scale for k,v in FIELDS.items()}
        except (InvalidOperation, KeyError):
            raise ValueError("此服务没有完整的在线 token 单价")
        if not all(v.is_finite() and 0 <= v <= Decimal("1e16") for v in values.values()):
            raise ValueError("单价无效")
        label = (row.get("context_range") or row.get("type") or "default").strip().lower()
        if label == "default":
            band = (0,None)
        else:
            match = re.fullmatch(r"([0-9]+)(k?)-([0-9]+)(k?)",label)
            if not match: raise ValueError("上下文区间无法自动识别，请核对阶梯价")
            lo,lu,hi,hu = match.groups()
            band = (int(lo)*(1000 if lu else 1), int(hi)*(1000 if hu else 1))
        if band in intervals and intervals[band]!=values:
            raise ValueError("同一规格有多组价格，请到 RTH 确认")
        intervals[band]=values
    ordered=sorted(intervals,key=lambda band:band[0])
    if not ordered or ordered[0][0]!=0: raise ValueError("缺少基础单价")
    for i,(lo,hi) in enumerate(ordered):
        if (hi is not None and hi<=lo) or (i and lo!=ordered[i-1][1]):
            raise ValueError("上下文区间重叠或不连续")
    rates=[{k:float(v) for k,v in intervals[b].items()} for b in ordered]
    return dict(rates[0],currency="CNY",tiers=[dict(rate,abovePromptTokens=band[0]) for band,rate in zip(ordered[1:],rates[1:])])

def lookup(service_id):
    if not re.fullmatch(r"[0-9]{1,32}",service_id): raise ValueError("请输入完整的数字服务 ID")
    cli=shutil.which("maas") or next((p for p in ("/opt/homebrew/bin/maas","/usr/local/bin/maas") if Path(p).is_file()), None)
    if not cli: raise ValueError("这台 Mac 未安装独立 maas CLI")
    run=subprocess.run([cli,"service","get",service_id],capture_output=True,timeout=25)
    if run.returncode: raise ValueError("maas 查询失败，请在 Mac 确认登录和服务 ID")
    row=json.loads(run.stdout).get("data") or {}
    return {"name":row.get("server_name") or service_id,"source":row.get("source") or "",
            "price":normalise(row.get("pricing_list") or [])}
