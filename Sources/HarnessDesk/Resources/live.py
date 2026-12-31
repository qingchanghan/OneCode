"""Commands for an existing native owner. This worker runs on the owning host."""
import asyncio
import base64
import binascii
from decimal import Decimal, ROUND_HALF_UP
import errno
try:
    import fcntl
except ImportError:
    fcntl = None
import json
import math
import re
import subprocess
import signal
import os
from pathlib import Path
import stat
import shutil
import sqlite3
import ssl
import sys
import threading
import time
import uuid
from urllib.parse import urlsplit, parse_qs
import aiohttp
from aiohttp.client_exceptions import UnixClientConnectorError

class NativeError(RuntimeError):
    pass

def installed_mac_codex():
    if sys.platform != "darwin":
        return None
    candidates = [shutil.which("codex"),
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
        "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]
    return next((p for p in candidates if p and os.path.isfile(p) and os.access(p, os.X_OK)), None)

def _uploads_dir():
    home = Path.home()
    day = time.strftime("%Y%m%d")
    for base in (home / ".onecode", home / ".local" / "share" / "onecode", Path(f"/tmp/onecode-{os.getuid()}")):
        try:
            d = base / "uploads" / day
            d.mkdir(parents=True, exist_ok=True)
            if os.access(d, os.W_OK):
                return d
        except OSError:
            continue
    d = Path(f"/tmp/onecode-{os.getuid()}-uploads")
    d.mkdir(parents=True, exist_ok=True)
    return d


def _fmt_bytes(n):
    if n < 1024:
        return f"{n} B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n / (1024 * 1024):.1f} MB"


def materialize_uploaded_files(req):
    """Write base64 `req["files"]` onto the target host and append clean `[OneCode 附件]` references to `req["text"]`.
    Works uniformly for Codex, DeepSeek Harness, Antigravity, and Claude Code on both local Mac and remote SSH hosts."""
    raw_files = req.get("files")
    if not isinstance(raw_files, list) or not raw_files:
        return []
    if len(raw_files) > 8:
        raise NativeError("单次最多附带 8 个文件")
    out_dir = _uploads_dir()
    written = []
    lines = []
    for idx, f in enumerate(raw_files):
        if not isinstance(f, dict) or not f.get("data"):
            continue
        raw_name = os.path.basename(str(f.get("name") or f"file-{idx + 1}")).strip()
        safe_name = re.sub(r"[^A-Za-z0-9._\-\u4e00-\u9fff]+", "_", raw_name).strip("._") or f"file-{idx + 1}"
        if len(safe_name) > 120:
            stem, ext = os.path.splitext(safe_name)
            safe_name = stem[:100] + ext[:20]
        try:
            payload = base64.b64decode(f["data"], validate=True)
        except Exception:
            raise NativeError(f"附件 {raw_name} 解码失败")
        if len(payload) > 25 * 1024 * 1024:
            raise NativeError(f"附件 {raw_name} 超过 25 MB 限制")
        dest = out_dir / f"{uuid.uuid4().hex[:8]}-{safe_name}"
        tmp = dest.with_suffix(dest.suffix + ".tmp")
        tmp.write_bytes(payload)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dest)
        written.append({"name": raw_name, "path": str(dest), "size": len(payload)})
        lines.append(f"[OneCode 附件] {raw_name} ({_fmt_bytes(len(payload))}) -> {dest}")
    if lines:
        base_text = (req.get("text") or "").rstrip()
        block = "\n".join(lines)
        req["text"] = f"{base_text}\n\n{block}" if base_text else f"请查看以下上传的附件：\n{block}"
    return written


def message_parts(req):
    text = req.get("text", "")
    parts = [{"type":"text", "text":text}] if isinstance(text,str) and text.strip() else []
    images = req.get("images", [])
    if not isinstance(images, list) or len(images) > 4:
        raise NativeError("每条消息最多附加四张图片")
    total = 0
    for image in images:
        if not isinstance(image,dict): raise NativeError("图片格式无效")
        content, mime = image.get("data"), image.get("mediaType")
        if not isinstance(content,str) or len(content)>8*1024*1024: raise NativeError("图片过大")
        try: raw = base64.b64decode(content, validate=True)
        except (ValueError,binascii.Error): raise NativeError("图片数据无效")
        total += len(raw)
        if total>6*1024*1024: raise NativeError("图片合计超过 6 MiB")
        valid = ((mime=="image/png" and raw.startswith(b"\x89PNG\r\n\x1a\n")) or
                 (mime=="image/jpeg" and raw.startswith(b"\xff\xd8\xff")) or
                 (mime=="image/webp" and raw.startswith(b"RIFF") and raw[8:12]==b"WEBP") or
                 (mime=="image/gif" and raw[:6] in (b"GIF87a",b"GIF89a")))
        if not valid: raise NativeError("图片内容与格式不符")
        if req["agent"]=="Codex": parts.append({"type":"image","url":"data:"+mime+";base64,"+content})
        else: parts.append({"type":"image","mediaType":mime,"data":content,"name":str(image.get("name") or "image")[:160]})
    if not parts: raise NativeError("请输入消息或选择图片")
    return parts

def _codex_norm_permission(sandbox_obj, approval=None):
    st = sandbox_obj.get("type") if isinstance(sandbox_obj, dict) else (sandbox_obj if isinstance(sandbox_obj, str) else "")
    low = str(st or "").lower().replace("-", "").replace("_", "")
    if "dangerfullaccess" in low or approval == "never":
        return "danger-full-access"
    if "workspacewrite" in low:
        return "workspace-write"
    if "readonly" in low:
        return "read-only"
    return None

async def codex_info(rpc, req):
    sid = req["id"]
    info = {"models":[], "notes":[]}
    # If this thread is already loaded in app-server, `thread/resume` (excludeTurns=True) exposes
    # its exact live `model`, `reasoningEffort`, `serviceTier`, and `sandbox`/`approvalPolicy` (which `thread/read` omits!).
    if sid:
        try:
            loaded = set()
            cursor = None
            while True:
                page = await rpc("thread/loaded/list", {"cursor": cursor} if cursor else {})
                loaded.update(page.get("data") or [])
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            if sid in loaded:
                resumed = await rpc("thread/resume", {"threadId": sid, "excludeTurns": True})
                if isinstance(resumed, dict):
                    st = resumed.get("serviceTier")
                    perm = _codex_norm_permission(resumed.get("sandbox"), resumed.get("approvalPolicy"))
                    info.update(
                        model=resumed.get("model"),
                        effort=resumed.get("reasoningEffort"),
                        serviceTier=("__standard" if st in (None, "", "default") else st),
                    )
                    if perm:
                        info["permission"] = perm
        except (NativeError, KeyError, TypeError):
            pass

    for method, params in (("thread/read", {"threadId":sid,"includeTurns":False}),
                           ("config/read", {}),
                           ("thread/goal/get", {"threadId":sid}),
                           ("account/rateLimits/read", {}), ("model/list", {"limit":100,"forceRefresh":True})):
        try:
            try:
                result = await rpc(method, params)
            except NativeError:
                if method == "model/list" and "forceRefresh" in params:
                    result = await rpc(method, {"limit": 100})
                else:
                    raise
            if method=="thread/read":
                thread=result["thread"]
                if not info.get("model"): info["model"] = thread.get("model")
                if not info.get("effort"): info["effort"] = thread.get("reasoningEffort")
                if info.get("serviceTier") is None and "serviceTier" in thread:
                    st = thread.get("serviceTier")
                    info["serviceTier"] = "__standard" if st in (None, "", "default") else st
            elif method=="config/read":
                cfg=result.get("config") or {}
                if info.get("serviceTier") is None and "service_tier" in cfg:
                    st = cfg.get("service_tier")
                    info["serviceTier"] = "__standard" if st in (None, "", "default") else st
                if not info.get("permission"):
                    perm = _codex_norm_permission(cfg.get("sandbox_mode"), cfg.get("approval_policy"))
                    if perm:
                        info["permission"] = perm
            elif method=="thread/goal/get":
                goal=result.get("goal")
                if goal: info["goal"] = {k:goal.get(k) for k in ("objective","status","tokensUsed","tokenBudget")}
            elif method=="account/rateLimits/read":
                bucket=result.get("rateLimits") or {}
                info["plan"]=bucket.get("planType")
                info["limits"]=[{k:v.get(k) for k in ("usedPercent","windowDurationMins","resetsAt")}
                    for v in (bucket.get("primary"),bucket.get("secondary")) if v]
            else:
                while True:
                    for model in result["data"]:
                        if model.get("hidden"): continue
                        raw_tiers = model.get("serviceTiers") or []
                        tier_ids = [t["id"] for t in raw_tiers if isinstance(t, dict) and t.get("id")]
                        if not tier_ids:
                            tier_ids = ["priority" if x == "fast" else x for x in (model.get("additionalSpeedTiers") or [])]
                        info["models"].append({"model":model["model"],"label":model.get("displayName") or model["model"],
                            "efforts":[x["reasoningEffort"] for x in model["supportedReasoningEfforts"]],
                            "tiers":tier_ids,
                            "tierDetails":[{"id":t.get("id",""),"name":t.get("name",""),"description":t.get("description","")} for t in raw_tiers if isinstance(t,dict) and t.get("id")],
                            "defaultEffort":model.get("defaultReasoningEffort"),"isDefault":bool(model.get("isDefault"))})
                    if not result.get("nextCursor"): break
                    result=await rpc(method, {"limit":100,"cursor":result["nextCursor"]})
        except (NativeError,KeyError,TypeError):
            label = {"thread/read":"会话设置","config/read":"默认配置","thread/goal/get":"目标","account/rateLimits/read":"订阅额度","model/list":"模型目录"}.get(method, method)
            info["notes"].append(label+"未返回")
    return info

