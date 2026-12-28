"""H20 outbound client. The phone and owner share the content key."""
import argparse
import asyncio
import base64
import fcntl
import json
import logging
import os
import re
import sqlite3
import sys
import zlib
import time
from pathlib import Path
import aiohttp
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ENGINE = Path(__file__).resolve().parents[1]/"Sources/HarnessDesk/Resources"
# Files whose replacement makes the running host restart itself (see Host.watch_code).
CODE = [Path(__file__).resolve()] + [ENGINE/name for name in ("host.mjs","live.py","hdesk.py","claude_meter.py","rthprice.py")]
sys.path.insert(0, str(ENGINE))
from hdesk import query
from live import dispatch

AGENTS = {"Codex","DeepSeek Harness","Claude Code","Antigravity"}
RID = re.compile(r"[0-9a-f]{32}\Z")


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def decode(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def encrypt(key, direction, rid, value, deflate=False):
    nonce = os.urandom(12)
    plaintext = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    if deflate and len(plaintext) > 2048:
        # Clients that sent "zip" get raw DEFLATE behind a NUL marker (JSON never starts with NUL);
        # transcripts shrink several times, which matters on slow relay links.
        packer = zlib.compressobj(6, zlib.DEFLATED, -15)
        plaintext = b"\0" + packer.compress(plaintext) + packer.flush()
    cipher = AESGCM(key).encrypt(nonce, plaintext, (direction+"."+rid).encode())
    return {"id":rid, "box":encode(nonce+cipher)}


def decrypt(key, direction, packet):
    raw = decode(packet["box"])
    return json.loads(AESGCM(key).decrypt(raw[:12], raw[12:], (direction+"."+packet["id"]).encode()))


class Host:
    def __init__(self, config, state):
        self.config = config
        self.key = decode(config["key"])
        self.db = sqlite3.connect(state/"commands.sqlite3")
        self.db.execute("CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, ts INTEGER NOT NULL)")
        # Created once the loop is running: a semaphore built at import time binds
        # to another loop and then blocks every request that has to wait for a slot.
        self.slots = None
        self.slots_loop = None
        self.writing = set()
        self.running, self.running_time, self.running_task = set(), 0.0, None
        self.pending_questions = {}
        self.index = None
        self.index_time = 0

    def register_write(self,rid):
        try:
            with self.db:
                self.db.execute("DELETE FROM commands WHERE ts<?",(int(time.time())-86400,))
                self.db.execute("INSERT INTO commands VALUES (?,?)",(rid,int(time.time())))
        except sqlite3.IntegrityError:
            raise ValueError("已处理过该指令，请核对会话")

    async def refresh_running(self, sessions):
        try:
            marked, pqs = await self.mark_running(sessions)
            self.running = {s["agent"]+"/"+s["id"] for s in marked if s.get("running")}
            self.pending_questions = pqs
            self.running_time = time.monotonic()
        finally:
            self.running_task = None

    async def mark_running(self, sessions):
        """Which of the recently active conversations are replying right now or waiting for a question answer."""
        now = time.time() * 1000
        recent = [s for s in sessions if s["agent"] in ("Codex","DeepSeek Harness") and now - s.get("updated",0) < 25*60_000][:12]
        async def probe(s):
            try:
                state = await asyncio.wait_for(dispatch({"op":"status","agent":s["agent"],"id":s["id"]}), 4)
                key = s["agent"]+"/"+s["id"]
                pq = None
                pqs = state.get("pendingQuestions")
                if isinstance(pqs, list) and pqs:
                    first = pqs[0]
                    q0 = (first.get("questions") or [{}])[0]
                    if first.get("callId") and q0.get("question"):
                        pq = {"callId": str(first["callId"]), "question": str(q0["question"])[:240]}
                return key, bool(state.get("running")), pq
            except Exception:
                return s["agent"]+"/"+s["id"], False, None
        rows = await asyncio.gather(*(probe(s) for s in recent))
        running = {k for k, r, _ in rows if r}
        pqs = {k: pq for k, _, pq in rows if pq}
        return [dict(s, running=True) if s["agent"]+"/"+s["id"] in running else s for s in sessions], pqs

    async def run(self, rid, data):
        if abs(time.time()-int(data["ts"])) > 90:
            raise ValueError("请求已过期，请检查设备时间")
        if data.get("target","default") != self.config.get("target","default"):
            raise ValueError("请求不属于这台主机")
        op = data.get("op")
        if op == "list":
            if self.index is None or time.monotonic()-self.index_time>12:
                result = await asyncio.to_thread(query, "local", {"op":"list"})
                self.index = [s for s in result["sessions"] if s["agent"] in AGENTS]
                self.index_time = time.monotonic()
            # Running states come from a background check, so the list itself never waits for them.
            if time.monotonic() - self.running_time > 6 and not self.running_task:
                self.running_task = asyncio.create_task(self.refresh_running(self.index))
            if self.running_time == 0 and self.running_task:
                # The very first list waits briefly, so a phone's first screen already shows what is replying.
                try: await asyncio.wait_for(asyncio.shield(self.running_task), 2.5)
                except (asyncio.TimeoutError, Exception): pass
            out_sessions = []
            for s in self.index:
                k = s["agent"]+"/"+s["id"]
                extra = {}
                if k in self.running: extra["running"] = True
                if k in self.pending_questions: extra["pendingQuestion"] = self.pending_questions[k]
                out_sessions.append(dict(s, **extra) if extra else s)
            return {"host":self.config["name"], "sessions":out_sessions}
        if op=="folders":
            return await asyncio.to_thread(query,"local",{"op":"folders","path":data.get("project") or "~"})
        if op=="searchAll":
            q = str(data.get("query") or "").strip()
            if not q: return {"hits": [], "scanned": 0}
            return await asyncio.to_thread(query, "local", {"op": "searchAll", "query": q})
        if op=="readFile":
            req_f = {"op": "readFile", "path": str(data.get("path") or "")}
            if data.get("root"): req_f["root"] = str(data["root"])
            return await asyncio.to_thread(query, "local", req_f)
        if op=="fileBytes":
            req_f = {"op": "fileBytes", "path": str(data.get("path") or ""), "maxBytes": 8 * 1024 * 1024}
            if data.get("root"): req_f["root"] = str(data["root"])
            return await asyncio.to_thread(query, "local", req_f)
        if op=="changes":
            req_c = {"op": "changes", "path": str(data.get("path") or ""), "scope": str(data.get("scope") or "working")}
            if data.get("base"): req_c["base"] = str(data["base"])
            if data.get("file"): req_c["file"] = str(data["file"])
            if isinstance(data.get("context"), int): req_c["context"] = data["context"]
            return await asyncio.to_thread(query, "local", req_c)
        if op=="quotas":
            return await asyncio.wait_for(dispatch({"op":"quotas"}, reuse_http=True), 15)
        if op=="team":
            action = str(data.get("action") or "list")
            if action not in ("ensure", "list", "create", "addMember", "updateMember", "updateConfig", "removeMember", "pause", "resume", "extend", "extendNodes", "rename", "delete", "webhooks"):
                raise ValueError("未知团队操作")
            import orch as orch_mod
            return await asyncio.to_thread(
                orch_mod.admin_cli_call,
                action,
                data.get("payload") or {},
                self.config["name"],
                orch_mod.DEFAULT_PORT,
            )
        if op=="create":
            agent=data.get("agent")
            if agent not in AGENTS: raise ValueError("请选择 Agent")
            self.register_write(rid)
            req_create=dict(op=op,agent=agent,project=data.get("project"),
                text=data.get("text") or "",localDesktop=sys.platform=="darwin")
            if isinstance(data.get("images"), list) and data["images"]:
                req_create["images"] = data["images"]
            if isinstance(data.get("files"), list) and data["files"]:
                req_create["files"] = data["files"]
            if isinstance(data.get("options"), dict) and data["options"]:
                req_create["options"] = data["options"]
            result=await asyncio.wait_for(dispatch(req_create),180)
            self.index=None
            return result
        agent, sid = data.get("agent"), data.get("id")
        if agent not in AGENTS or not isinstance(sid,str) or len(sid)>180 or not sid:
            raise ValueError("会话无效")
        request = {"op":op,"agent":agent,"id":sid}
        if op == "history":
            before = data.get("before")
            if isinstance(before,int) and before>=0:
                request["before"] = before
            after=data.get("after")
            if isinstance(after,str) and re.fullmatch(r"[a-f0-9]{64}",after): request["after"]=after
            request["limit"] = 120
            return await asyncio.to_thread(query, "local", request)
        if op=="image":
            return await asyncio.to_thread(query,"local",dict(request,index=data.get("index"),part=data.get("part")))
        if op=="attachment":
            request["attachmentId"]=data.get("attachmentId")
            return await asyncio.wait_for(dispatch(request),25)
        if op=="info":
            if agent == "Claude Code":
                return await asyncio.to_thread(query,"local",dict(op="quota",agent=agent))
            request["localDesktop"]=sys.platform=="darwin"
            return await asyncio.wait_for(dispatch(request),30)
        cli = agent == "Claude Code" and op in ("status","send","interrupt")
        if not cli and agent not in ("Codex","DeepSeek Harness","Antigravity"):
            if op=="status": return {"connected":False,"running":False,"detail":"仅查看历史"}
            raise ValueError("这条会话仅支持阅读")
        if op == "status":
            return await asyncio.wait_for(dispatch(request), 25)
        if op == "interrupt":
            return await asyncio.wait_for(dispatch(request), 25)
        if op == "updateQueue":
            request["itemId"] = data.get("itemId")
            request["queueAction"] = data.get("queueAction")
            request["text"] = data.get("text") or ""
            return await asyncio.wait_for(dispatch(request), 25)
        if op == "answerQuestion":
            self.register_write(rid)
            request["callId"] = data.get("callId") or ""
            request["toolName"] = data.get("toolName") or ""
            request["answers"] = data.get("answers") or []
            if data.get("expectedTurnId"):
                request["expectedTurnId"] = data.get("expectedTurnId")
            return await asyncio.wait_for(dispatch(request), 30)
        if op == "rename":
            request["title"]=data.get("text")
            self.index=None
            return await asyncio.wait_for(dispatch(request), 25)
        if op not in ("send","steer"):
            raise ValueError("未知操作")
        text = data.get("text")
        images=data.get("images",[])
        files=data.get("files",[])
        if not isinstance(text,str) or (not text.strip() and not images and not files) or len(text.encode())>60000:
            raise ValueError("请输入 60 KB 以内的消息")
        request.update(text=text,images=images,options=data.get("options"))
        if files:
            request["files"] = files
        if op=="steer" and agent=="Codex":
            if not isinstance(data.get("expectedTurnId"),str) or not data["expectedTurnId"]:
                raise ValueError("请刷新活动轮次")
            request["expectedTurnId"] = data["expectedTurnId"]
        target = (agent,sid)
        if target in self.writing:
            raise ValueError("当前会话正在处理另一条指令")
        self.register_write(rid)
        self.writing.add(target)
        try:
            return await asyncio.wait_for(dispatch(request), 60 if (images or files) else 30)
        finally:
            self.writing.discard(target)

    def limiter(self):
        """Concurrency limit for the loop currently serving the relay."""
        loop = asyncio.get_running_loop()
        if self.slots is None or self.slots_loop is not loop:
            self.slots = asyncio.Semaphore(3)
            self.slots_loop = loop
        return self.slots

    async def reply(self, socket, packet):
        rid = packet.get("id")
        if not isinstance(rid,str) or not RID.fullmatch(rid):
            return
        try:
            request = decrypt(self.key,"request",packet)
        except Exception:
            return
        async with self.limiter():
            try:
                result = {"ok":True, "value":await self.run(rid,request)}
            except (ValueError, RuntimeError) as e:
                result = {"ok":False, "error":str(e)[:250]}
            except Exception as e:
                result = {"ok":False, "error":"原生服务未完成请求（"+type(e).__name__+"），请核对会话"}
            if not socket.closed:
                await socket.send_json(encrypt(self.key,"response",rid,result,deflate=request.get("zip")==1))

    async def watch_code(self):
        """Restart in place when this script or the engine it serves is replaced, so a
        deployment only has to copy files (OneCode does that when it starts)."""
        def stamp():
            return [f.stat().st_mtime_ns if f.exists() else 0 for f in CODE]
        seen = stamp()
        while True:
            await asyncio.sleep(15)
            if stamp() == seen:
                continue
            await asyncio.sleep(3)               # let a multi-file copy finish
            while self.writing:
                await asyncio.sleep(1)
            logging.info("code updated, restarting")
            logging.shutdown()
            os.execv(sys.executable, [sys.executable, *sys.argv])

    async def listen(self):
        config = self.config
        delay = 1
        asyncio.create_task(self.watch_code())
        while True:
            tasks = set()
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None,sock_connect=12)) as session:
                    async with session.ws_connect(config["relay"]+"/host", params={"target":config.get("target","default")}, headers={"Authorization":"Bearer "+config["hostToken"]},
                                                  proxy=config.get("proxy"),heartbeat=20,max_msg_size=13*1024*1024,compress=0) as ws:
                        logging.info("connected")
                        delay=1
                        async for msg in ws:
                            if msg.type != aiohttp.WSMsgType.TEXT:
                                break
                            for task in [t for t in tasks if t.done()]:
                                if task.exception() is not None:
                                    logging.warning("reply failed (%s)", type(task.exception()).__name__)
                            tasks = {t for t in tasks if not t.done()}
                            if len(tasks)<20:
                                tasks.add(asyncio.create_task(self.reply(ws,json.loads(msg.data))))
            except Exception as exc:
                logging.warning("relay unavailable (%s)",type(exc).__name__)
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            await asyncio.sleep(delay)
            delay = min(30, delay*2)


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("config",type=Path)
    args=ap.parse_args()
    lock=(args.config.parent/"host.lock").open("a")
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)
    logging.basicConfig(level=logging.INFO,format="%(asctime)s %(message)s")
    asyncio.run(Host(json.loads(args.config.read_text()),args.config.parent).listen())
