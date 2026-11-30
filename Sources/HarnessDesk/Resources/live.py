"""Commands for an existing native owner. This worker runs on the owning host."""
import asyncio
import errno
import json
import os
from pathlib import Path
import stat
import shutil
import sys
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
        if req["op"] == "create":
            return await new_codex_thread(rpc, req["project"])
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

async def new_codex_thread(rpc, cwd):
    reply = await rpc("thread/start", {"cwd":cwd})
    sid = reply["thread"]["id"]
    try:
        await rpc("thread/name/set", {"threadId":sid, "name":Path(cwd).name + " · 新会话"})
    except NativeError:
        # The server has already allocated the thread. Never retry creation.
        pass
    return {"id":sid}

async def codex(req):
    try:
        return await connected_codex(req)
    except UnixClientConnectorError as exc:
        cause = exc.os_error.errno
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
        async with session.ws_connect("http://localhost/", max_msg_size=64*1024*1024) as ws:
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
            await rpc("initialize", {"clientInfo":{"name":"harnessdesk","version":"0.3.0"},"capabilities":{}})
            await ws.send_json({"method":"initialized"})
            if req["op"] == "create":
                result = await new_codex_thread(rpc, req["project"])
                marker = created_thread_marker(result["id"])
                try:
                    marker.parent.mkdir(mode=0o700, exist_ok=True)
                    marker.touch(mode=0o600, exist_ok=True)
                except OSError:
                    result["notice"] = "会话已创建。请在原生 Codex 中打开它后再发送。"
                return result
            loaded = set()
            cursor = None
            while True:
                page = await rpc("thread/loaded/list", {"cursor":cursor} if cursor else {})
                loaded.update(page["data"])
                cursor = page.get("nextCursor")
                if not cursor: break
            sid = req["id"]
            if sid not in loaded:
                marker = created_thread_marker(sid)
                if marker is None or not marker.is_file():
                    if req["op"] == "status":
                        return await offline_status("此会话尚未在这台主机的 Codex 实时服务中打开。", probe_queue=True)
                    raise NativeError("原生服务尚未加载该会话")
                if req["op"] == "status":
                    await rpc("thread/read", {"threadId":sid,"includeTurns":False})
                    return {"connected":True,"running":False,"detail":"发送时接入原生会话"}
                if req["op"] != "send": raise NativeError("这轮已经结束，引导未发送")
                await rpc("thread/resume", {"threadId":sid})
            thread=(await rpc("thread/read",{"threadId":sid,"includeTurns":False}))["thread"]
            running=thread.get("status",{}).get("type")=="active"
            expected = req.get("expectedTurnId")
            if running and (req["op"] == "status" or (req["op"] == "steer" and not expected)):
                thread = (await rpc("thread/read", {"threadId":sid, "includeTurns":True}))["thread"]
                expected = next((turn["id"] for turn in reversed(thread.get("turns", []))
                                 if turn.get("status") == "inProgress"), None)
            if req["op"] == "status":
                return {"connected":True, "running":running, "turn":expected}
            args={"threadId":sid,"input":[{"type":"text","text":req["text"]}]}
            if req["op"]=="steer":
                if not running: raise NativeError("这轮已经结束，引导未发送")
                if not expected:raise NativeError("没有可引导的活动轮次")
                args["expectedTurnId"]=expected
                result=await rpc("turn/steer",args)
                return {"accepted":True,"turn":result.get("turnId",expected)}
            if running:raise NativeError("当前轮正在运行，可选择引导当前轮")
            result=await rpc("turn/start",args)
            return {"accepted":True,"turn":result["turn"]["id"]}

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

async def deepseek(req):
    sid=req.get("id")
    async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar()) as session:
        for origin,launch_token in dsh_servers():
            # Use the published per-process connect flow; credentials stay on this host.
            async with session.get(origin+"/connect",params={"token":launch_token},allow_redirects=False) as r:
                if r.status!=302 or not r.cookies:continue
                cookies={name:m.value for name,m in r.cookies.items()}
            async def rpc(method,args):
                rid=str(uuid.uuid4())
                async with session.post(origin+"/api/"+method,cookies=cookies,allow_redirects=False,
                    json={"type":"client-request","rpcId":rid,"method":method,"payload":{"args":args}}) as r:
                    if r.status!=200:raise NativeError("DeepSeek 请求失败（HTTP %d）"%r.status)
                    d=await r.json()
                result=d.get("result",{})
                if d.get("rpcId")!=rid or not result.get("ok"):
                    raise NativeError("原生 DeepSeek 服务未接受 "+method)
                return result.get("value")
            if req["op"] == "create":
                result = await rpc("session/create", {"request":{"cwd":req["project"]}})
                return {"id":result["sessionId"]}
            page=await rpc("session/list",{"_request":{}})
            row=next((s for s in page.get("items",[]) if s.get("sessionId")==sid),None)
            if not row:continue
            running=bool(row.get("running"))
            if req["op"]=="status":return {"connected":True,"running":running}
            if req["op"]=="steer" and not running:raise NativeError("这轮已经结束，引导未发送")
            mode="steer" if req["op"]=="steer" else "queue"
            await rpc("session/prompt",{"request":{"sessionId":sid,"requestId":str(uuid.uuid4()),
                "mode":mode,"content":[{"type":"text","text":req["text"]}]}})
            return {"accepted":True,"mode":mode}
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

async def new_cli_session(req):
    agent, cwd, text = req["agent"], req["project"], req.get("text", "")
    if not isinstance(text,str) or not text.strip(): raise NativeError("这个 Agent 需要首条消息来创建会话")
    name = "claude" if agent == "Claude Code" else "agy"
    exe = shutil.which(name) or str(Path.home()/".local"/"bin"/name)
    if not os.access(exe, os.X_OK):
        raise NativeError("所选机器未安装可用的 " + name + " CLI")
    if agent == "Claude Code":
        sid = str(uuid.uuid4())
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

async def dispatch(req):
    if req.get("op") == "create":
        req["project"] = project_directory(req.get("project"))
        if req["agent"] == "Codex":
            result = await stdio_codex(req) if req.get("localDesktop") else await codex(req)
        elif req["agent"] == "DeepSeek Harness": result = await deepseek(req)
        elif req["agent"] in ("Claude Code","Antigravity"): result = await new_cli_session(req)
        else: raise NativeError("未知 Agent")
        return dict(result, project=req["project"])
    if req.get("op") not in ("status","send","steer","queue"):raise NativeError("未知操作")
    if req["op"]!="status" and not req.get("text","").strip():raise NativeError("请输入文本")
    if req["op"]=="queue":
        if req["agent"]!="Codex":raise NativeError("仅 Codex 支持此队列")
        return await stdio_codex(req)
    if req["agent"]=="Codex":return await codex(req)
    if req["agent"]=="DeepSeek Harness":return await deepseek(req)
    return {"connected":False,"running":False,"detail":"当前只支持历史阅读"}

if __name__=="__main__":
    import sys
    try:
        request=json.loads(sys.stdin.buffer.read())
        print(json.dumps(asyncio.run(asyncio.wait_for(dispatch(request), 180 if request.get("op")=="create" else 25))))
    except NativeError as exc:sys.exit(str(exc))
    except asyncio.TimeoutError:sys.exit("未在时限内收到原生确认，请先查看最近会话再决定是否重试")
    except (OSError,aiohttp.ClientError,ValueError,KeyError) as exc:
        # aiohttp exceptions can contain a URL issued for pairing.
        sys.exit("原生服务连接失败（%s）；请核对主机与运行版本。"%type(exc).__name__)