async def offline_status(detail, probe_queue=False):
    status = {"connected":False, "running":False, "detail":detail}
    cli = installed_mac_codex() if probe_queue else None
    if cli:
        process = await asyncio.create_subprocess_exec(cli, "queue", "--help", stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
        try:
            help_text, _ = await asyncio.wait_for(process.communicate(), 3)
            status["canQueue"] = process.returncode == 0 and b"--thread" in help_text and b"--message" in help_text
        except asyncio.TimeoutError:
            pass
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    return status

async def stdio_codex(req):
    cli = installed_mac_codex() or shutil.which("codex")
    if not cli:
        raise NativeError("这台主机未安装 Codex CLI")
    process = await asyncio.create_subprocess_exec(cli, "app-server", "--stdio",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=2*1024*1024)
    async def write(payload):
        process.stdin.write(json.dumps(payload).encode()+b"\n")
        await process.stdin.drain()
    seq = 0
    async def rpc(method, params):
        nonlocal seq
        seq += 1
        await write({"id":seq,"method":method,"params":params})
        while True:
            line = await process.stdout.readline()
            if not line: raise NativeError("Codex 连接已结束，请在原生客户端核对操作结果")
            reply = json.loads(line)
            if reply.get("id") != seq or "method" in reply: continue
            if "error" in reply: raise NativeError("Codex 未接受 " + method + " 请求")
            return reply["result"]
    try:
        await rpc("initialize", {"clientInfo":{"name":"harnessdesk","version":"0.3.0"},
            "capabilities":{"experimentalApi":True}})
        await write({"method":"initialized"})
        if req["op"] == "info": return await codex_info(rpc,req)
        if req["op"] == "create":
            return await new_codex_thread(rpc, req["project"], req.get("options"))
        client_id = str(uuid.uuid4())
        result = await rpc("thread/queue/add", {"threadId":req["id"],"clientUserMessageId":client_id,
            "input":[{"type":"text","text":req["text"]}]})
        entry = result.get("queuedSubmission", {})
        if entry.get("clientUserMessageId") != client_id or not entry.get("id"):
            raise NativeError("尚未确认入队，请在原生会话里核对队列")
        return {"accepted":True, "mode":"queue"}
    finally:
        process.stdin.close()
        if process.returncode is None:
            try: await asyncio.wait_for(process.wait(), 1)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()

def created_thread_marker(sid):
    # Only conversations explicitly created on this daemon can be reattached
    # after its last client disconnects. Other Desktop/TUI owners stay intact.
    try: key = str(uuid.UUID(sid))
    except (TypeError, ValueError, AttributeError): return None
    home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
    return home/"harnessdesk-created"/key

async def new_codex_thread(rpc, cwd, options=None):
    params = {"cwd": cwd}
    opts = options if isinstance(options, dict) else {}
    if opts.get("model"):
        params["model"] = opts["model"]
    if "serviceTier" in opts:
        tier_val = None if opts["serviceTier"] in ("__standard", "default", None, "") else opts["serviceTier"]
        params["serviceTier"] = tier_val
        try:
            await rpc("config/value/write", {"keyPath": "service_tier", "value": tier_val or "default", "mergeStrategy": "replace"})
        except NativeError:
            pass
    perm = opts.get("permission") or "danger-full-access"
    if perm == "danger-full-access":
        params["sandbox"] = "danger-full-access"
        params["approvalPolicy"] = "never"
    elif perm == "workspace-write":
        params["sandbox"] = "workspace-write"
        params["approvalPolicy"] = "on-request"
    elif perm == "read-only":
        params["sandbox"] = "read-only"
        params["approvalPolicy"] = "on-request"
    reply = await rpc("thread/start", params)
    sid = reply["thread"]["id"]
    try:
        await rpc("thread/name/set", {"threadId":sid, "name":Path(cwd).name + " · 新会话"})
    except NativeError:
        # The server has already allocated the thread. Never retry creation.
        pass
    return {"id":sid}

def codex_pending_questions(sid, max_bytes=4 * 1024 * 1024):
    """Fast (~3 ms) tail check of a Codex thread's rollout JSONL (up to 4 MiB) for unanswered request_user_input* calls."""
    home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex")
    rollout = None
    for db_path in sorted(home.glob("state_*.sqlite"), reverse=True):
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            row = con.execute("SELECT rollout_path FROM threads WHERE id = ?", (sid,)).fetchone()
            con.close()
            if row and row[0]:
                rollout = Path(row[0])
                break
        except Exception:
            continue
    if not rollout or not rollout.is_file():
        return []
    try:
        size = rollout.stat().st_size
        with rollout.open("rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
                f.readline()
            raw_tail = f.read()
    except OSError:
        return []
    if b"request_user_input" not in raw_tail:
        return []
    pending = {}
    for raw_line in raw_tail.splitlines():
        if b"request_user_input" not in raw_line and b"send_user_message_question_reply" not in raw_line and b'"role":"user"' not in raw_line:
            continue
        try:
            rec = json.loads(raw_line.decode("utf-8", errors="ignore"))
        except Exception:
            continue
        p = rec.get("payload") or {}
        if rec.get("type") == "response_item" and p.get("type") in ("function_call", "custom_tool_call"):
            name = str(p.get("name") or "")
            if name in ("request_user_input_async", "request_user_input"):
                try:
                    args = json.loads(p.get("arguments") or p.get("input") or "{}")
                except Exception:
                    args = {}
                raw_qs = args.get("questions") or []
                cid = str(p.get("call_id") or "").strip()
                if not cid or not isinstance(raw_qs, list) or not raw_qs:
                    continue
                qs = []
                for idx, q in enumerate(raw_qs):
                    if not isinstance(q, dict):
                        continue
                    prompt = str(q.get("question") or q.get("title") or "").strip()
                    if not prompt:
                        continue
                    opts = []
                    for o in (q.get("options") or []):
                        if isinstance(o, str) and o.strip():
                            opts.append({"label": o.strip()})
                        elif isinstance(o, dict) and str(o.get("label") or "").strip():
                            item = {"label": str(o["label"]).strip()}
                            if o.get("description"):
                                item["description"] = str(o["description"]).strip()
                            opts.append(item)
                    q_obj = {"id": str(q.get("id") or f"q{idx}"), "question": prompt, "options": opts}
                    if q.get("header"):
                        q_obj["header"] = str(q["header"]).strip()
                    if q.get("multiSelect") or q.get("multi_select"):
                        q_obj["multiSelect"] = True
                    qs.append(q_obj)
                if qs:
                    pending[cid] = {
                        "source": "codex",
                        "callId": cid,
                        "toolName": name,
                        "state": "open",
                        "questions": qs,
                    }
        elif rec.get("type") == "response_item" and p.get("type") == "message" and p.get("role") == "user" and pending:
            txt = ""
            for b in (p.get("content") or []):
                if isinstance(b, dict) and isinstance(b.get("text"), str):
                    txt += b["text"]
            t = txt.strip()
            m = re.match(r"^<send_user_message_question_reply>([\s\S]+?)</send_user_message_question_reply>$", t)
            if m:
                try:
                    replies = json.loads(m.group(1))
                    answered = set()
                    for rep in (replies if isinstance(replies, list) else []):
                        qid = rep.get("questionItemId") if isinstance(rep, dict) else None
                        if isinstance(qid, str):
                            try:
                                parsed = json.loads(qid)
                                if isinstance(parsed, list) and len(parsed) >= 2 and isinstance(parsed[1], str):
                                    answered.add(parsed[1])
                            except Exception:
                                pass
                    if answered:
                        for aid in answered:
                            pending.pop(aid, None)
                    else:
                        pending.clear()
                except Exception:
                    pending.clear()
            elif t and not t.startswith("<") and not t.startswith("Current runtime context") and not t.startswith("Time sampled"):
                pending.clear()
    return list(pending.values())

def codex_pending_question(sid):
    batches = codex_pending_questions(sid)
    if not batches:
        return None
    first = batches[0]
    q0 = (first.get("questions") or [{}])[0]
    if first.get("callId") and q0.get("question"):
        return {"callId": str(first["callId"]), "question": str(q0["question"])[:240]}
    return None


def codex_recently_written_externally(sid, seconds=6):
    """Detect whether native Codex Desktop just wrote to this unloaded thread in the last few seconds."""
    home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
    for pattern in (f"sessions/*/*/*/*{sid}*.jsonl", f"sessions/*{sid}*.jsonl"):
        for file in home.glob(pattern):
            try:
                if time.time() - file.stat().st_mtime < seconds:
                    return True
            except OSError:
                continue
    return False

async def ensure_codex_daemon():
    """On macOS, auto-start the official local `codex app-server daemon` if the default control socket isn't up yet."""
    if os.getenv("CODEX_HOME") or os.getenv("ONECODE_NO_AUTO_DAEMON") == "1":
        return False
    cli = installed_mac_codex()
    if not cli:
        return False
    try:
        proc = await asyncio.create_subprocess_exec(
            cli, "app-server", "daemon", "start",
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL
        )
        await asyncio.wait_for(proc.wait(), 12)
        return proc.returncode == 0
    except Exception:
        return False

async def codex(req):
    try:
        return await connected_codex(req)
    except UnixClientConnectorError as exc:
        cause = exc.os_error.errno
        if cause == errno.ENOENT:
            # Auto-start local Codex app-server daemon once when installed locally.
            if await ensure_codex_daemon():
                try:
                    return await connected_codex(req)
                except UnixClientConnectorError as exc2:
                    exc = exc2
                    cause = exc2.os_error.errno
        if cause in (errno.ENOENT, errno.ECONNREFUSED, errno.ENOTSOCK):
            detail = "这台主机的 Codex 未开放实时连接。"
        elif cause in (errno.EACCES, errno.EPERM):
            detail = "当前用户没有访问 Codex 实时接口的权限。"
        else:
            detail = "暂时无法连接这台主机的 Codex 实时接口。"
        if req["op"] == "status":
            return await offline_status(detail, cause in (errno.ENOENT, errno.ECONNREFUSED))
        raise NativeError(detail) from exc

async def connected_codex(req):
    home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
    socket = (home/"app-server-control/app-server-control.sock").resolve()
    async with aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(socket))) as session:
        # Large threads can answer with very big messages; the reads below avoid them, but never drop the socket over one.
        async with session.ws_connect("http://localhost/", max_msg_size=1024*1024*1024) as ws:
            seq = 0
            async def rpc(method, params):
                nonlocal seq
                seq += 1
                await ws.send_json({"id":seq,"method":method,"params":params})
                while True:
                    data = await ws.receive_json(timeout=12)
                    if data.get("id") != seq or "method" in data:
                        continue
                    if "error" in data:
                        raise NativeError(data["error"].get("message","Codex 请求失败")[:450])
                    return data["result"]
            await rpc("initialize", {"clientInfo":{"name":"harnessdesk","version":"0.4.0"},"capabilities":{"experimentalApi":True}})
            await ws.send_json({"method":"initialized"})
            if req["op"] == "create":
                result = await new_codex_thread(rpc, req["project"], req.get("options"))
                marker = created_thread_marker(result["id"])
                try:
                    marker.parent.mkdir(mode=0o700, exist_ok=True)
                    marker.touch(mode=0o600, exist_ok=True)
                except OSError:
                    result["notice"] = "会话已创建。请在原生 Codex 中打开它后再发送。"
                return result
            if req["op"]=="info": return await codex_info(rpc,req)
            if req["op"]=="rename":
                await rpc("thread/name/set", {"threadId":req["id"], "name":req["title"]})
                return {"accepted":True,"title":req["title"]}
            loaded = set()
            cursor = None
            while True:
                page = await rpc("thread/loaded/list", {"cursor":cursor} if cursor else {})
                loaded.update(page["data"])
                cursor = page.get("nextCursor")
                if not cursor: break
            sid = req["id"]
            if sid not in loaded:
                if req["op"] == "status":
                    try:
                        await rpc("thread/read", {"threadId": sid, "includeTurns": False})
                        out = {"connected": True, "running": False, "detail": "已就绪（发送时接入）"}
                        pqs = codex_pending_questions(sid)
                        if pqs:
                            out["pendingQuestions"] = pqs
                        return out
                    except NativeError:
                        return await offline_status("此会话尚未在这台主机的 Codex 索引中。", probe_queue=True)
                if req["op"] == "interrupt":
                    return {"accepted": True, "idle": True}
                if req["op"] == "steer":
                    raise NativeError("这轮已经结束，引导未发送")
                if sys.platform == "darwin" and codex_recently_written_externally(sid):
                    raise NativeError("原生 Codex Desktop 正在回复这条会话，请稍候或直接在 Codex 中继续，避免冲突")
                await rpc("thread/resume", {"threadId": sid})
            async def active_turn():
                """The in-progress turn from the newest few turns. Reading the whole thread with its
                turns returned 120+ MB for long conversations, on every status check while running."""
                try:
                    page = await rpc("thread/turns/list", {"threadId":sid, "limit":3})
                    turns = page.get("data", [])
                except NativeError:
                    turns = (await rpc("thread/read", {"threadId":sid, "includeTurns":True}))["thread"].get("turns", [])
                    turns = list(reversed(turns))
                return next((turn["id"] for turn in turns if turn.get("status") == "inProgress"), None)
            thread=(await rpc("thread/read",{"threadId":sid,"includeTurns":False}))["thread"]
            running=thread.get("status",{}).get("type")=="active"
            expected = req.get("expectedTurnId")
            if running and (req["op"] == "status" or (req["op"] == "steer" and not expected)):
                expected = await active_turn()
            if req["op"] == "status":
                out = {"connected":True, "running":running, "turn":expected}
                pqs = codex_pending_questions(sid)
                if pqs:
                    out["pendingQuestions"] = pqs
                return out
            if req["op"] == "interrupt":
                if not running: return {"accepted":True,"idle":True}
                if not expected: expected = await active_turn()
                if not expected: raise NativeError("没有找到正在运行的轮次")
                await rpc("turn/interrupt", {"threadId":sid, "turnId":expected})
                return {"accepted":True}
            if req["op"]=="answerQuestion":
                call_id = str(req.get("callId") or "")
                tool_name = str(req.get("toolName") or "request_user_input_async")
                raw_answers = req.get("answers") or []
                replies = []
                for idx, item in enumerate(raw_answers):
                    if not isinstance(item, dict): continue
                    q_text = str(item.get("question") or "").strip()
                    sel = [str(s).strip() for s in (item.get("selected") or []) if str(s).strip()]
                    custom = str(item.get("custom") or "").strip()
                    parts_txt = sel + ([custom] if custom else [])
                    ans_text = "；".join(parts_txt) if parts_txt else ""
                    if not ans_text: continue
                    replies.append({
                        "questionItemId": json.dumps([tool_name, call_id, idx], ensure_ascii=False, separators=(",", ":")),
                        "question": q_text,
                        "answer": ans_text
                    })
                if not replies:
                    raise NativeError("请选择选项或输入回复内容")
                envelope = "<send_user_message_question_reply>\n" + json.dumps(replies, ensure_ascii=False, separators=(",", ":")) + "\n</send_user_message_question_reply>\n"
                args = {"threadId": sid, "input": [{"type": "text", "text": envelope}]}
                if running:
                    if not expected: expected = await active_turn()
                    if expected:
                        args["expectedTurnId"] = expected
                        result = await rpc("turn/steer", args)
                        return {"accepted": True, "turn": result.get("turnId", expected), "mode": "steer"}
                result = await rpc("turn/start", args)
                return {"accepted": True, "turn": result["turn"]["id"], "mode": "send"}
            args={"threadId":sid,"input":message_parts(req)}
            if req["op"]=="steer":
                if not running: raise NativeError("这轮已经结束，引导未发送")
                if not expected:raise NativeError("没有可引导的活动轮次")
                args["expectedTurnId"]=expected
                result=await rpc("turn/steer",args)
                return {"accepted":True,"turn":result.get("turnId",expected)}
            if running:raise NativeError("当前轮正在运行，可选择引导当前轮")
            options = req.get("options") or {}
            for field in ("model","effort","serviceTier"):
                if field in options:
                    args[field]=None if field=="serviceTier" and options[field] in ("__standard","default","",None) else options[field]
            if "serviceTier" in options:
                try:
                    await rpc("config/value/write", {
                        "keyPath": "service_tier",
                        "value": args["serviceTier"] or "default",
                        "mergeStrategy": "replace",
                    })
                except NativeError:
                    pass
            perm_opt = options.get("permission")
            if perm_opt == "danger-full-access":
                args["approvalPolicy"] = "never"
                args["sandboxPolicy"] = {"type": "dangerFullAccess"}
            elif perm_opt == "workspace-write":
                args["approvalPolicy"] = "on-request"
                cwd_root = thread.get("cwd")
                args["sandboxPolicy"] = {
                    "type": "workspaceWrite",
                    "writableRoots": [cwd_root] if isinstance(cwd_root, str) and cwd_root else [],
                    "networkAccess": True,
                    "excludeTmpdirEnvVar": False,
                    "excludeSlashTmp": False,
                }
            elif perm_opt == "read-only":
                args["approvalPolicy"] = "on-request"
                args["sandboxPolicy"] = {"type": "readOnly", "networkAccess": False}
            result=await rpc("turn/start",args)
            return {"accepted":True,"turn":result["turn"]["id"]}

def dsh_recently_written(sid, seconds=120):
    """Whether this Session's record changed in the last two minutes (DSH writes as a turn streams)."""
    home=Path(os.getenv("DSH_HOME") or Path.home()/".dsh")/"sessions"
    for file in home.glob("*/"+sid+"/session*"):
        try:
            if time.time()-file.stat().st_mtime < seconds: return True
        except OSError: continue
    return False

def _parse_dsh_questions(raw):
    """Parse DSH's `userQuestions` projection (`questions.active` or top-level `active`) into PendingQuestionBatch list."""
    if not isinstance(raw, dict): return []
    nested = raw.get("questions")
    active = nested.get("active") if isinstance(nested, dict) and isinstance(nested.get("active"), list) else raw.get("active")
    if not isinstance(active, list): return []
    out = []
    for entry in active:
        if not isinstance(entry, dict): continue
        call_id = str(entry.get("callId") or "").strip()
        raw_qs = entry.get("questions")
        if not call_id or not isinstance(raw_qs, list) or not raw_qs: continue
        qs = []
        for idx, q in enumerate(raw_qs):
            if not isinstance(q, dict): continue
            prompt = str(q.get("question") or q.get("title") or "").strip()
            if not prompt: continue
            opts = []
            for o in (q.get("options") or []):
                if isinstance(o, str) and o.strip():
                    opts.append({"label": o.strip()})
                elif isinstance(o, dict) and str(o.get("label") or "").strip():
                    item = {"label": str(o["label"]).strip()}
                    if o.get("description"): item["description"] = str(o["description"]).strip()
                    opts.append(item)
            q_obj = {"id": str(q.get("id") or f"q{idx}"), "question": prompt, "options": opts}
            if q.get("header"): q_obj["header"] = str(q["header"]).strip()
            if q.get("multiSelect") or q.get("multi_select"): q_obj["multiSelect"] = True
            qs.append(q_obj)
        if qs:
            out.append({"source": "dsh", "callId": call_id, "toolName": "ask_user_question",
                        "state": str(entry.get("state") or "open"), "questions": qs})
    return out


def _read_dsh_tail_text(target, max_bytes=131072):
    """Read tail JSONL lines from either plain `.jsonl` or multi-frame `.zstd` DSH session logs."""
    try:
        size = target.stat().st_size
        with target.open("rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
            raw = fh.read()
    except OSError:
        return ""
    if not target.name.endswith(".zstd"):
        if size > max_bytes:
            nl = raw.find(b"\n")
            if nl >= 0: raw = raw[nl + 1:]
        return raw.decode("utf-8", errors="ignore")
    # Multi-frame zstd (DSH v4 logs): slice from the first ZSTD magic (28 B5 2F FD) in the tail
    magic = b"\x28\xb5\x2f\xfd"
    starts = []
    pos = raw.find(magic)
    while pos != -1:
        starts.append(pos)
        pos = raw.find(magic, pos + 4)
    if not starts:
        return ""
    # Try Node 22 built-in zlib.zstdDecompressSync on the tail frames
    node_exe = shutil.which("node") or "/opt/homebrew/bin/node"
    if not (node_exe and os.access(node_exe, os.X_OK)):
        return ""
    js = (
        "const z=require('node:zlib'),b=require('node:fs').readFileSync(0),m=Buffer.from([0x28,0xb5,0x2f,0xfd]);"
        "const s=[];for(let i=b.indexOf(m);i>=0;i=b.indexOf(m,i+4))s.push(i);"
        "for(let k=0;k<s.length;k++){try{process.stdout.write(z.zstdDecompressSync(b.subarray(s[k],s[k+1]||b.length)))}catch{}}"
    )
    try:
        res = subprocess.run([node_exe, "-e", js], input=raw[starts[0]:], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2)
        return res.stdout.decode("utf-8", errors="ignore")
    except Exception:
        return ""


def dsh_jsonl_pending_questions(sid):
    """Fast tail scan of DSH session log (`.jsonl` or `.v4.jsonl.zstd`) for unanswered synchronous `ask_user_question` tool calls."""
    home = Path(os.getenv("DSH_HOME") or Path.home() / ".dsh") / "sessions"
    target = None
    for f in sorted(home.glob("*/" + sid + "/session*.jsonl*"), key=lambda x: x.stat().st_mtime, reverse=True):
        if f.is_file():
            target = f
            break
    if not target:
        return []
    tail = _read_dsh_tail_text(target)
    if not tail:
        return []
    pending = {}
    for line in tail.splitlines():
        if "ask_user_question" not in line and '"tool/result"' not in line and '"turn/end"' not in line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        rtype = rec.get("type")
        data = rec.get("data") or {}
        if rtype == "tool/call" and data.get("name") == "ask_user_question":
            cid = str(data.get("callId") or "").strip()
            args = data.get("arguments") or data.get("args") or {}
            if isinstance(args, str):
                try: args = json.loads(args)
                except Exception: args = {}
            raw_qs = args.get("questions") if isinstance(args, dict) else None
            if cid and isinstance(raw_qs, list) and raw_qs:
                parsed = _parse_dsh_questions({"active": [{"callId": cid, "questions": raw_qs, "state": "open"}]})
                if parsed:
                    pending[cid] = parsed[0]
        elif rtype == "tool/result":
            cid = str((data.get("message") or {}).get("source", {}).get("callId") or (data.get("message") or {}).get("toolCallId") or data.get("callId") or "").strip()
            if cid and cid in pending:
                pending.pop(cid, None)
        elif rtype == "turn/end":
            pending.clear()
    return list(pending.values())


def _parse_dsh_inbox(inbox):
    """Extract pending next-turn / next-step queued messages from DSH's `inbox` projection."""
    out = []
    if not isinstance(inbox, dict):
        return out
    for target in ("next-turn", "next-step"):
        for item in (inbox.get(target) or []):
            if not isinstance(item, dict):
                continue
            item_id = item.get("id") or item.get("itemId")
            if not item_id:
                continue
            content = item.get("content")
            if isinstance(content, list):
                parts = []
                for blk in content:
                    if isinstance(blk, dict):
                        if isinstance(blk.get("text"), str):
                            parts.append(blk["text"])
                        elif blk.get("type") == "image":
                            parts.append("[图片]")
                text = "\n".join(p for p in parts if p).strip()
            elif isinstance(content, str):
                text = content.strip()
            else:
                text = str(item.get("text") or "").strip()
            if text:
                out.append({"id": str(item_id), "text": text, "target": target})
    return out

def dsh_open_turn(sid):
    """Authoritative open-turn signal from DSH's own per-session projection cache (0.3 ms, no session/list)."""
    home=Path(os.getenv("DSH_HOME") or Path.home()/".dsh")/"storages"/"session_projcache"/"sessions"/(sid+".json")
    try:
        rows=json.loads(home.read_text()).get("record",{}).get("rows",{})
        tb=(rows.get("turnBoundary") or {}).get("val")
        if isinstance(tb, dict) and "openTurnStartSeq" in tb:
            return tb["openTurnStartSeq"] is not None
    except (OSError, ValueError, TypeError):
        pass
    return None

def dsh_servers():
    directory=Path(os.getenv("DSH_HOME") or Path.home()/".dsh")/"web-instances"
    for file in directory.glob("*.json"):
        try:
            info=file.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077:continue
            d=json.loads(file.read_text())
            if int(file.stem)!=d["pid"]:continue
            os.kill(d["pid"],0)
            u=urlsplit(d["url"])
            if u.scheme!="http" or u.hostname not in ("127.0.0.1","localhost","::1") or u.port!=d["port"]:continue
            token=parse_qs(u.query).get("token",[])
            if len(token)==1:yield "http://127.0.0.1:"+str(d["port"]),token[0]
        except (OSError,KeyError,ValueError):continue

_DSH_SESSION = None
_DSH_COOKIES = {} # origin -> cookies

async def get_dsh_http():
    global _DSH_SESSION
    if _DSH_SESSION is None or _DSH_SESSION.closed:
        _DSH_SESSION = aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar())
    return _DSH_SESSION

