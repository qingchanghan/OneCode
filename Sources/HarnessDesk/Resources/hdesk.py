"""Read native session indexes locally or through an existing OpenSSH alias."""
import argparse
import base64
import concurrent.futures
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

WORKER = Path(__file__).with_name("host.mjs")

def query(host, request):
    encoded = base64.b64encode(json.dumps(request).encode()).decode()
    if host == "local":
        node = shutil.which("node") or next((p for p in ("/opt/homebrew/bin/node", "/usr/local/bin/node") if os.path.isfile(p)), "node")
        cmd = [node, "--no-warnings", "--input-type=module", "-", encoded]
    else:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_@.-]*", host):
            raise ValueError("请输入 SSH 配置中的主机别名")
        cmd = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", host,
               "node", "--no-warnings", "--input-type=module", "-", encoded]
    result = subprocess.run(cmd, input=WORKER.read_bytes(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors="replace").strip()[-900:] or "主机请求失败")
    return json.loads(result.stdout)

def live(host, request):
    source = WORKER.with_name("live.py")
    body = json.dumps(request).encode()
    if host == "local":
        cmd = [sys.executable, str(source)]
    else:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_@.-]*", host):
            raise ValueError("无效的 SSH 别名")
        script = source.read_bytes()
        # Send source and request in separate stdin frames. User text never becomes shell code.
        loader = "import sys; r=sys.stdin.buffer; exec(compile(r.read(int(r.readline())), 'live.py', 'exec'))"
        import shlex
        remote = 'p=$(command -v python3.9 || command -v python3) && exec "$p" -c ' + shlex.quote(loader)
        cmd = ["ssh","-T","-o","BatchMode=yes","-o","ConnectTimeout=8","--",host,remote]
        body = str(len(script)).encode()+b"\n"+script+body
    r = subprocess.run(cmd,input=body,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=195 if request.get("op")=="create" else 40)
    if r.returncode:
        raise RuntimeError(r.stderr.decode(errors="replace").strip().splitlines()[-1] if r.stderr.strip() else "请求失败")
    return json.loads(r.stdout)

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", action="append", help="local 或 SSH 主机别名，可以重复")
    sub = ap.add_subparsers(dest="op", required=True)
    sub.add_parser("list")
    history = sub.add_parser("history")
    history.add_argument("agent")
    history.add_argument("id")
    history.add_argument("--before",type=int)
    folders = sub.add_parser("folders")
    folders.add_argument("path",nargs="?",default="")
    create = sub.add_parser("create")
    create.add_argument("agent")
    create.add_argument("project")
    for op in ("status","send","steer","queue"):
        command = sub.add_parser(op)
        command.add_argument("agent")
        command.add_argument("id")
        if op == "steer":
            command.add_argument("--turn-id", help="Codex 界面所显示的活动轮次 ID")
    args = ap.parse_args()
    hosts = list(dict.fromkeys(args.host or ["local"]))
    if args.op == "folders":
        if len(hosts)!=1: ap.error("浏览目录需要一台主机")
        print(json.dumps(query(hosts[0],{"op":"folders","path":args.path})))
        return
    if args.op == "create":
        if len(hosts)!=1: ap.error("新建会话需要指定一台主机")
        result = live(hosts[0],dict(op="create",agent=args.agent,project=args.project,text=sys.stdin.read(),localDesktop=hosts[0]=="local"))
        print(json.dumps(result))
        return
    if args.op in ("status","send","steer","queue"):
        if len(hosts)!=1: ap.error("实时操作需要指定一台主机")
        text = sys.stdin.read() if args.op!="status" else ""
        request = dict(op=args.op, agent=args.agent, id=args.id, text=text)
        if getattr(args, "turn_id", None):
            request["expectedTurnId"] = args.turn_id
        print(json.dumps(live(hosts[0],request),ensure_ascii=False))
        return
    if args.op == "history":
        if len(hosts) != 1:
            ap.error("读取会话正文时需选择一台主机")
        print(json.dumps(query(hosts[0], {"op":"history", "agent":args.agent, "id":args.id, "before":args.before}), ensure_ascii=False))
        return
    sessions, warnings, online = [], [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4,len(hosts))) as pool:
        jobs = {host:pool.submit(query,host,{"op":"list"}) for host in hosts}
        for host, job in jobs.items():
            try:
                reply = job.result()
                sessions.extend(dict(session,host=host) for session in reply["sessions"])
                warnings.extend(host+" · "+w for w in reply["warnings"])
                online.append(host)
            except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as e:
                warnings.append(host+" · "+str(e))
    sessions.sort(key=lambda s:s["updated"], reverse=True)
    print(json.dumps(dict(sessions=sessions, warnings=warnings, online=online), ensure_ascii=False))
    if not online:
        sys.exit(1)

if __name__=="__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
