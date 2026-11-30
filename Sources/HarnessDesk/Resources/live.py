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

async def queue_codex(req):
    cli = installed_mac_codex()
    if not cli:
        raise NativeError("这台主机没有可用的 Codex 队列")
    # Use the queue API over stdio. The message stays out of argv. This client
    # never resumes the thread or starts a second turn in a Desktop session.
    process = await asyncio.create_subprocess_exec(cli, "app-server", "--stdio",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=2*1024*1024)
    async def write(payload):
        process.stdin.write(json.dumps(payload).encode()+b"\n")
        await process.stdin.drain()
    async def rpc(seq, method, params):
        await write({"id":seq,"method":method,"params":params})
        while True:
            line = await process.stdout.readline()
            if not line: raise NativeError("Codex 队列连接已结束，请在原生会话里核对队列")
            reply = json.loads(line)
            if reply.get("id") != seq or "method" in reply: continue
            if "error" in reply: raise NativeError("Codex 未接受排队请求，请检查会话是否仍可使用")
            return reply["result"]
    try:
        await rpc(1, "initialize", {"clientInfo":{"name":"harnessdesk","version":"0.2.1"},
            "capabilities":{"experimentalApi":True}})
        await write({"method":"initialized"})
        client_id = str(uuid.uuid4())
        result = await rpc(2, "thread/queue/add", {"threadId":req["id"],"clientUserMessageId":client_id,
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
            await rpc("initialize", {"clientInfo":{"name":"harnessdesk","version":"0.1.0"},"capabilities":{}})
            await ws.send_json({"method":"initialized"})
            loaded = set()
            cursor = None
            while True:
                page = await rpc("thread/loaded/list", {"cursor":cursor} if cursor else {})
                loaded.update(page["data"])
                cursor = page.get("nextCursor")
                if not cursor: break
            sid = req["id"]
            if sid not in loaded:
                if req["op"]=="status":
                    return await offline_status("此会话尚未在这台主机的 Codex 实时服务中打开。", probe_queue=True)
                raise NativeError("原生服务尚未加载该会话")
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
    sid=req["id"]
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
    if req["op"]=="status":return {"connected":False,"running":False,"detail":"未连接到拥有此会话的原生 DeepSeek 服务"}
    raise NativeError("未连接到拥有此会话的原生 DeepSeek 服务")

async def dispatch(req):
    if req.get("op") not in ("status","send","steer","queue"):raise NativeError("未知操作")
    if req["op"]!="status" and not req.get("text","").strip():raise NativeError("请输入文本")
    if req["op"]=="queue":
        if req["agent"]!="Codex":raise NativeError("仅 Codex 支持此队列")
        return await queue_codex(req)
    if req["agent"]=="Codex":return await codex(req)
    if req["agent"]=="DeepSeek Harness":return await deepseek(req)
    return {"connected":False,"running":False,"detail":"当前只支持历史阅读"}

if __name__=="__main__":
    import sys
    try:
        request=json.loads(sys.stdin.buffer.read())
        print(json.dumps(asyncio.run(asyncio.wait_for(dispatch(request),25))))
    except NativeError as exc:sys.exit(str(exc))
    except (OSError,asyncio.TimeoutError,aiohttp.ClientError,ValueError,KeyError) as exc:
        # aiohttp exceptions can contain a URL issued for pairing.
        sys.exit("原生服务连接失败（%s）；请核对主机与运行版本。"%type(exc).__name__)