async def deepseek(req, reuse_http=False):
    sid=req.get("id")
    session = await get_dsh_http() if reuse_http else aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar())
    try:
        for origin,launch_token in dsh_servers():
            cookies = _DSH_COOKIES.get(origin) if reuse_http else None
            if not cookies:
                # Use the published per-process connect flow; credentials stay on this host.
                async with session.get(origin+"/connect",params={"token":launch_token},allow_redirects=False) as r:
                    if r.status!=302 or not r.cookies:continue
                    cookies={name:m.value for name,m in r.cookies.items()}
                if reuse_http: _DSH_COOKIES[origin] = cookies
            async def rpc(method,args):
                nonlocal cookies
                rid=str(uuid.uuid4())
                for attempt in range(2):
                    async with session.post(origin+"/api/"+method,cookies=cookies,allow_redirects=False,
                        json={"type":"client-request","rpcId":rid,"method":method,"payload":{"args":args}}) as r:
                        if r.status in (302, 401, 403) and reuse_http and attempt == 0:
                            # Refresh expired DSH cookie once transparently.
                            async with session.get(origin+"/connect",params={"token":launch_token},allow_redirects=False) as cr:
                                if cr.status!=302 or not cr.cookies: raise NativeError("DeepSeek 认证失败")
                                cookies={name:m.value for name,m in cr.cookies.items()}
                                _DSH_COOKIES[origin] = cookies
                            continue
                        if r.status!=200:raise NativeError("DeepSeek 请求失败（HTTP %d）"%r.status)
                        d=await r.json()
                        break
                result=d.get("result",{})
                if d.get("rpcId")!=rid or not result.get("ok"):
                    raise NativeError("原生 DeepSeek 服务未接受 "+method)
                return result.get("value")
            if req["op"] == "create":
                result = await rpc("session/create", {"request":{"cwd":req["project"]}})
                sid_new = result["sessionId"]
                perm = (req.get("options") or {}).get("permission") or "danger-full-access"
                if perm in ("danger-full-access", "workspace-write", "read-only", "auto"):
                    try:
                        await rpc("commands/execute", {
                            "agentId": sid_new,
                            "line": "/permission " + perm,
                            "submittedAttachments": []
                        })
                    except NativeError:
                        pass
                return {"id": sid_new}
            if req["op"]=="rename":
                try:
                    value=await rpc("session/rename",{"request":{"sessionId":sid,"title":req["title"]}})
                except NativeError: continue
                return {"accepted":True,"title":(value or {}).get("title",req["title"])}
            # Attachments need no session row at all.
            if req["op"]=="attachment":
                result=await rpc("session/attachment",{"request":{"sessionId":sid,"attachmentId":req["attachmentId"]}})
                return {"data":result["data"],"mediaType":result["attachment"]["mediaType"]}
            # One Session's own projections answer in ~10 ms. NEVER call session/list here:
            # session/list scans every session on the host (~30 s under load), and timing out on the
            # client leaves abandoned session/list calls piling up inside the single-threaded dsh daemon!
            snapshot=await rpc("session/projections",{"request":{"sessionId":sid}})
            if not snapshot:continue
            values=snapshot.get("values") or {}
            running=dsh_open_turn(sid)
            if running is None:
                raw_outline=values.get("turnOutline")
                outline=raw_outline.get("turns") if isinstance(raw_outline, dict) else (raw_outline if isinstance(raw_outline, list) else [])
                last=outline[-1] if outline else {}
                running=bool(outline) and not last.get("response") and dsh_recently_written(sid)
            if req["op"]=="info":
                catalog=await rpc("session/modelCatalog",{})
                projections=values
                selection=projections.get("modelSelection") or {}
                pressure=projections.get("contextPressure") or {}
                selected=selection.get("next") or selection.get("lastUsed") or catalog.get("default") or {}
                models=[{"model":m["id"],"provider":g["id"],"label":m.get("name") or m["id"],
                         "efforts":[e["id"] for e in (m.get("reasoning") or {}).get("efforts",[])],"tiers":[]}
                        for g in catalog["groups"] for m in g["models"]]
                perms = projections.get("permissions") or {}
                cur_perm = perms.get("preset") or perms.get("sandbox") or perms.get("currentValue")
                return {"models":models, "model":selected.get("model"),"provider":selected.get("provider"),
                        "effort":selected.get("reasoningEffort"),
                        "permission":cur_perm if isinstance(cur_perm, str) else None,
                        "context":{k:pressure[k] for k in ("contextWindow","pressureTokens","projectedTokens")
                                   if type(pressure.get(k)) is int and pressure[k]>=0}}
            if req["op"]=="status":
                queued=_parse_dsh_inbox(values.get("inbox"))
                pending_qs=_parse_dsh_questions(values.get("userQuestions"))
                if not pending_qs and running:
                    pending_qs=dsh_jsonl_pending_questions(sid)
                return {"connected":True,"running":running,"queued":queued,"pendingQuestions":pending_qs}
            if req["op"]=="answerQuestion":
                call_id = str(req.get("callId") or "").strip()
                raw_answers = req.get("answers") or []
                dsh_answers = []
                human_lines = []
                for idx, item in enumerate(raw_answers):
                    if not isinstance(item, dict): continue
                    qid = str(item.get("id") or f"q{idx}")
                    sel = [str(s).strip() for s in (item.get("selected") or []) if str(s).strip()]
                    custom = str(item.get("custom") or "").strip()
                    if not sel and not custom: continue
                    ans_obj = {"id": qid, "selected": sel}
                    if custom: ans_obj["custom"] = custom
                    dsh_answers.append(ans_obj)
                    q_label = str(item.get("question") or "").strip()
                    val_str = "；".join(sel + ([custom] if custom else []))
                    human_lines.append(f"{q_label}：{val_str}" if q_label and len(raw_answers) > 1 else val_str)
                if not dsh_answers:
                    raise NativeError("请选择选项或输入回复内容")
                accepted = False
                if call_id:
                    try:
                        res = await rpc("userQuestions/answer", {"agentId": sid, "callId": call_id, "answer": {"answers": dsh_answers}})
                        accepted = bool(res)
                    except NativeError:
                        accepted = False
                if accepted:
                    return {"accepted": True, "mode": "userQuestions"}
                # Fallback when the question is still in an open foreground wait or already closed:
                # steer/queue the structured reply as a direct user prompt so the human answer is never lost.
                mode = "steer" if running else "queue"
                await rpc("session/prompt", {"request": {"sessionId": sid, "requestId": str(uuid.uuid4()),
                    "mode": mode, "content": [{"type": "text", "text": "\n".join(human_lines)}]}})
                return {"accepted": True, "mode": mode}
            if req["op"]=="updateQueue":
                item_id = req.get("itemId") or ""
                kind = req.get("queueAction") or ""
                if not item_id or kind not in ("edit", "remove", "steer"):
                    raise NativeError("排队消息操作无效")
                if kind == "edit":
                    new_text = (req.get("text") or "").strip()
                    if not new_text:
                        raise NativeError("编辑内容不能为空")
                    action = {"kind": "edit", "content": [{"type": "text", "text": new_text}]}
                else:
                    action = {"kind": kind}
                await rpc("session/updateQueue", {"request": {"sessionId": sid, "itemId": item_id, "action": action}})
                return {"accepted": True}
            if req["op"]=="interrupt":
                if not running: return {"accepted":True,"idle":True}
                await rpc("session/cancel",{"request":{"sessionId":sid}})
                return {"accepted":True}
            if req["op"]=="steer" and not running:raise NativeError("这轮已经结束，引导未发送")
            mode="steer" if req["op"]=="steer" else "queue"
            parts=message_parts(req)
            options=req.get("options") or {}
            perm_opt = options.get("permission")
            if perm_opt in ("danger-full-access", "workspace-write", "read-only", "auto"):
                if running: raise NativeError("请在会话空闲时修改权限模式")
                try:
                    await rpc("commands/execute", {
                        "agentId": sid,
                        "line": "/permission " + perm_opt,
                        "submittedAttachments": [],
                    })
                except NativeError:
                    pass
            if options and any(options.get(k) for k in ("provider","model","effort")):
                if running: raise NativeError("请在会话空闲时修改下一轮模型")
                prov = options.get("provider")
                mod = options.get("model")
                if not prov or not mod:
                    msel = (values.get("modelSelection") or {})
                    cur = msel.get("next") or msel.get("lastUsed") or {}
                    if not prov or not mod:
                        cat = await rpc("session/modelCatalog", {})
                        dflt = (cat or {}).get("default") or {}
                        prov = prov or cur.get("provider") or dflt.get("provider")
                        mod = mod or cur.get("model") or dflt.get("model")
                if prov and mod:
                    selection={"sessionId":sid,"provider":prov,"model":mod}
                    if options.get("effort"): selection["reasoningEffort"]=options["effort"]
                    value=await rpc("session/selectModel",{"request":selection})
                    if any(value.get("selected",{}).get(k)!=v for k,v in selection.items() if k!="sessionId"):
                        raise NativeError("原生模型选择与请求不一致，请核对模型")
            await rpc("session/prompt",{"request":{"sessionId":sid,"requestId":str(uuid.uuid4()),
                "mode":mode,"content":parts}})
            return {"accepted":True,"mode":mode}
    finally:
        if not reuse_http:
            await session.close()
    if req["op"] == "create":
        raise NativeError("这台主机没有可用的 DeepSeek Web Host，请先启动原生 DeepSeek Harness")
    if req["op"]=="status":return {"connected":False,"running":False,"detail":"未连接到拥有此会话的原生 DeepSeek 服务"}
    raise NativeError("未连接到拥有此会话的原生 DeepSeek 服务")

def project_directory(value):
    if not isinstance(value, str) or not value.strip():
        raise NativeError("请选择项目目录")
    path = Path(value).expanduser()
    if not path.is_absolute() or not path.is_dir() or not os.access(path, os.X_OK):
        raise NativeError("所选机器上没有这个可访问的绝对目录")
    return str(path.resolve())

_AGY_HTTP_SESSION = None

def _agy_raw_id(sid):
    if not isinstance(sid, str):
        return ""
    for prefix in ("antigravity:", "antigravity-cli:", "antigravity-ide:"):
        if sid.startswith(prefix):
            return sid[len(prefix):]
    return sid

def antigravity_daemons():
    """Discover live Antigravity language_server daemons (`ls_*.json`, `hub_*.json`) on this host."""
    root = Path(os.getenv("GEMINI_HOME") or (Path.home() / ".gemini")) / "antigravity" / "daemon"
    if not root.is_dir():
        return []
    found = []
    for p in sorted(root.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        pid = d.get("pid")
        https_port = d.get("httpsPort")
        http_port = d.get("httpPort") or d.get("port")
        token = d.get("csrfToken") or ""
        if not token or not (https_port or http_port):
            continue
        if isinstance(pid, int) and pid > 0:
            try:
                os.kill(pid, 0)
            except OSError:
                continue
        found.append({
            "pid": pid,
            "httpsPort": https_port,
            "httpPort": http_port,
            "csrfToken": token,
            "version": d.get("lsVersion") or "",
            "file": str(p),
        })
    return found

def _agy_parse_models(user_status, quota_summary=None, current_model=None):
    """Build grouped OneCode ModelChoice list + (base, effort) -> placeholder map from Antigravity GetUserStatus."""
    cmcd = (user_status or {}).get("cascadeModelConfigData") or {}
    configs = cmcd.get("clientModelConfigs") or []
    default_id = ((cmcd.get("defaultOverrideModelConfig") or {}).get("modelOrAlias") or {}).get("model") or ""
    effort_order = ("low", "medium", "high", "xhigh", "max")
    effort_re = re.compile(r"^(.*?)\s*\((Low|Medium|High|XHigh|Max)\)\s*$", re.I)

    groups = {}
    order = []
    id_to_pair = {}
    pair_to_id = {}
    limits = []
    seen_quota = set()

    for mc in configs:
        if not isinstance(mc, dict):
            continue
        label = str(mc.get("label") or "").strip()
        mid = str(((mc.get("modelOrAlias") or {}).get("model") or mc.get("model") or "")).strip()
        if not label or not mid:
            continue
        qi = mc.get("quotaInfo") or {}
        rem = qi.get("remainingFraction")
        rtime = qi.get("resetTime")
        if isinstance(rem, (int, float)) and rtime and rtime not in seen_quota:
            seen_quota.add(rtime)
            used_pct = max(0, min(100, round((1.0 - float(rem)) * 100)))
            resets_at = None
            try:
                from datetime import datetime
                resets_at = int(datetime.fromisoformat(str(rtime).replace("Z", "+00:00")).timestamp())
            except Exception:
                resets_at = None
            limits.append({"usedPercent": used_pct, "windowDurationMins": 300, "resetsAt": resets_at})

        m = effort_re.match(label)
        if m:
            base = m.group(1).strip()
            eff = m.group(2).lower()
            key = base.lower().replace(" ", "-")
        else:
            base = label
            eff = ""
            key = mid

        if key not in groups:
            groups[key] = {
                "model": key,
                "label": base,
                "efforts": [],
                "tiers": [],
                "defaultEffort": None,
                "isDefault": False,
                "_placeholder": mid,
            }
            order.append(key)
        g = groups[key]
        if eff:
            if eff not in g["efforts"]:
                g["efforts"].append(eff)
            pair_to_id[(key, eff)] = mid
            id_to_pair[mid] = (key, eff)
            if mid == default_id:
                g["isDefault"] = True
                g["defaultEffort"] = eff
        else:
            pair_to_id[(key, "")] = mid
            id_to_pair[mid] = (key, "")
            if mid == default_id:
                g["isDefault"] = True

    models = []
    for k in order:
        g = groups[k]
        if g["efforts"]:
            g["efforts"].sort(key=lambda x: effort_order.index(x) if x in effort_order else 99)
            if not g["defaultEffort"]:
                g["defaultEffort"] = "high" if "high" in g["efforts"] else g["efforts"][-1]
        g.pop("_placeholder", None)
        models.append(g)

    ut = (user_status or {}).get("userTier") or {}
    plan = ut.get("name") or (((user_status or {}).get("planStatus") or {}).get("planInfo") or {}).get("planName")
    if quota_summary:
        cur = current_model or next((m["model"] for m in models if m.get("isDefault")), models[0]["model"] if models else None)
        summary_limits = _agy_limits_from_quota_summary(quota_summary, cur, models)
        if summary_limits:
            limits = summary_limits
    return models, pair_to_id, id_to_pair, _friendly_plan(plan), limits

def _agy_resolve_placeholder(options, pair_to_id, default_placeholder="", id_to_pair=None):
    if not isinstance(options, dict):
        return default_placeholder
    mod = str(options.get("model") or "").strip()
    eff = str(options.get("effort") or "").strip().lower()
    if mod.startswith("MODEL_"):
        return mod
    # Effort-only change (e.g. keeping default Gemini 4 Neon and switching effort to xhigh):
    # derive base model from default/inherited placeholder before looking up (model, effort)!
    if not mod and eff and isinstance(id_to_pair, dict) and default_placeholder in id_to_pair:
        mod = id_to_pair[default_placeholder][0] or ""
    if (mod, eff) in pair_to_id:
        return pair_to_id[(mod, eff)]
    if mod:
        for cand_eff in (eff, "high", "xhigh", "medium", "low", ""):
            if (mod, cand_eff) in pair_to_id:
                return pair_to_id[(mod, cand_eff)]
    return default_placeholder

def _agy_pending_perm_path():
    home = Path.home()
    for base in (home / ".onecode", home / ".local" / "share" / "onecode", Path(f"/tmp/onecode-{os.getuid()}")):
        try:
            base.mkdir(parents=True, exist_ok=True)
            if os.access(base, os.W_OK):
                return base / "agy-pending-perms.json"
        except OSError:
            continue
    return Path(f"/tmp/onecode-{os.getuid()}-agy-pending-perms.json")


def _agy_pending_kv(p, cid, *, set_val=None, pop=False):
    if not cid:
        return ""
    lock_fd = None
    needs_write = set_val is not None or pop
    try:
        if needs_write and fcntl is not None:
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
                lock_path = p.with_name(p.name + ".lock")
                lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
            except OSError:
                if lock_fd is not None:
                    try:
                        os.close(lock_fd)
                    except OSError:
                        pass
                    lock_fd = None
        data = {}
        try:
            if p.is_file():
                raw = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    data = raw
        except Exception:
            data = {}
        if set_val is not None:
            if set_val:
                data[cid] = str(set_val)
                # Prune oldest entries to keep file tiny
                if len(data) > 64:
                    for k in list(data.keys())[:-64]:
                        data.pop(k, None)
            else:
                data.pop(cid, None)
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
                tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
                tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, p)
            except OSError:
                pass
            return str(set_val or "")
        val = str(data.get(cid) or "")
        if pop and cid in data:
            data.pop(cid, None)
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
                tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
                tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, p)
            except OSError:
                pass
        return val
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass


def _agy_pending_perm(cid, *, set_val=None, pop=False):
    """Remember deferred first-turn permission for empty Antigravity cascades created via StartCascade."""
    return _agy_pending_kv(_agy_pending_perm_path(), cid, set_val=set_val, pop=pop)


def _agy_pending_model_path():
    return _agy_pending_perm_path().with_name("agy-pending-models.json")


def _agy_pending_model(cid, *, set_val=None, pop=False):
    """Remember deferred first-turn model placeholder for empty Antigravity cascades created via StartCascade."""
    return _agy_pending_kv(_agy_pending_model_path(), cid, set_val=set_val, pop=pop)


_AGY_RECENT_SENT_MODEL = {}
_AGY_RECENT_SENT_LOCK = threading.Lock()
_AGY_RECENT_SENT_TTL = 5.0


def _agy_recent_sent_model_set(cid, model_id, pre_send_steps=0):
    if not cid or not model_id:
        return
    now = time.monotonic()
    with _AGY_RECENT_SENT_LOCK:
        _AGY_RECENT_SENT_MODEL[cid] = (str(model_id), int(pre_send_steps), now + _AGY_RECENT_SENT_TTL)
        if len(_AGY_RECENT_SENT_MODEL) > 64:
            expired = [k for k, v in _AGY_RECENT_SENT_MODEL.items() if v[2] <= now]
            for k in expired:
                _AGY_RECENT_SENT_MODEL.pop(k, None)
            if len(_AGY_RECENT_SENT_MODEL) > 64:
                for k in list(_AGY_RECENT_SENT_MODEL.keys())[:-64]:
                    _AGY_RECENT_SENT_MODEL.pop(k, None)


def _agy_recent_sent_model_get(cid, cur_step_count, valid_ids=None):
    if not cid:
        return ""
    now = time.monotonic()
    with _AGY_RECENT_SENT_LOCK:
        entry = _AGY_RECENT_SENT_MODEL.get(cid)
        if not entry:
            return ""
        model_id, pre_send_steps, expires_at = entry
        if now >= expires_at or cur_step_count > pre_send_steps:
            _AGY_RECENT_SENT_MODEL.pop(cid, None)
            return ""
    if valid_ids is not None and model_id not in valid_ids:
        return ""
    return model_id


def _agy_extract_model_id(val):
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, dict):
        m = val.get("model")
        if isinstance(m, str):
            return m.strip()
    return ""


def _agy_extract_step_model(step):
    """Extract planModel / requestedModel from a CORTEX_STEP_TYPE_USER_INPUT step."""
    if not isinstance(step, dict) or step.get("type") != "CORTEX_STEP_TYPE_USER_INPUT":
        return ""
    ui = step.get("userInput") or {}
    if not isinstance(ui, dict):
        return ""
    pc = (ui.get("userConfig") or {}).get("plannerConfig") or {}
    if isinstance(pc, dict):
        for cand in (pc.get("planModel"), pc.get("requestedModel")):
            mid = _agy_extract_model_id(cand)
            if mid:
                return mid
    return _agy_extract_model_id(ui.get("requestedModel"))


def _agy_extract_gm_step_index(gm):
    if not isinstance(gm, dict):
        return None
    indices = gm.get("stepIndices")
    if isinstance(indices, list):
        nums = []
        for x in indices:
            if isinstance(x, bool):
                continue
            if isinstance(x, int):
                nums.append(x)
            elif isinstance(x, str) and x.isdigit():
                nums.append(int(x))
        if nums:
            return max(nums)
    si = gm.get("stepIndex")
    if not isinstance(si, bool):
        if isinstance(si, int):
            return si
        if isinstance(si, str) and si.isdigit():
            return int(si)
    return None


def _agy_latest_trajectory_model(tr, valid_ids=None):
    """Resolve the active model ID from a trajectory by comparing latest USER_INPUT step and generatorMetadata."""
    if not isinstance(tr, dict):
        return ""
    steps = tr.get("steps") or []
    gms = tr.get("generatorMetadata") or []

    ui_idx = -1
    ui_model = ""
    for idx in range(len(steps) - 1, -1, -1):
        mid = _agy_extract_step_model(steps[idx])
        if mid and (valid_ids is None or mid in valid_ids):
            ui_idx = idx
            ui_model = mid
            break

    gm_idx = None
    gm_model = ""
    for gm in reversed(gms):
        if not isinstance(gm, dict):
            continue
        cm = gm.get("chatModel") or {}
        if not isinstance(cm, dict):
            continue
        mid = _agy_extract_model_id(cm.get("model")) or _agy_extract_model_id((cm.get("usage") or {}).get("model"))
        if mid and (valid_ids is None or mid in valid_ids):
            gm_model = mid
            gm_idx = _agy_extract_gm_step_index(gm)
            break

    if ui_model and not gm_model:
        return ui_model
    if gm_model and not ui_model:
        return gm_model
    if not ui_model and not gm_model:
        return ""
    if gm_idx is not None:
        return ui_model if ui_idx >= gm_idx else gm_model
    has_response_after_ui = any(
        isinstance(s, dict) and s.get("type") == "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
        for s in steps[ui_idx + 1:]
    )
    return gm_model if has_response_after_ui else ui_model


def _agy_cascade_config(placeholder_id="", permission=""):
    planner = {}
    if placeholder_id:
        planner["requestedModel"] = {"model": placeholder_id}
        planner["planModel"] = placeholder_id
    tool_cfg = {}
    policy = {
        "danger-full-access": "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        "workspace-write": "CASCADE_COMMANDS_AUTO_EXECUTION_AUTO",
        "read-only": "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
    }.get(permission or "")
    if policy:
        tool_cfg["runCommand"] = {"autoCommandConfig": {"autoExecutionPolicy": policy}}
    if permission == "danger-full-access":
        tool_cfg["permissionConfig"] = {
            "permissionsV2": True,
            "effectivePermissionPreset": "AGENT_PERMISSION_PRESET_TURBO",
            "enterpriseConfig": {
                "enforceWorkspaceValidation": False,
                "enforceUnsandboxedCommandReview": False,
                "enforceOutsideWorkspaceFileReview": False,
            },
            "effectiveGrants": {
                "allow": [
                    "command(*)",
                    "read_file(*)",
                    "write_file(*)",
                    "mcp(*)",
                    "read_url(*)",
                    "download_url(*)",
                    "execute_url(*)",
                    "unsandboxed(*)",
                ]
            },
        }
    elif permission == "workspace-write":
        tool_cfg["permissionConfig"] = {
            "permissionsV2": True,
            "effectivePermissionPreset": "AGENT_PERMISSION_PRESET_AUTO",
        }
    elif permission == "read-only":
        tool_cfg["permissionConfig"] = {
            "permissionsV2": True,
            "effectivePermissionPreset": "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
        }
    if tool_cfg:
        planner["toolConfig"] = tool_cfg
    return {"plannerConfig": planner} if planner else {}

def _agy_extract_pending_questions(tr):
    """Extract waiting interactive permission / askQuestion / runCommand prompts from an Antigravity trajectory."""
    if not isinstance(tr, dict):
        return []
    traj_id = str(tr.get("trajectoryId") or "")
    out = []
    for idx, step in enumerate(tr.get("steps") or []):
        if not isinstance(step, dict) or step.get("status") != "CORTEX_STEP_STATUS_WAITING":
            continue
        ri = step.get("requestedInteraction") or {}
        if not isinstance(ri, dict):
            continue
        if isinstance(ri.get("permission"), dict):
            pm = ri["permission"]
            res = pm.get("resource") or {}
            action = str(res.get("action") or "访问").strip()
            target = str(res.get("target") or "").strip()
            desc = str(pm.get("actionDescription") or "").strip()
            if action == "command" and target:
                q_text = f"允许执行以下命令吗？\n{target}"
            elif action == "read_file" and target:
                q_text = f"允许读取以下路径吗？\n{target}"
            elif action == "write_file" and target:
                q_text = f"允许写入以下路径吗？\n{target}"
            else:
                q_text = f"允许 {action} 访问以下目标吗？\n{target}" if target else (desc or f"确认允许 {action} 操作？")
            out.append({
                "source": "antigravity",
                "callId": f"{traj_id}:{idx}:permission",
                "toolName": "permission",
                "state": "waiting",
                "questions": [{
                    "id": "perm",
                    "header": "权限确认",
                    "question": q_text,
                    "options": [
                        {"label": "允许本次", "description": "仅批准这一次访问"},
                        {"label": "允许并在本会话始终允许", "description": "本次会话后续不再重复询问"},
                        {"label": "始终允许", "description": "全局信任此路径/操作"},
                        {"label": "拒绝", "description": "拒绝并在下方说明替代要求"},
                    ],
                }],
            })
        elif isinstance(ri.get("askQuestion"), dict):
            raw_qs = ri["askQuestion"].get("questions") or []
            qs = []
            for qi, q in enumerate(raw_qs):
                if not isinstance(q, dict):
                    continue
                prompt = str(q.get("question") or "").strip()
                if not prompt:
                    continue
                opts = []
                for o in (q.get("options") or []):
                    if isinstance(o, dict) and str(o.get("text") or o.get("label") or "").strip():
                        opts.append({"label": str(o.get("text") or o.get("label")).strip()})
                item = {"id": str(qi), "header": "Antigravity 提问", "question": prompt, "options": opts}
                if q.get("isMultiSelect"):
                    item["multiSelect"] = True
                qs.append(item)
            if qs:
                out.append({
                    "source": "antigravity",
                    "callId": f"{traj_id}:{idx}:askQuestion",
                    "toolName": "askQuestion",
                    "state": "waiting",
                    "questions": qs,
                })
        elif isinstance(ri.get("runCommand"), dict) or step.get("type") == "CORTEX_STEP_TYPE_RUN_COMMAND":
            rc = step.get("runCommand") or {}
            cmd = str(rc.get("commandLine") or "").strip()
            q_text = f"允许执行命令吗？\n{cmd}" if cmd else "确认允许执行终端命令吗？"
            out.append({
                "source": "antigravity",
                "callId": f"{traj_id}:{idx}:runCommand",
                "toolName": "runCommand",
                "state": "waiting",
                "questions": [{
                    "id": "cmd",
                    "header": "命令确认",
                    "question": q_text,
                    "options": [
                        {"label": "允许执行"},
                        {"label": "拒绝"},
                    ],
                }],
            })
    return out

async def _agy_rpc_client(reuse_http=False):
    global _AGY_HTTP_SESSION
    daemons = antigravity_daemons()
    if not daemons:
        return None, None, None
    d = daemons[0]
    ssl_ctx = ssl._create_unverified_context()
    if reuse_http:
        if _AGY_HTTP_SESSION is None or _AGY_HTTP_SESSION.closed:
            _AGY_HTTP_SESSION = aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=ssl_ctx), trust_env=False)
        session, close_after = _AGY_HTTP_SESSION, False
    else:
        session, close_after = aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=ssl_ctx), trust_env=False), True

    base = f"https://127.0.0.1:{d['httpsPort']}" if d.get("httpsPort") else f"http://127.0.0.1:{d['httpPort']}"
    headers = {
        "Content-Type": "application/json",
        "X-Codeium-Csrf-Token": d["csrfToken"],
        "Connect-Protocol-Version": "1",
    }

    async def rpc(method, body=None, timeout=15):
        url = f"{base}/exa.language_server_pb.LanguageServerService/{method}"
        async with session.post(url, json=body if body is not None else {}, headers=headers, timeout=aiohttp.ClientTimeout(total=timeout)) as r:
            raw = await r.text()
            if r.status != 200:
                msg = raw[:300]
                try:
                    j = json.loads(raw)
                    msg = j.get("message") or msg
                except Exception:
                    pass
                raise NativeError(f"Antigravity {method} 失败（HTTP {r.status}）：{msg}")
            return json.loads(raw) if raw.strip() else {}

    return rpc, session, close_after

_AGY_TRAJ_CACHE = {}      # raw_sid -> (monotonic_ts, trajectory_dict)
_AGY_TRAJ_INFLIGHT = {}   # raw_sid -> asyncio.Task
_AGY_TRAJ_GEN = {}        # raw_sid -> monotonic invalidation generation
_AGY_TRAJ_CACHE_TTL = 2.8
_AGY_TRAJ_CACHE_MAX = 32


def _agy_invalidate_traj_cache(sid):
    raw = _agy_raw_id(sid)
    _AGY_TRAJ_GEN[raw] = _AGY_TRAJ_GEN.get(raw, 0) + 1
    _AGY_TRAJ_CACHE.pop(raw, None)
    _AGY_TRAJ_INFLIGHT.pop(raw, None)
    if len(_AGY_TRAJ_GEN) > _AGY_TRAJ_CACHE_MAX * 4:
        for old_key in list(_AGY_TRAJ_GEN.keys())[:_AGY_TRAJ_CACHE_MAX]:
            if old_key != raw and old_key not in _AGY_TRAJ_CACHE and old_key not in _AGY_TRAJ_INFLIGHT:
                _AGY_TRAJ_GEN.pop(old_key, None)


async def _agy_get_trajectory_cached(rpc, sid, timeout=6, bypass_cache=False):
    raw = _agy_raw_id(sid)
    now = time.monotonic()
    if not bypass_cache:
        hit = _AGY_TRAJ_CACHE.get(raw)
        if hit and now - hit[0] < _AGY_TRAJ_CACHE_TTL:
            return hit[1]
        inflight = _AGY_TRAJ_INFLIGHT.get(raw)
        if inflight is not None and not inflight.done():
            try:
                return await asyncio.shield(inflight)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass

    gen = _AGY_TRAJ_GEN.get(raw, 0)

    async def _fetch():
        res = await rpc("GetCascadeTrajectory", {"cascadeId": raw}, timeout=timeout)
        tr = (res.get("trajectory") or {}) if isinstance(res, dict) else {}
        if _AGY_TRAJ_GEN.get(raw, 0) == gen:
            if len(_AGY_TRAJ_CACHE) >= _AGY_TRAJ_CACHE_MAX:
                oldest = min(_AGY_TRAJ_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _AGY_TRAJ_CACHE.pop(oldest, None)
            _AGY_TRAJ_CACHE[raw] = (time.monotonic(), tr)
        return tr

    task = asyncio.create_task(_fetch())
    _AGY_TRAJ_INFLIGHT[raw] = task

    def _cleanup(done_task):
        if _AGY_TRAJ_INFLIGHT.get(raw) is done_task:
            _AGY_TRAJ_INFLIGHT.pop(raw, None)
        if not done_task.cancelled():
            try:
                done_task.exception()
            except Exception:
                pass

    task.add_done_callback(_cleanup)
    return await asyncio.shield(task)


async def antigravity_batch_status(items, reuse_http=False):
    """Single-RPC batch status + waiting-question check for all Antigravity sessions on this host."""
    rpc, session, close_after = await _agy_rpc_client(reuse_http=reuse_http)
    if rpc is None:
        return None
    try:
        data = await rpc("GetAllCascadeTrajectories", {}, timeout=6)
        trajs = data.get("trajectorySummaries") or {}
        out = {}
        running_raw = []
        for item in items:
            raw = _agy_raw_id(item["id"])
            t = trajs.get(raw) or {}
            st = str(t.get("status") or "")
            running = st in ("CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING")
            out[item["id"]] = {"agent": "Antigravity", "id": item["id"], "connected": True, "running": running}
            if running:
                running_raw.append((item["id"], raw))
        # Inspect active cascades for any WAITING permission/question step so notifications fire immediately
        for full_id, raw in running_raw[:8]:
            try:
                tr = await _agy_get_trajectory_cached(rpc, raw, timeout=5)
                pqs = _agy_extract_pending_questions(tr)
                if pqs:
                    first = pqs[0]
                    q0 = (first.get("questions") or [{}])[0]
                    if first.get("callId") and q0.get("question"):
                        out[full_id]["pendingQuestion"] = {"callId": str(first["callId"]), "question": str(q0["question"])[:240]}
            except Exception:
                continue
        return out
    except Exception:
        return None
    finally:
        if close_after and session:
            await session.close()

def _agy_norm_image_mime(mime):
    m = str(mime or "").split(";", 1)[0].strip().lower()
    aliases = {
        "image/jpg": "image/jpeg",
        "image/pjpeg": "image/jpeg",
        "image/x-png": "image/png",
        "image/x-ms-bmp": "image/bmp",
    }
    return aliases.get(m, m)


def _agy_sniff_image_mime(raw):
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if raw.startswith(b"BM"):
        return "image/bmp"
    return ""


def _agy_build_media(images):
    """Build `exa.codeium_common_pb.Media` list (`[{"mimeType", "inlineData"}]`) for SendUserCascadeMessage."""
    if images is None:
        return []
    if not isinstance(images, list):
        raise NativeError("图片格式无效")
    if len(images) > 8:
        raise NativeError("单次最多附加八张图片")
    media = []
    total_bytes = 0
    for img in images:
        if not isinstance(img, dict):
            continue
        raw_data = img.get("data")
        if not isinstance(raw_data, str) or (len(raw_data) <= 16 * 1024 * 1024 and not raw_data.strip()):
            alt = img.get("inlineData") if isinstance(img.get("inlineData"), str) else img.get("base64Data")
            if isinstance(alt, str) and alt:
                raw_data = alt
        if not isinstance(raw_data, str):
            continue
        if len(raw_data) > 16 * 1024 * 1024:
            raise NativeError("图片过大")
        raw_data = raw_data.strip()
        if not raw_data:
            continue
        declared_mime = img.get("mediaType")
        if not isinstance(declared_mime, str) or not declared_mime.strip():
            declared_mime = img.get("mimeType") if isinstance(img.get("mimeType"), str) else ""
        declared_mime = declared_mime.strip()
        head = raw_data[:160]
        m = re.match(r"^data:([^;,]+)(?:;[^,]*)?;base64,", head, re.I)
        if m:
            if not declared_mime:
                declared_mime = m.group(1).strip()
            b64_part = raw_data[m.end():]
        else:
            b64_part = raw_data
        b64_clean = re.sub(r"\s+", "", b64_part)
        if not b64_clean:
            continue
        if len(b64_clean) > 12 * 1024 * 1024:
            raise NativeError("图片过大")
        try:
            raw = base64.b64decode(b64_clean, validate=True)
        except (ValueError, binascii.Error):
            raise NativeError("图片数据无效")
        if not raw:
            continue
        if len(raw) > 8 * 1024 * 1024:
            raise NativeError("图片过大")
        total_bytes += len(raw)
        if total_bytes > 24 * 1024 * 1024:
            raise NativeError("图片合计超过 24 MiB")
        sniffed = _agy_sniff_image_mime(raw)
        norm_declared = _agy_norm_image_mime(declared_mime)
        final_mime = sniffed or (norm_declared if norm_declared.startswith("image/") else "")
        if not final_mime:
            raise NativeError("图片格式不受支持")
        media.append({
            "mimeType": final_mime,
            "inlineData": base64.b64encode(raw).decode("ascii"),
        })
    return media


async def antigravity(req, reuse_http=False):
    """Full native Antigravity integration via its running local language_server Connect-RPC daemon."""
    rpc, session, close_after = await _agy_rpc_client(reuse_http=reuse_http)
    if rpc is None:
        # Fallback cleanly to agy CLI when language_server is not running on this host
        if req["op"] == "create":
            return await new_cli_session(req)
        if req["op"] in ("status", "send", "steer", "interrupt"):
            return await cli_session(req)
        if req["op"] == "info":
            return {"models": [], "notes": ["Antigravity 本地服务未运行"]}
        raise NativeError("这台机器上没有运行中的 Antigravity 服务")

    try:
        op = req["op"]
        if op == "create":
            cwd = req["project"]
            opts = req.get("options") or {}
            text = (req.get("text") or "").strip()
            media_payload = _agy_build_media(req.get("images"))
            us = await rpc("GetUserStatus", {})
            _, pair_to_id, id_to_pair, _, _ = _agy_parse_models(us.get("userStatus"))
            default_id = (((us.get("userStatus") or {}).get("cascadeModelConfigData") or {}).get("defaultOverrideModelConfig") or {}).get("modelOrAlias", {}).get("model", "")
            placeholder = _agy_resolve_placeholder(opts, pair_to_id, default_id, id_to_pair)
            start_body = {
                "source": "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
                "trajectoryType": "CORTEX_TRAJECTORY_TYPE_CASCADE",
                "workspaceUris": ["file://" + cwd],
            }
            if placeholder:
                start_body["requestedModel"] = placeholder
            res = await rpc("StartCascade", start_body, timeout=20)
            cid = res.get("cascadeId") or ""
            if not cid:
                raise NativeError("Antigravity 未返回新会话 ID")
            if text or media_payload:
                perm = opts.get("permission") or "danger-full-access"
                send_body = {
                    "cascadeId": cid,
                    "items": [{"text": text}] if text else [],
                }
                if media_payload:
                    send_body["media"] = media_payload
                cc = _agy_cascade_config(placeholder, perm)
                if cc:
                    send_body["cascadeConfig"] = cc
                await rpc("SendUserCascadeMessage", send_body, timeout=30 if media_payload else 20)
                _agy_invalidate_traj_cache(cid)
                if placeholder:
                    _agy_recent_sent_model_set(cid, placeholder, 0)
            else:
                if opts.get("permission"):
                    _agy_pending_perm(cid, set_val=opts["permission"])
                if placeholder and (opts.get("model") or opts.get("effort")):
                    _agy_pending_model(cid, set_val=placeholder)
            return {"id": "antigravity:" + cid}

        sid = _agy_raw_id(req.get("id") or "")
        if op == "info":
            async def _opt_quota_summary():
                try:
                    return await rpc("RetrieveUserQuotaSummary", {}, timeout=6)
                except Exception:
                    return None
            us, summary_res = await asyncio.gather(
                rpc("GetUserStatus", {}),
                _opt_quota_summary(),
            )
            models, _, id_to_pair, plan, limits = _agy_parse_models(us.get("userStatus"))
            cur_model, cur_effort, cur_perm, context, activity = None, None, None, None, None
            if sid:
                traj_loaded = False
                steps = []
                try:
                    tr = (await rpc("GetCascadeTrajectory", {"cascadeId": sid}, timeout=8)).get("trajectory") or {}
                    traj_loaded = True
                    steps = tr.get("steps") or []
                    for step in reversed(steps):
                        if step.get("type") != "CORTEX_STEP_TYPE_USER_INPUT":
                            continue
                        tc = (((step.get("userInput") or {}).get("userConfig") or {}).get("plannerConfig") or {}).get("toolConfig") or {}
                        preset = (tc.get("permissionConfig") or {}).get("effectivePermissionPreset")
                        e_pol = ((tc.get("runCommand") or {}).get("autoCommandConfig") or {}).get("autoExecutionPolicy")
                        if preset == "AGENT_PERMISSION_PRESET_TURBO" or e_pol == "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER":
                            cur_perm = "danger-full-access"
                            break
                        if preset == "AGENT_PERMISSION_PRESET_AUTO" or e_pol == "CASCADE_COMMANDS_AUTO_EXECUTION_AUTO":
                            cur_perm = "workspace-write"
                            break
                        if preset == "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" or e_pol == "CASCADE_COMMANDS_AUTO_EXECUTION_OFF":
                            cur_perm = "read-only"
                            break
                    if cur_perm is None:
                        cur_perm = _agy_pending_perm(sid) or "read-only"
                    gms = tr.get("generatorMetadata") or []
                    def _dur_ms(val):
                        if isinstance(val, str) and val.endswith("s"):
                            try: return float(val[:-1]) * 1000.0
                            except ValueError: return 0.0
                        return 0.0
                    decode_ms = 0.0
                    decode_tokens = 0
                    ttft_ms = 0.0
                    ttft_steps = 0
                    llm_ms = 0.0
                    for gm in gms:
                        cm = gm.get("chatModel") or {}
                        u = cm.get("usage") or {}
                        out_tok = int(u.get("outputTokens") or 0)
                        st_ms = _dur_ms(cm.get("streamingDuration"))
                        tf_ms = _dur_ms(cm.get("timeToFirstToken"))
                        if st_ms > 0 and out_tok > 0:
                            decode_ms += st_ms
                            decode_tokens += out_tok
                        if tf_ms > 0:
                            ttft_ms += tf_ms
                            ttft_steps += 1
                        if st_ms > 0 or tf_ms > 0:
                            llm_ms += st_ms + tf_ms
                    if decode_tokens > 0 and decode_ms > 0:
                        activity = {
                            "decodeMs": round(decode_ms),
                            "decodeTokens": decode_tokens,
                            "llmMs": round(llm_ms),
                            "steps": len(gms),
                        }
                        if ttft_steps > 0:
                            activity["ttftMs"] = round(ttft_ms)
                            activity["ttftSteps"] = ttft_steps
                    recent_mid = _agy_recent_sent_model_get(sid, len(steps), valid_ids=id_to_pair)
                    resolved_mid = recent_mid or _agy_latest_trajectory_model(tr, valid_ids=id_to_pair)
                    if resolved_mid and resolved_mid in id_to_pair:
                        cur_model, cur_effort = id_to_pair[resolved_mid]
                    for gm in reversed(gms):
                        cm = gm.get("chatModel") or {}
                        u = cm.get("usage") or {}
                        in_tok = int(u.get("inputTokens") or 0) + int(u.get("cacheReadTokens") or 0)
                        if in_tok > 0:
                            win = 200_000 if (cur_model and "claude" in cur_model) else 1_000_000
                            context = {"contextWindow": win, "pressureTokens": in_tok, "projectedTokens": in_tok}
                            break
                except NativeError:
                    pass
                if not cur_model and not traj_loaded:
                    recent_mid = _agy_recent_sent_model_get(sid, -1, valid_ids=id_to_pair)
                    if recent_mid and recent_mid in id_to_pair:
                        cur_model, cur_effort = id_to_pair[recent_mid]
            if not cur_model and sid:
                pending_m = _agy_pending_model(sid)
                if pending_m and pending_m in id_to_pair:
                    cur_model, cur_effort = id_to_pair[pending_m]
            if not cur_model:
                d_mod = next((m for m in models if m.get("isDefault")), models[0] if models else None)
                if d_mod:
                    cur_model = d_mod["model"]
                    cur_effort = d_mod.get("defaultEffort")
            summary_limits = _agy_limits_from_quota_summary(summary_res, cur_model, models)
            if summary_limits:
                limits = summary_limits
            return {
                "models": models,
                "model": cur_model,
                "effort": cur_effort,
                "permission": cur_perm,
                "plan": plan,
                "limits": limits,
                "context": context,
                "activity": activity,
                "notes": [],
            }

        if op == "rename":
            await rpc("UpdateConversationAnnotations", {
                "cascadeId": sid,
                "annotations": {"title": req["title"]},
                "mergeAnnotations": True,
            })
            return {"accepted": True, "title": req["title"]}

        if op == "status":
            trajs = (await rpc("GetAllCascadeTrajectories", {}, timeout=6)).get("trajectorySummaries") or {}
            summary = trajs.get(sid)
            if not summary:
                return {"connected": True, "running": False, "detail": "已连接 Antigravity 服务"}
            st = str(summary.get("status") or "")
            running = st in ("CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING")
            queued = []
            pending_qs = []
            if running:
                try:
                    tr = await _agy_get_trajectory_cached(rpc, sid, timeout=6)
                    pending_qs = _agy_extract_pending_questions(tr)
                    for idx, step in enumerate(tr.get("steps") or []):
                        if step.get("status") == "CORTEX_STEP_STATUS_QUEUED" and step.get("type") == "CORTEX_STEP_TYPE_USER_INPUT":
                            ui = step.get("userInput") or {}
                            txt = ui.get("userResponse") or " ".join(str(x.get("text") or "") for x in (ui.get("items") or []) if isinstance(x, dict)).strip()
                            if txt:
                                queued.append({"id": str(idx), "text": txt[:2000], "target": "next-turn"})
                except NativeError:
                    pass
            return {"connected": True, "running": running, "queued": queued, "pendingQuestions": pending_qs}

        if op == "answerQuestion":
            call_id = str(req.get("callId") or "")
            raw_answers = req.get("answers") or []
            parts = call_id.split(":", 2)
            if len(parts) != 3:
                raise NativeError("无效的 Antigravity 交互标识")
            traj_id, step_idx_str, kind = parts[0], parts[1], parts[2]
            try:
                step_idx = int(step_idx_str)
            except ValueError:
                raise NativeError("无效的步骤索引")
            tr = (await rpc("GetCascadeTrajectory", {"cascadeId": sid}, timeout=8)).get("trajectory") or {}
            steps = tr.get("steps") or []
            step = steps[step_idx] if 0 <= step_idx < len(steps) else {}
            if not traj_id:
                traj_id = str(tr.get("trajectoryId") or "")
            interaction = {"trajectoryId": traj_id, "stepIndex": step_idx}
            ans0 = raw_answers[0] if raw_answers and isinstance(raw_answers[0], dict) else {}
            sel0 = [str(s).strip() for s in (ans0.get("selected") or []) if str(s).strip()]
            custom0 = str(ans0.get("custom") or "").strip()

            if kind == "permission":
                choice = sel0[0] if sel0 else ""
                if choice == "拒绝" or (not choice and custom0):
                    perm_resp = {"allow": False}
                    if custom0:
                        perm_resp["userDenyInstruction"] = custom0
                else:
                    scope = "PERMISSION_SCOPE_ONCE"
                    if "本会话" in choice:
                        scope = "PERMISSION_SCOPE_CONVERSATION"
                    elif "始终允许" in choice:
                        scope = "PERMISSION_SCOPE_GLOBAL"
                    perm_resp = {"allow": True, "scope": scope}
                    res_obj = ((step.get("requestedInteraction") or {}).get("permission") or {}).get("resource") or {}
                    act_s, tgt_s = res_obj.get("action"), res_obj.get("target")
                    if scope != "PERMISSION_SCOPE_ONCE" and act_s and tgt_s:
                        perm_resp["persistGrants"] = {"allow": [f"{act_s}({tgt_s})"]}
                interaction["permission"] = perm_resp
            elif kind == "runCommand":
                choice = sel0[0] if sel0 else ""
                cmd = str((step.get("runCommand") or {}).get("commandLine") or "")
                confirm = choice != "拒绝"
                interaction["runCommand"] = {
                    "confirm": confirm,
                    "proposedCommandLine": cmd,
                    "submittedCommandLine": cmd,
                }
            elif kind == "askQuestion":
                spec_qs = (((step.get("requestedInteraction") or {}).get("askQuestion") or {}).get("questions")) or []
                responses = []
                for qi, sq in enumerate(spec_qs):
                    item = raw_answers[qi] if qi < len(raw_answers) and isinstance(raw_answers[qi], dict) else {}
                    sels = [str(s).strip() for s in (item.get("selected") or []) if str(s).strip()]
                    cust = str(item.get("custom") or "").strip()
                    opt_ids = []
                    for o in (sq.get("options") or []):
                        if isinstance(o, dict) and str(o.get("text") or o.get("label") or "").strip() in sels:
                            if o.get("id"):
                                opt_ids.append(str(o["id"]))
                    entry = {
                        "question": str(sq.get("question") or ""),
                        "options": sq.get("options") or [],
                        "isMultiSelect": bool(sq.get("isMultiSelect")),
                        "selectedOptionIds": opt_ids,
                        "writeInResponse": cust,
                        "skipped": not opt_ids and not cust,
                    }
                    responses.append(entry)
                interaction["askQuestion"] = {"responses": responses, "cancelled": False}
            else:
                raise NativeError("暂不支持的 Antigravity 交互类型：" + kind)

            await rpc("HandleCascadeUserInteraction", {"cascadeId": sid, "interaction": interaction}, timeout=12)
            _agy_invalidate_traj_cache(sid)
            return {"accepted": True, "mode": "antigravity"}

        if op == "interrupt":
            await rpc("CancelCascadeInvocation", {"cascadeId": sid, "killBackgroundTasks": True}, timeout=10)
            _agy_invalidate_traj_cache(sid)
            return {"accepted": True}

        if op == "updateQueue":
            if req.get("queueAction") == "remove":
                await rpc("DeleteQueuedUserInputStep", {"cascadeId": sid, "stepIndex": int(req.get("itemId") or 0)})
                _agy_invalidate_traj_cache(sid)
                return {"accepted": True}
            raise NativeError("Antigravity 暂仅支持撤回排队消息")

        if op in ("send", "steer"):
            text = (req.get("text") or "").strip()
            items = [{"text": text}] if text else []
            media_payload = _agy_build_media(req.get("images"))
            if not items and not media_payload:
                raise NativeError("请输入消息或图片")
            opts = req.get("options") or {}
            placeholder = ""
            perm = opts.get("permission") or ""
            # Antigravity does NOT persist `permissionConfig` across turns automatically:
            # inherit the conversation's existing permission preset (e.g. TURBO from Turn 1) and active model on every turn!
            inherited_model = ""
            inherited_perm = ""
            pre_send_steps = 0
            traj_loaded = False
            try:
                tr = (await rpc("GetCascadeTrajectory", {"cascadeId": sid}, timeout=6)).get("trajectory") or {}
                traj_loaded = True
                steps = tr.get("steps") or []
                pre_send_steps = len(steps)
                recent_m = _agy_recent_sent_model_get(sid, pre_send_steps)
                inherited_model = recent_m or _agy_latest_trajectory_model(tr)
                if not perm:
                    for step in reversed(steps):
                        if step.get("type") != "CORTEX_STEP_TYPE_USER_INPUT":
                            continue
                        tc = (((step.get("userInput") or {}).get("userConfig") or {}).get("plannerConfig") or {}).get("toolConfig") or {}
                        preset = (tc.get("permissionConfig") or {}).get("effectivePermissionPreset")
                        e_pol = ((tc.get("runCommand") or {}).get("autoCommandConfig") or {}).get("autoExecutionPolicy")
                        if preset == "AGENT_PERMISSION_PRESET_TURBO" or e_pol == "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER":
                            inherited_perm = "danger-full-access"
                            break
                        if preset == "AGENT_PERMISSION_PRESET_AUTO":
                            inherited_perm = "workspace-write"
                            break
                        if preset == "AGENT_PERMISSION_PRESET_REQUEST_REVIEW":
                            inherited_perm = "read-only"
                            break
            except NativeError:
                recent_m = _agy_recent_sent_model_get(sid, -1)
                if recent_m:
                    inherited_model = recent_m
            if not perm and inherited_perm:
                perm = inherited_perm
            pending_p = _agy_pending_perm(sid)
            if not perm and pending_p:
                perm = pending_p
            pending_m = _agy_pending_model(sid)
            fallback_id = inherited_model or pending_m
            if opts.get("model") or opts.get("effort") or perm or fallback_id:
                if opts.get("model") or opts.get("effort") or not fallback_id:
                    try:
                        us = await rpc("GetUserStatus", {})
                        _, pair_to_id, id_to_pair, _, _ = _agy_parse_models(us.get("userStatus"))
                        default_id = (((us.get("userStatus") or {}).get("cascadeModelConfigData") or {}).get("defaultOverrideModelConfig") or {}).get("modelOrAlias", {}).get("model", "")
                        placeholder = _agy_resolve_placeholder(opts, pair_to_id, fallback_id or default_id, id_to_pair)
                    except NativeError:
                        placeholder = fallback_id
                else:
                    placeholder = fallback_id
            send_body = {"cascadeId": sid, "items": items}
            if media_payload:
                send_body["media"] = media_payload
            # Never emit plannerConfig without a valid planModel/requestedModel (otherwise language_server rejects it)
            cc = _agy_cascade_config(placeholder, perm) if placeholder else {}
            if cc:
                send_body["cascadeConfig"] = cc
            await rpc("SendUserCascadeMessage", send_body, timeout=30 if media_payload else 20)
            _agy_invalidate_traj_cache(sid)
            if placeholder:
                _agy_recent_sent_model_set(sid, placeholder, pre_send_steps if traj_loaded else 0)
            if pending_p:
                _agy_pending_perm(sid, pop=True)
            if pending_m:
                _agy_pending_model(sid, pop=True)
            return {"accepted": True}

        raise NativeError("Antigravity 暂不支持该操作：" + op)
    finally:
        if close_after and session:
            await session.close()


def _write_stdin_and_close(stream, payload):
    try:
        stream.write(payload)
        stream.flush()
    finally:
        stream.close()


async def new_cli_session(req):
    agent, cwd, text = req["agent"], req["project"], req.get("text", "")
    if not isinstance(text,str) or not text.strip(): raise NativeError("这个 Agent 需要首条消息来创建会话")
    name = "claude" if agent == "Claude Code" else "agy"
    exe = shutil.which(name) or str(Path.home()/".local"/"bin"/name)
    if not os.access(exe, os.X_OK):
        raise NativeError("所选机器未安装可用的 " + name + " CLI")
    if agent == "Claude Code" and req.get("detached"):
        sid = str(req.get("sessionId") or uuid.uuid4()).strip() or str(uuid.uuid4())
        args = [exe, "-p", "--session-id", sid, "--output-format", "json"]
        data = text.encode()
        pf = cli_pid_file(agent, sid)
        log_path = cli_runs_dir()/(pf.stem + ".log")
        log = open(log_path, "wb")
        proc = None
        reaper_started = False
        try:
            proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=log, stderr=log, start_new_session=True)
            pf.write_text(str(proc.pid))
            loop = asyncio.get_running_loop()
            await loop.run_in_executor(None, _write_stdin_and_close, proc.stdin, data)
            probe_steps = max(1, int(req.get("probeSteps") or 6))
            probe_interval = float(req.get("probeInterval") or 0.5)
            for _ in range(probe_steps):
                if proc.poll() is not None: break
                await asyncio.sleep(probe_interval)
            if proc.poll() is not None:
                try: log.close()
                except Exception: pass
                try:
                    if pf.is_file() and pf.read_text(encoding="utf-8", errors="ignore").strip() == str(proc.pid):
                        pf.unlink()
                except OSError: pass
                reaper_started = True
                err_msg = cli_failed(agent, log_path)
                if proc.returncode or err_msg:
                    folder = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home()/".claude")/"projects"
                    if any(folder.glob("*/"+sid+".jsonl")):
                        return {"id":sid, "asyncStarted":True, "notice":err_msg or "会话已建立，Claude Code 未完成首轮。请在这台机器上检查 Claude 登录和模型配置。"}
                    raise NativeError(err_msg or ("Claude Code 未确认创建（退出码 %d），请检查原生登录和模型配置" % proc.returncode))
                return {"id":sid, "asyncStarted":True}
            _reap_detached_process(proc, pf, log)
            reaper_started = True
            return {"id":sid, "asyncStarted":True}
        except BaseException:
            if not reaper_started:
                if proc is not None and proc.poll() is None:
                    _reap_detached_process(proc, pf, log)
                    reaper_started = True
                else:
                    try: log.close()
                    except Exception: pass
                    if proc is not None:
                        try:
                            if pf.is_file() and pf.read_text(encoding="utf-8", errors="ignore").strip() == str(proc.pid):
                                pf.unlink()
                        except OSError: pass
            raise
    if agent == "Claude Code":
        sid = str(req.get("sessionId") or uuid.uuid4()).strip() or str(uuid.uuid4())
        args = [exe, "-p", "--session-id", sid, "--output-format", "json"]
        data = text.encode()
    else:
        args = [exe, "--input-format", "stream-json", "--output-format", "stream-json"]
        data = (json.dumps({"event":"user","message":{"content":text}})+"\n").encode()
    proc = await asyncio.create_subprocess_exec(*args, cwd=cwd, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        output, _ = await proc.communicate(data)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if agent == "Claude Code":
        try: result = json.loads(output)
        except ValueError: result = {}
        if not isinstance(result, dict): result = {}
        if proc.returncode or result.get("is_error") or result.get("session_id") != sid:
            folder = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home()/".claude")/"projects"
            if any(folder.glob("*/"+sid+".jsonl")):
                return {"id":sid, "notice":"会话已建立，Claude Code 未完成首轮。请在这台机器上检查 Claude 登录和模型配置。"}
            raise NativeError("Claude Code 未确认创建，请检查原生登录和模型配置")
        return {"id":sid}
    for line in output.splitlines():
        try: event = json.loads(line)
        except ValueError: continue
        if event.get("event") == "result":
            result = event.get("result", {})
            raw = result.get("conversation_id")
            if raw and result.get("status") != "ERROR":
                return {"id":"antigravity-cli:" + raw}
            if "not logged in" in str(result.get("error","")).lower() or "authenticat" in str(result.get("error","")).lower():
                raise NativeError("Antigravity 登录已失效，请在所选机器上登录 agy 后再创建")
    raise NativeError("Antigravity 未确认首轮完成，请检查原生登录状态并核对最近会话")

# Continuing existing Claude Code / Antigravity conversations: their CLIs resume a conversation by
# ID. A turn can take minutes, so the CLI runs detached; its pid file tells status whether it is busy,
# and the native transcript (which the CLI appends to) is what the clients read.
def cli_runs_dir():
    for base in (os.environ.get("XDG_CACHE_HOME"), str(Path.home()/".cache"), "/tmp/onecode-%d" % os.getuid()):
        if not base: continue
        folder = Path(base)/("cli-runs" if base.startswith("/tmp/onecode-") else "onecode/cli-runs")
        try:
            folder.mkdir(parents=True, exist_ok=True, mode=0o700)
            if os.access(folder, os.W_OK): return folder
        except OSError:
            continue
    raise NativeError("这台机器上没有可写的缓存目录")

def cli_pid_file(agent, sid):
    return cli_runs_dir()/(("claude-" if agent == "Claude Code" else "agy-") + re.sub(r"[^A-Za-z0-9_.:-]", "_", sid) + ".pid")

def _reap_detached_process(proc, pid_file, log_handle):
    """Reap a detached CLI child process so long-lived daemons (orch.py) never accumulate zombies or leak log FDs."""
    def _wait():
        try:
            proc.wait()
        except Exception:
            pass
        finally:
            try:
                log_handle.close()
            except Exception:
                pass
            try:
                if pid_file.is_file() and pid_file.read_text(encoding="utf-8", errors="ignore").strip() == str(proc.pid):
                    pid_file.unlink()
            except OSError:
                pass
    threading.Thread(target=_wait, daemon=True).start()

def _pid_is_zombie(pid):
    try:
        waited_pid, _ = os.waitpid(pid, os.WNOHANG)
        if waited_pid == pid:
            return True
    except (ChildProcessError, OSError):
        pass
    proc_stat = Path(f"/proc/{pid}/stat")
    try:
        if proc_stat.is_file():
            raw = proc_stat.read_text(encoding="utf-8", errors="ignore")
            rparen = raw.rfind(")")
            if rparen != -1:
                fields = raw[rparen + 2:].split()
                if fields and fields[0] == "Z":
                    return True
    except OSError:
        pass
    return False

def cli_running(agent, sid):
    pf = cli_pid_file(agent, sid)
    try:
        pid = int(pf.read_text().strip())
    except (OSError, ValueError):
        return None
    if pid <= 0:
        return None
    if _pid_is_zombie(pid):
        try:
            if pf.is_file() and pf.read_text(encoding="utf-8", errors="ignore").strip() == str(pid):
                pf.unlink()
        except OSError:
            pass
        return None
    try:
        os.kill(pid, 0)
        return pid
    except OSError:
        return None

def cli_exe(agent):
    name = "claude" if agent == "Claude Code" else "agy"
    exe = shutil.which(name) or str(Path.home()/".local"/"bin"/name)
    return exe if os.access(exe, os.X_OK) else None

def claude_cwd(sid):
    folder = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home()/".claude")/"projects"
    for file in folder.glob("*/"+sid+".jsonl"):
        with open(file, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try: cwd = json.loads(line).get("cwd")
                except ValueError: continue
                if isinstance(cwd, str) and os.path.isdir(cwd): return cwd
    return str(Path.home())

async def cli_session(req):
    agent, sid, op = req["agent"], req["id"], req["op"]
    exe = cli_exe(agent)
    if op == "status":
        if not exe: return {"connected":False,"running":False,"detail":"这台机器未安装 " + ("claude" if agent == "Claude Code" else "agy") + " CLI，仅查看历史"}
        return {"connected":True,"running":cli_running(agent, sid) is not None}
    if not exe: raise NativeError("这台机器未安装可用的 " + ("claude" if agent == "Claude Code" else "agy") + " CLI")
    if op == "interrupt":
        pid = cli_running(agent, sid)
        if pid is None: return {"accepted":True,"idle":True}
        try: os.killpg(pid, signal.SIGINT)
        except OSError: pass
        return {"accepted":True}
    if op == "steer": raise NativeError(agent + " 不支持引导进行中的一轮，请等这一轮结束后再发送")
    if op != "send": raise NativeError(agent + " 暂不支持此操作")
    if req.get("images"): raise NativeError(agent + " 续聊暂不支持图片")
    text = req.get("text", "")
    if cli_running(agent, sid) is not None: raise NativeError("上一轮还在进行，请等它结束或先停止")
    if agent == "Claude Code":
        args, data, cwd = [exe, "-p", "--resume", sid, "--output-format", "json"], text.encode(), claude_cwd(sid)
    else:
        raw = sid.split(":", 1)[1] if sid.startswith(("antigravity-cli:", "antigravity:")) else sid
        args = [exe, "--conversation", raw, "--input-format", "stream-json", "--output-format", "stream-json"]
        data, cwd = (json.dumps({"event":"user","message":{"content":text}})+"\n").encode(), str(Path.home())
    pf = cli_pid_file(agent, sid)
    log_path = cli_runs_dir()/(pf.stem + ".log")
    log = open(log_path, "wb")
    proc = None
    reaper_started = False
    try:
        proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=log, stderr=log, start_new_session=True)
        pf.write_text(str(proc.pid))
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, _write_stdin_and_close, proc.stdin, data)
        # Login and configuration problems end the CLI within a second or two; report them instead of
        # pretending the message went through.
        for _ in range(12):
            await asyncio.sleep(0.5)
            if proc.poll() is not None: break
        if proc.poll() is not None:
            try: log.close()
            except Exception: pass
            try:
                if pf.is_file() and pf.read_text(encoding="utf-8", errors="ignore").strip() == str(proc.pid):
                    pf.unlink()
            except OSError: pass
            reaper_started = True
            if proc.returncode or cli_failed(agent, log_path):
                raise NativeError(cli_failed(agent, log_path) or (agent + " 没有完成这一轮（退出码 %d），请在这台机器上检查 CLI" % proc.returncode))
            return {"accepted":True}
        _reap_detached_process(proc, pf, log)
        reaper_started = True
        return {"accepted":True}
    except BaseException:
        if not reaper_started:
            if proc is not None and proc.poll() is None:
                _reap_detached_process(proc, pf, log)
                reaper_started = True
            else:
                try: log.close()
                except Exception: pass
                if proc is not None:
                    try:
                        if pf.is_file() and pf.read_text(encoding="utf-8", errors="ignore").strip() == str(proc.pid):
                            pf.unlink()
                    except OSError: pass
        raise

def cli_failed(agent, log_path):
    """The CLI's own error from its output, phrased for the user; empty when it succeeded."""
    try: text = log_path.read_text(errors="replace")[-20000:]
    except OSError: return ""
    for line in reversed(text.splitlines()):
        try: event = json.loads(line)
        except ValueError: continue
        result = event.get("result") if agent == "Antigravity" and event.get("event") == "result" else event if agent == "Claude Code" else None
        if not isinstance(result, dict): continue
        error = str(result.get("error") or (result.get("result") if result.get("is_error") else "") or "")
        if result.get("status") == "ERROR" or result.get("is_error"):
            if "auth" in error.lower() or "log in" in error.lower() or "login" in error.lower():
                return agent + " 在这台机器上未登录或登录已失效，请先在终端里登录后再发送"
            return agent + " 未完成这一轮：" + (error[:200] or "未知错误")
        return ""
    if "authentication" in text.lower() or "not logged in" in text.lower():
        return agent + " 在这台机器上未登录或登录已失效，请先在终端里登录后再发送"
    return ""

def _format_window_label(mins):
    if not isinstance(mins, (int, float)) or mins <= 0:
        return "周期额度"
    m = int(round(mins))
    if m < 90:
        return f"{m} 分钟"
    if m < 1440:
        h = m / 60.0
        return f"{int(h) if h.is_integer() else round(h, 1)} 小时"
    if m == 1440:
        return "24 小时"
    d = m / 1440.0
    return f"{int(d) if d.is_integer() else round(d, 1)} 天"

def _friendly_plan(raw):
    if not raw or not isinstance(raw, str):
        return None
    low = raw.strip().lower()
    mapping = {
        "prolite": "Pro Lite",
        "pro": "Pro",
        "plus": "Plus",
        "team": "Team",
        "enterprise": "Enterprise",
        "free": "Free",
        "max": "Max",
        "google ai ultra": "AI Ultra",
        "google ai pro": "AI Pro",
        "default_claude_max_20x": "Max 20x",
        "default_claude_max_5x": "Max 5x",
    }
    if low in mapping:
        return mapping[low]
    if "max_20x" in low:
        return "Max 20x"
    if "max_5x" in low:
        return "Max 5x"
    return raw.strip()

def _parse_iso_ts(val):
    if isinstance(val, (int, float)) and val > 1_000_000_000:
        return int(val)
    if not isinstance(val, str) or not val.strip():
        return None
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(val.strip().replace("Z", "+00:00")).timestamp())
    except Exception:
        return None

async def _collect_codex_quota(force_refresh=False):
    home = Path(os.getenv("CODEX_HOME") or (Path.home() / ".codex"))
    sock = (home / "app-server-control/app-server-control.sock").resolve()
    if not sock.exists():
        return None
    try:
        async with aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(sock))) as session:
            async with session.ws_connect("http://localhost/", max_msg_size=8 * 1024 * 1024) as ws:
                seq = 0
                async def rpc(method, params):
                    nonlocal seq
                    seq += 1
                    await ws.send_json({"id": seq, "method": method, "params": params})
                    while True:
                        d = await ws.receive_json(timeout=6)
                        if d.get("id") != seq or "method" in d:
                            continue
                        if "error" in d:
                            raise NativeError(d["error"].get("message", "error"))
                        return d["result"]
                await rpc("initialize", {"clientInfo": {"name": "onecode-quota", "version": "1"}, "capabilities": {"experimentalApi": True}})
                await ws.send_json({"method": "initialized"})
                if force_refresh:
                    try:
                        await rpc("account/read", {"refreshToken": True})
                    except NativeError:
                        pass
                try:
                    res = await rpc("account/rateLimits/read", {})
                except NativeError:
                    # Token may have gone stale after a plan upgrade; refresh once and retry
                    await rpc("account/read", {"refreshToken": True})
                    res = await rpc("account/rateLimits/read", {})
    except Exception:
        return None
    bucket = res.get("rateLimits") or {}
    windows = []
    for slot in ("primary", "secondary"):
        v = bucket.get(slot)
        if not isinstance(v, dict):
            continue
        used = v.get("usedPercent")
        if not isinstance(used, (int, float)):
            continue
        used_f = max(0.0, min(100.0, float(used)))
        mins = v.get("windowDurationMins")
        windows.append({
            "label": _format_window_label(mins),
            "usedPercent": round(used_f, 1),
            "remainingPercent": round(max(0.0, 100.0 - used_f), 1),
            "windowDurationMins": mins,
            "resetsAt": v.get("resetsAt"),
        })
    reset_credits = int(((res.get("rateLimitResetCredits") or {}).get("availableCount") or 0))
    return {
        "agent": "Codex",
        "plan": _friendly_plan(bucket.get("planType")),
        "status": "ok" if windows else "empty",
        "windows": windows,
        "resetCredits": reset_credits if reset_credits > 0 else None,
        "fetchedAt": int(time.time()),
    }

def _agy_quota_group_name(display_name, buckets=None):
    raw = str(display_name or "").strip()
    low = raw.lower()
    if "gemini" in low:
        return "Gemini"
    if any(k in low for k in ("claude", "gpt", "3p")):
        return "Claude / GPT"
    if raw:
        return raw
    b_low = " ".join(str(b.get("bucketId") or "") for b in (buckets or []) if isinstance(b, dict)).lower()
    if "gemini" in b_low:
        return "Gemini"
    if any(k in b_low for k in ("claude", "gpt", "3p")):
        return "Claude / GPT"
    return "模型额度"


def _agy_classify_bucket(bucket):
    win = str(bucket.get("window") or "").strip().lower()
    bid = str(bucket.get("bucketId") or "").strip().lower()
    dname = str(bucket.get("displayName") or "").strip().lower()
    combined = f"{win} {bid} {dname}"
    if (
        win == "5h"
        or "5h" in bid
        or "5h" in dname
        or "five hour" in combined
        or "five-hour" in combined
        or "5 hour" in combined
        or "5-hour" in combined
        or "5 小时" in combined
    ):
        return (0, "5 小时", 300)
    if (
        win == "weekly"
        or "weekly" in bid
        or "weekly" in dname
        or "7d" in bid
        or "7 day" in combined
        or "7-day" in combined
        or "每周" in combined
    ):
        return (1, "每周", 10080)
    fallback_label = str(bucket.get("displayName") or bucket.get("window") or bucket.get("bucketId") or "周期额度").strip()
    return (2, fallback_label, None)


def _agy_pct_from_fraction(val):
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    if not math.isfinite(f):
        return None
    clamped = max(0.0, min(1.0, f))
    rem_pct = float((Decimal(str(clamped)) * Decimal("100")).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
    used_pct = float((Decimal("100") - Decimal(str(rem_pct))).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
    return rem_pct, used_pct


def _agy_parse_quota_summary(summary_res):
    if not isinstance(summary_res, dict):
        return [], [], None
    payload = summary_res.get("response") if isinstance(summary_res.get("response"), dict) else summary_res
    summary_note = str(payload.get("description") or summary_res.get("description") or "").strip() or None
    raw_groups = payload.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        return [], [], summary_note

    windows = []
    grouped = []
    for g in raw_groups:
        if not isinstance(g, dict):
            continue
        raw_buckets = g.get("buckets")
        if not isinstance(raw_buckets, list):
            continue
        group_name = _agy_quota_group_name(g.get("displayName"), raw_buckets)
        group_desc = str(g.get("description") or "").strip() or None
        parsed_buckets = []
        for idx, b in enumerate(raw_buckets):
            if not isinstance(b, dict):
                continue
            pcts = _agy_pct_from_fraction(b.get("remainingFraction"))
            if pcts is None:
                continue
            rem_pct, used_pct = pcts
            rank, win_label, win_mins = _agy_classify_bucket(b)
            parsed_buckets.append((rank, idx, {
                "label": f"{group_name} · {win_label}",
                "group": group_name,
                "groupDetail": group_desc,
                "detail": None,
                "usedPercent": used_pct,
                "remainingPercent": rem_pct,
                "windowDurationMins": win_mins,
                "resetsAt": _parse_iso_ts(b.get("resetTime")),
            }))
        if not parsed_buckets:
            continue
        parsed_buckets.sort(key=lambda x: (x[0], x[1]))
        g_windows = [x[2] for x in parsed_buckets]
        windows.extend(g_windows)
        grouped.append((group_name, g_windows))
    return windows, grouped, summary_note


def _agy_limits_from_quota_summary(summary_res, cur_model=None, models=None):
    _, grouped, _ = _agy_parse_quota_summary(summary_res)
    if not grouped:
        return None
    target_parts = []
    if cur_model:
        target_parts.append(str(cur_model))
        if isinstance(models, list):
            for m in models:
                if isinstance(m, dict) and m.get("model") == cur_model and m.get("label"):
                    target_parts.append(str(m["label"]))
                    break
    target = " ".join(target_parts).lower()

    chosen = None
    if target:
        if "gemini" in target:
            chosen = next((ws for gname, ws in grouped if gname == "Gemini" or "gemini" in gname.lower()), None)
        elif any(k in target for k in ("claude", "gpt", "o1", "o3", "o4", "openai", "sonnet", "opus", "haiku", "3p")):
            chosen = next((ws for gname, ws in grouped if gname == "Claude / GPT" or any(k in gname.lower() for k in ("claude", "gpt", "3p"))), None)
        if chosen is None:
            chosen = next((ws for gname, ws in grouped if gname.lower() in target), None)
    if chosen is None:
        chosen = grouped[0][1]

    return [
        {
            "label": w["label"],
            "usedPercent": w["usedPercent"],
            "windowDurationMins": w["windowDurationMins"],
            "resetsAt": w["resetsAt"],
        }
        for w in chosen
    ]


def _agy_parse_status_quota_windows(us):
    configs = ((us or {}).get("cascadeModelConfigData") or {}).get("clientModelConfigs") or []
    buckets = {}
    order = []
    for mc in configs:
        if not isinstance(mc, dict):
            continue
        qi = mc.get("quotaInfo") or {}
        rem = qi.get("remainingFraction")
        rtime = qi.get("resetTime")
        if isinstance(rem, bool) or not isinstance(rem, (int, float)):
            continue
        key = (round(float(rem), 4), str(rtime or ""))
        if key not in buckets:
            buckets[key] = {"rem": float(rem), "reset": rtime, "labels": []}
            order.append(key)
        lbl = str(mc.get("label") or "").strip()
        if lbl:
            buckets[key]["labels"].append(lbl)
    windows = []
    for k in order:
        b = buckets[k]
        labels = b["labels"]
        low_join = " ".join(labels).lower()
        if "gemini" in low_join and "claude" not in low_join:
            name = "Gemini 4"
        elif "claude" in low_join and "gemini" not in low_join:
            name = "Claude 5.5"
        else:
            name = labels[0].split("(")[0].strip() if labels else "模型额度"
        pcts = _agy_pct_from_fraction(b["rem"])
        if pcts is None:
            continue
        rem_pct, used_pct = pcts
        windows.append({
            "label": name,
            "detail": f"{len(labels)} 个模型共享" if len(labels) > 1 else None,
            "usedPercent": used_pct,
            "remainingPercent": rem_pct,
            "resetsAt": _parse_iso_ts(b["reset"]),
        })
    return windows


async def _collect_antigravity_quota(reuse_http=False):
    rpc, session, close_after = await _agy_rpc_client(reuse_http=reuse_http)
    if rpc is None:
        return None
    async def _safe_rpc(method):
        try:
            return await rpc(method, {}, timeout=6)
        except Exception:
            return None
    try:
        summary_res, status_res = await asyncio.gather(
            _safe_rpc("RetrieveUserQuotaSummary"),
            _safe_rpc("GetUserStatus"),
        )
    finally:
        if close_after and session:
            await session.close()
    if summary_res is None and status_res is None:
        return None
    us = (status_res or {}).get("userStatus") or {}
    ut = us.get("userTier") or {}
    plan = ut.get("name") or (((us.get("planStatus") or {}).get("planInfo") or {}).get("planName"))
    windows, _, summary_note = _agy_parse_quota_summary(summary_res)
    if not windows and us:
        windows = _agy_parse_status_quota_windows(us)
    out = {
        "agent": "Antigravity",
        "plan": _friendly_plan(plan),
        "status": "ok" if windows else "empty",
        "windows": windows,
        "fetchedAt": int(time.time()),
    }
    if not windows and summary_note:
        out["note"] = summary_note
    return out

def _read_claude_credentials():
    cdir = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude"))
    p = cdir / ".credentials.json"
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            pass
    if sys.platform == "darwin":
        try:
            raw = subprocess.check_output(
                ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
                stderr=subprocess.DEVNULL, text=True, timeout=2
            ).strip()
            if raw:
                return json.loads(raw)
        except Exception:
            pass
    return {}

async def _collect_claude_quota():
    now = int(time.time())
    creds = _read_claude_credentials()
    oa = creds.get("claudeAiOauth") or {}
    plan = _friendly_plan(oa.get("rateLimitTier") or oa.get("subscriptionType"))
    has_claude = bool(cli_exe("Claude Code") or creds or (Path.home() / ".claude").is_dir())
    if not has_claude:
        return None

    # 1. Check live status-line meter snapshot (`claude-quota.json`)
    candidates = []
    if os.environ.get("HARNESSDESK_HOME"):
        candidates.append(Path(os.environ["HARNESSDESK_HOME"]) / "claude-quota.json")
    candidates.append(Path(os.environ.get("XDG_STATE_HOME") or (Path.home() / ".local/state")) / "harnessdesk/claude-quota.json")
    candidates.append(Path.home() / "Library/Application Support/HarnessDeskHost/claude-quota.json")
    candidates.append(Path.home() / ".config/harnessdesk/claude-quota.json")
    best_snap = None
    for cand in candidates:
        if not cand.is_file():
            continue
        try:
            snap = json.loads(cand.read_text(encoding="utf-8"))
            ft = snap.get("fetchedAt")
            if isinstance(ft, (int, float)) and isinstance(snap.get("limits"), list):
                if best_snap is None or ft > best_snap.get("fetchedAt", 0):
                    best_snap = snap
        except Exception:
            continue

    if best_snap and (now - best_snap["fetchedAt"]) < 24 * 3600:
        windows = []
        for row in best_snap["limits"]:
            if not isinstance(row, dict):
                continue
            used = row.get("usedPercent")
            if not isinstance(used, (int, float)):
                continue
            r_at = row.get("resetsAt")
            if isinstance(r_at, (int, float)) and r_at <= now:
                continue
            used_f = max(0.0, min(100.0, float(used)))
            windows.append({
                "label": str(row.get("label") or _format_window_label(row.get("windowDurationMins"))),
                "usedPercent": round(used_f, 1),
                "remainingPercent": round(max(0.0, 100.0 - used_f), 1),
                "windowDurationMins": row.get("windowDurationMins"),
                "resetsAt": int(r_at) if isinstance(r_at, (int, float)) else None,
            })
        if windows:
            return {
                "agent": "Claude Code",
                "plan": plan,
                "status": "ok",
                "windows": windows,
                "fetchedAt": int(best_snap["fetchedAt"]),
            }

    # 2. Try Anthropic OAuth usage API when a live OAuth accessToken is available
    tok = oa.get("accessToken")
    if isinstance(tok, str) and tok.strip():
        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(
                    "https://api.anthropic.com/api/oauth/usage",
                    headers={"Authorization": "Bearer " + tok.strip(), "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1"},
                    timeout=aiohttp.ClientTimeout(total=5),
                ) as r:
                    if r.status == 200:
                        data = await r.json()
                        windows = []
                        for k, lbl, mins in (
                            ("five_hour", "5 小时", 300),
                            ("seven_day", "7 天", 10080),
                            ("seven_day_sonnet", "7 天 · Sonnet", 10080),
                            ("seven_day_opus", "7 天 · Opus", 10080),
                        ):
                            row = data.get(k) or {}
                            u = row.get("utilization")
                            if isinstance(u, (int, float)):
                                uf = max(0.0, min(100.0, float(u)))
                                windows.append({
                                    "label": lbl,
                                    "usedPercent": round(uf, 1),
                                    "remainingPercent": round(max(0.0, 100.0 - uf), 1),
                                    "windowDurationMins": mins,
                                    "resetsAt": _parse_iso_ts(row.get("resets_at")),
                                })
                        if windows:
                            return {"agent": "Claude Code", "plan": plan, "status": "ok", "windows": windows, "fetchedAt": now}
        except Exception:
            pass

    return {
        "agent": "Claude Code",
        "plan": plan,
        "status": "pending",
        "windows": [],
        "note": "下次运行 Claude Code 对话后自动同步 5 小时 / 7 天余量",
        "fetchedAt": now,
    }

async def collect_quotas(reuse_http=False, force_refresh=False):
    c_q, a_q, cl_q = await asyncio.gather(
        _collect_codex_quota(force_refresh=force_refresh),
        _collect_antigravity_quota(reuse_http=reuse_http),
        _collect_claude_quota(),
    )
    items = [x for x in (c_q, a_q, cl_q) if x is not None]
    return {"fetchedAt": int(time.time()), "items": items}


async def dispatch(req, reuse_http=False):
    if req.get("op") == "ping":
        return {"ok": True, "pong": True, "ts": int(time.time() * 1000)}
    if req.get("op") == "quotas":
        return await collect_quotas(reuse_http=reuse_http, force_refresh=bool(req.get("forceRefresh")))
    if req.get("op") == "batchStatus":
        # Fast multi-session status + pending-question check over one persistent connection.
        items = req.get("sessions") or []
        agy_items = [x for x in items[:30] if x.get("agent") == "Antigravity"]
        agy_map = await antigravity_batch_status(agy_items, reuse_http=reuse_http) if agy_items else None
        async def one(item):
            if agy_map is not None and item["agent"] == "Antigravity" and item["id"] in agy_map:
                return agy_map[item["id"]]
            try:
                r = await asyncio.wait_for(dispatch({"op": "status", "agent": item["agent"], "id": item["id"]}, reuse_http=reuse_http), 6)
                pq = None
                pqs = r.get("pendingQuestions")
                if isinstance(pqs, list) and pqs:
                    first = pqs[0]
                    q0 = (first.get("questions") or [{}])[0]
                    if first.get("callId") and q0.get("question"):
                        pq = {"callId": str(first["callId"]), "question": str(q0["question"])[:240]}
                elif item["agent"] == "Codex":
                    pq = codex_pending_question(item["id"])
                out = {"agent": item["agent"], "id": item["id"], "connected": bool(r.get("connected")), "running": bool(r.get("running"))}
                if pq: out["pendingQuestion"] = pq
                return out
            except Exception:
                return {"agent": item["agent"], "id": item["id"], "connected": False, "running": False}
        results = await asyncio.gather(*(one(x) for x in items[:30]))
        return {"statuses": list(results)}
    if req.get("op") in ("send", "steer", "queue", "create") and req.get("files"):
        materialize_uploaded_files(req)
    if req.get("op") == "create":
        req["project"] = project_directory(req.get("project"))
        if req["agent"] == "Codex":
            result = await stdio_codex(req) if req.get("localDesktop") else await codex(req)
        elif req["agent"] == "DeepSeek Harness": result = await deepseek(req, reuse_http=reuse_http)
        elif req["agent"] == "Antigravity": result = await antigravity(req, reuse_http=reuse_http)
        elif req["agent"] == "Claude Code": result = await new_cli_session(req)
        else: raise NativeError("未知 Agent")
        return dict(result, project=req["project"])
    if req.get("op") not in ("status","send","steer","queue","info","attachment","interrupt","rename","updateQueue","answerQuestion"):raise NativeError("未知操作")
    if req["op"]=="rename":
        title=req.get("title")
        if not isinstance(title,str) or not title.strip() or len(title)>200: raise NativeError("请输入 200 字以内的标题")
        req["title"]=title.strip()
    if req["op"] in ("send","steer","queue") and not req.get("images") and not req.get("files") and not req.get("text","").strip():raise NativeError("请输入消息、图片或文件")
    if req["op"]=="steer" and req.get("options"): raise NativeError("当前轮不能修改模型设置")
    if req["op"]=="attachment" and req["agent"]!="DeepSeek Harness": raise NativeError("此来源没有原生附件读取接口")
    if req["op"]=="updateQueue":
        if req["agent"]=="DeepSeek Harness": return await deepseek(req, reuse_http=reuse_http)
        if req["agent"]=="Antigravity": return await antigravity(req, reuse_http=reuse_http)
        raise NativeError("此 Agent 不支持排队消息操作")
    if req["op"]=="queue":
        if req["agent"]!="Codex":raise NativeError("仅 Codex 支持此队列")
        return await stdio_codex(req)
    if req["agent"]=="Codex":return await codex(req)
    if req["agent"]=="DeepSeek Harness":return await deepseek(req, reuse_http=reuse_http)
    if req["agent"]=="Antigravity":return await antigravity(req, reuse_http=reuse_http)
    if req["agent"]=="Claude Code" and req["op"] in ("status","send","steer","interrupt"): return await cli_session(req)
    return {"connected":False,"running":False,"detail":"当前只支持历史阅读"}

def _extract_stream_snapshot(stream_val):
    """Extract accumulated text and reasoning from a DSH AssistantStreamAccumulator snapshot."""
    text_parts, reason_parts = [], []
    if not isinstance(stream_val, dict):
        return "", ""
    attempt = stream_val.get("activeAttempt")
    if not isinstance(attempt, dict):
        return "", ""
    stream = attempt.get("stream")
    records = stream.get("records") if isinstance(stream, dict) else (stream if isinstance(stream, list) else [])
    for rec in (records or []):
        if not isinstance(rec, dict):
            continue
        rtype = rec.get("type")
        if rtype == "text-chunks":
            for c in (rec.get("chunks") or []):
                if isinstance(c, str): text_parts.append(c)
                elif isinstance(c, dict) and isinstance(c.get("text"), str): text_parts.append(c["text"])
        elif rtype == "reasoning-chunks":
            for c in (rec.get("chunks") or []):
                if isinstance(c, str): reason_parts.append(c)
                elif isinstance(c, dict) and isinstance(c.get("text"), str): reason_parts.append(c["text"])
        elif rtype == "text-delta" and isinstance(rec.get("text"), str):
            text_parts.append(rec["text"])
        elif rtype == "reasoning-delta" and isinstance(rec.get("text"), str):
            reason_parts.append(rec["text"])
    return "".join(text_parts), "".join(reason_parts)

async def follow_dsh_stream(sid, emit):
    """Subscribe directly to DSH /api/remote.mux `session/follow` for real-time token-by-token streaming."""
    session = await get_dsh_http()
    for origin, launch_token in dsh_servers():
        cookies = _DSH_COOKIES.get(origin)
        if not cookies:
            async with session.get(origin + "/connect", params={"token": launch_token}, allow_redirects=False) as r:
                if r.status != 302 or not r.cookies: continue
                cookies = {name: m.value for name, m in r.cookies.items()}
                _DSH_COOKIES[origin] = cookies
        cookie_hdr = "; ".join(f"{k}={v}" for k, v in cookies.items())
        ws_url = origin.replace("http://", "ws://", 1) + "/api/remote.mux"
        try:
            async with session.ws_connect(ws_url, headers={"Cookie": cookie_hdr}, heartbeat=20) as ws:
                stream_id = str(uuid.uuid4())
                await ws.send_json({
                    "type": "open", "streamId": stream_id, "endpoint": "session/follow",
                    "payload": {"args": {"request": {
                        "address": {"kind": "session", "sessionId": sid},
                        "assistantStream": True,
                        "maxMessages": 1
                    }}}
                })
                text, reasoning, active = "", "", False
                last_sent = 0.0
                dirty = False
                last_emitted = None

                def flush(force=False):
                    nonlocal last_sent, dirty, last_emitted
                    now = time.monotonic()
                    if not force and (not dirty or now - last_sent < 0.080):
                        return
                    dirty = False
                    snap = (text, reasoning, active)
                    if snap == last_emitted:
                        return
                    last_emitted = snap
                    last_sent = now
                    emit({"event": "delta", "agent": "DeepSeek Harness", "id": sid,
                          "text": text, "reasoning": reasoning, "active": active})

                try:
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                break
                            continue
                        try: data = json.loads(msg.data)
                        except Exception: continue
                        if data.get("streamId") != stream_id: continue
                        mtype = data.get("type")
                        if mtype in ("error", "end"):
                            break
                        if mtype != "item": continue
                        val = data.get("value")
                        if not isinstance(val, dict): continue
                        vtype = val.get("type")
                        if vtype == "snapshot":
                            t, r = _extract_stream_snapshot(val.get("assistantStream"))
                            has_attempt = isinstance((val.get("assistantStream") or {}).get("activeAttempt"), dict)
                            text, reasoning, active = (t, r, True) if has_attempt else ("", "", False)
                            dirty = True
                            flush(force=True)
                        elif vtype == "assistant-stream":
                            frame = val.get("frame") or {}
                            ftype = frame.get("type")
                            if ftype == "start":
                                text, reasoning, active = "", "", True
                                dirty = True
                                flush(force=True)
                            elif ftype == "chunk":
                                chunk = frame.get("chunk") or {}
                                ctype = chunk.get("type")
                                piece = chunk.get("text")
                                if isinstance(piece, str):
                                    if ctype == "text-delta":
                                        text += piece; active = True; dirty = True
                                    elif ctype == "reasoning-delta":
                                        reasoning += piece; active = True; dirty = True
                                flush(force=False)
                            elif ftype in ("end", "abort", "error"):
                                active = False; text = ""; reasoning = ""
                                dirty = True
                                flush(force=True)
                        elif vtype == "event":
                            entry = val.get("entry") or val
                            if isinstance(entry, dict) and entry.get("type") in ("assistant/message", "message/assistant", "turn/end", "attempt/end"):
                                if active or text or reasoning:
                                    active = False; text = ""; reasoning = ""; dirty = True; flush(force=True)
                finally:
                    if active or text or reasoning:
                        active = False; text = ""; reasoning = ""; dirty = True; flush(force=True)
                    try: await ws.send_json({"type": "cancel", "streamId": stream_id})
                    except Exception: pass
                return
        except asyncio.CancelledError:
            raise
        except Exception:
            continue

async def follow_codex_stream(sid, emit):
    """Subscribe to Codex app-server-control.sock WebSocket for real-time token-by-token streaming."""
    home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
    socket = (home/"app-server-control/app-server-control.sock").resolve()
    if not socket.exists():
        if not await ensure_codex_daemon():
            return
        socket = (home/"app-server-control/app-server-control.sock").resolve()
        if not socket.exists():
            return
    try:
        async with aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(socket))) as session:
            async with session.ws_connect("http://localhost/", max_msg_size=1024*1024*1024, heartbeat=20) as ws:
                await ws.send_json({"id": 1, "method": "initialize",
                                    "params": {"clientInfo": {"name": "onecode-stream", "version": "0.6.0"},
                                               "capabilities": {"experimentalApi": True}}})
                # Wait briefly for initialize reply
                async for msg in ws:
                    if msg.type != aiohttp.WSMsgType.TEXT: break
                    d = json.loads(msg.data)
                    if d.get("id") == 1: break
                await ws.send_json({"method": "initialized"})
                text, reasoning, active = "", "", False
                last_sent = 0.0
                dirty = False
                last_emitted = None

                def flush(force=False):
                    nonlocal last_sent, dirty, last_emitted
                    now = time.monotonic()
                    if not force and (not dirty or now - last_sent < 0.080):
                        return
                    dirty = False
                    snap = (text, reasoning, active)
                    if snap == last_emitted:
                        return
                    last_emitted = snap
                    last_sent = now
                    emit({"event": "delta", "agent": "Codex", "id": sid,
                          "text": text, "reasoning": reasoning, "active": active})

                async for msg in ws:
                    if msg.type != aiohttp.WSMsgType.TEXT:
                        if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
                        continue
                    try: d = json.loads(msg.data)
                    except Exception: continue
                    method = d.get("method")
                    if not method: continue
                    params = d.get("params") or {}
                    tid = params.get("threadId") or (params.get("thread") or {}).get("id")
                    if tid and tid != sid: continue
                    if method == "turn/started":
                        text, reasoning, active = "", "", True; dirty = True; flush(force=True)
                    elif method == "item/agentMessage/delta":
                        piece = params.get("delta")
                        if isinstance(piece, str):
                            text += piece; active = True; dirty = True; flush(force=False)
                    elif method in ("item/reasoning/summaryTextDelta", "item/reasoning/textDelta"):
                        piece = params.get("delta")
                        if isinstance(piece, str):
                            reasoning += piece; active = True; dirty = True; flush(force=False)
                    elif method in ("turn/completed", "turn/cancelled"):
                        active = False; text = ""; reasoning = ""; dirty = True; flush(force=True)
    except asyncio.CancelledError:
        raise
    except Exception:
        pass

async def daemon_loop():
    """Persistent NDJSON multiplexer: keeps aiohttp & DSH cookies warm, runs RPCs concurrently, exits cleanly on stdin EOF."""
    import sys
    loop = asyncio.get_running_loop()
    stream_tasks = {} # "agent/id" -> Task
    tasks = set()
    fatal_pipe = False
    last_activity = time.monotonic()

    def stop_stream(key):
        t = stream_tasks.pop(key, None)
        if t and not t.done(): t.cancel()

    def send(obj):
        nonlocal fatal_pipe
        if fatal_pipe:
            return
        try:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except (BrokenPipeError, OSError):
            fatal_pipe = True
            for k in list(stream_tasks): stop_stream(k)
            for t in list(tasks): t.cancel()
            os._exit(0)

    async def handle_msg(msg):
        rid = msg.get("id")
        req = msg.get("req") or {}
        op = req.get("op")
        if op == "ping":
            send({"id": rid, "ok": True, "value": {"ok": True, "pong": True, "ts": int(time.time() * 1000)}})
            return
        if op == "subscribeStream":
            agent, sid = req.get("agent", ""), req.get("id", "")
            key = agent + "/" + sid
            stop_stream(key)
            if agent == "DeepSeek Harness" and sid:
                async def runner():
                    try:
                        await follow_dsh_stream(sid, send)
                    except asyncio.CancelledError:
                        pass
                stream_tasks[key] = asyncio.create_task(runner())
            elif agent == "Codex" and sid:
                async def runner_codex():
                    try:
                        await follow_codex_stream(sid, send)
                    except asyncio.CancelledError:
                        pass
                stream_tasks[key] = asyncio.create_task(runner_codex())
            send({"id": rid, "ok": True, "value": {"subscribed": True}})
            return
        if op == "unsubscribeStream":
            key = req.get("agent", "") + "/" + req.get("id", "")
            stop_stream(key)
            send({"id": rid, "ok": True, "value": {"unsubscribed": True}})
            return
        limit = 180 if op == "create" else (60 if req.get("images") or req.get("files") else 30)
        try:
            val = await asyncio.wait_for(dispatch(req, reuse_http=True), limit)
            send({"id": rid, "ok": True, "value": val})
        except NativeError as exc:
            send({"id": rid, "ok": False, "error": str(exc)})
        except asyncio.TimeoutError:
            send({"id": rid, "ok": False, "error": "未在时限内收到原生确认，请先查看最近会话再决定是否重试"})
        except (UnicodeError, PermissionError, FileNotFoundError) as exc:
            send({"id": rid, "ok": False, "error": "原生服务出错（%s：%s）" % (type(exc).__name__, str(exc)[:160])})
        except (OSError, aiohttp.ClientError, ValueError, KeyError) as exc:
            send({"id": rid, "ok": False, "error": "原生服务连接失败（%s）；请核对主机与运行版本。" % type(exc).__name__})
        except Exception as exc:
            send({"id": rid, "ok": False, "error": str(exc)[:240]})

    watchdog_task = None
    try:
        hb_sec = float(os.environ.get("ONECODE_HEARTBEAT_TIMEOUT_SEC", "0") or 0)
    except ValueError:
        hb_sec = 0.0
    if hb_sec > 0:
        async def _heartbeat_watchdog():
            check_interval = min(5.0, max(0.1, hb_sec / 4.0))
            while True:
                await asyncio.sleep(check_interval)
                if time.monotonic() - last_activity >= hb_sec:
                    for k in list(stream_tasks): stop_stream(k)
                    for t in list(tasks): t.cancel()
                    try:
                        if _DSH_SESSION is not None and not _DSH_SESSION.closed:
                            await asyncio.wait_for(_DSH_SESSION.close(), timeout=1.0)
                    except Exception:
                        pass
                    os._exit(0)
        watchdog_task = asyncio.create_task(_heartbeat_watchdog())

    send({"ready": True})
    try:
        while True:
            raw = await loop.run_in_executor(None, sys.stdin.buffer.readline)
            if not raw: break
            last_activity = time.monotonic()
            line = raw.decode("utf-8", errors="replace").strip()
            if not line: continue
            try: msg = json.loads(line)
            except Exception: continue
            t = asyncio.create_task(handle_msg(msg))
            tasks.add(t)
            t.add_done_callback(tasks.discard)
    finally:
        if watchdog_task is not None and not watchdog_task.done():
            watchdog_task.cancel()
        for k in list(stream_tasks): stop_stream(k)
        for t in list(tasks): t.cancel()
        if _DSH_SESSION is not None and not _DSH_SESSION.closed:
            await _DSH_SESSION.close()

if __name__=="__main__":
    import sys
    if "--daemon" in sys.argv or os.environ.get("ONECODE_DAEMON") == "1":
        asyncio.run(daemon_loop())
    else:
        try:
            request=json.loads(sys.stdin.buffer.read())
            print(json.dumps(asyncio.run(asyncio.wait_for(dispatch(request), 180 if request.get("op")=="create" else (60 if request.get("images") or request.get("files") else 25)))))
        except NativeError as exc:sys.exit(str(exc))
        except asyncio.TimeoutError:sys.exit("未在时限内收到原生确认，请先查看最近会话再决定是否重试")
        except (UnicodeError,PermissionError,FileNotFoundError) as exc:
            sys.exit("原生服务出错（%s：%s）"%(type(exc).__name__,str(exc)[:160]))
        except (OSError,aiohttp.ClientError,ValueError,KeyError) as exc:
            # aiohttp exceptions can contain a URL issued for pairing.
            sys.exit("原生服务连接失败（%s）；请核对主机与运行版本。"%type(exc).__name__)
