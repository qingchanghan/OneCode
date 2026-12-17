"""Read native session indexes locally or through an existing OpenSSH alias."""
import argparse
import base64
import concurrent.futures
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

WORKER = Path(__file__).with_name("host.mjs")

def ssh(host, *remote):
    """OpenSSH argv for an alias. Requests share one multiplexed connection so a
    conversation switch costs one round trip instead of a fresh handshake."""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_@.-]*", host):
        raise ValueError("请输入 SSH 配置中的主机别名")
    cmd = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
    if os.environ.get("ONECODE_SSH_MUX", "1") != "0":
        folder = Path.home() / ".ssh"
        try:
            folder.mkdir(mode=0o700, exist_ok=True)
            cmd += ["-o", "ControlMaster=auto", "-o", "ControlPath=" + str(folder / "onecode-%C"), "-o", "ControlPersist=180"]
        except OSError:
            pass
    return cmd + ["--", host, *remote]

PHONE_FILES = ["Sources/HarnessDesk/Resources/" + n for n in ("host.mjs", "live.py", "orch.py", "hdesk.py", "claude_meter.py", "rthprice.py")] + ["mobile/host.py"]

def sync_phone_host(host, source, known_root=None, known_args=None):
    """Bring the phone service running on an SSH host up to date with `source` (a folder laid out
    like the repository). Only changed files are sent. A service from before self-restart is
    restarted once with its own arguments."""
    import hashlib, io, tarfile
    probe = r"""set -e
line=$(ps -eo pid=,args= | grep -E '[m]obile/host[.]py' | grep -v grep | head -1)
running=true
if [ -z "$line" ]; then
  # Not running: fall back to where it was last seen, if the caller knows.
  [ -n "$KNOWN_ROOT" ] && [ -f "$KNOWN_ROOT/mobile/host.py" ] || { echo '{"running":false}'; exit 0; }
  running=false; root=$KNOWN_ROOT; cwd=$KNOWN_ROOT; args=$KNOWN_ARGS
else
  pid=$(echo $line | cut -d' ' -f1); args=$(echo $line | cut -d' ' -f2-)
  cwd=$(readlink /proc/$pid/cwd 2>/dev/null || lsof -a -p $pid -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
  script=$(printf '%s\n' $args | grep -E 'mobile/host[.]py$' | head -1)
  case "$script" in /*) ;; *) script="$cwd/$script";; esac
  root=$(cd "$(dirname "$script")/.." && pwd)
fi
printf '{"running":%s,"root":"%s","cwd":"%s","args":"%s","sums":{' "$running" "$root" "$cwd" "$(printf '%s' "$args" | sed 's/"/\\"/g')"
first=1
for f in """ + " ".join(PHONE_FILES) + r"""; do
  [ $first = 1 ] || printf ','; first=0
  if [ -f "$root/$f" ]; then printf '"%s":"%s"' "$f" "$(sha256sum "$root/$f" 2>/dev/null | cut -c1-64 || shasum -a 256 "$root/$f" | cut -c1-64)"; else printf '"%s":""' "$f"; fi
done
printf '},"watch":%s}\n' "$(grep -q watch_code "$root/mobile/host.py" && echo true || echo false)"
"""
    env = "KNOWN_ROOT=" + shlex.quote(known_root or "") + " KNOWN_ARGS=" + shlex.quote(known_args or "") + " sh -s"
    found = subprocess.run(ssh(host, "sh", "-c", shlex.quote(env)), input=probe.encode(), capture_output=True, timeout=60)
    if found.returncode:
        raise RuntimeError(found.stderr.decode(errors="replace").strip()[-400:] or "无法检查手机服务")
    state = json.loads(found.stdout)
    if not state.get("root"):
        return {"host": host, "running": False, "updated": []}
    changed = []
    for name in PHONE_FILES:
        local = Path(source) / name
        if local.is_file() and hashlib.sha256(local.read_bytes()).hexdigest() != state["sums"].get(name):
            changed.append(name)
    if not changed and state.get("running"):
        return {"host": host, "running": True, "root": state["root"], "args": state.get("args"), "updated": []}
    bundle = io.BytesIO()
    with tarfile.open(fileobj=bundle, mode="w") as tar:
        for name in changed:
            tar.add(Path(source) / name, arcname=name)
    root = state["root"]
    # Unpack beside the deployment, then move each file into place so none is ever half-written.
    install = ("set -e; root=" + shlex.quote(root) + "; tmp=$(mktemp -d \"$root/.onecode-sync.XXXXXX\"); "
               "tar -xf - -C \"$tmp\"; cd \"$tmp\"; for f in $(find . -type f); do mkdir -p \"$root/$(dirname \"$f\")\"; "
               "mv \"$f\" \"$root/$f\"; done; cd /; rm -rf \"$tmp\"")
    sent = subprocess.run(ssh(host, "sh", "-c", shlex.quote(install)), input=bundle.getvalue(), capture_output=True, timeout=120)
    if sent.returncode:
        raise RuntimeError(sent.stderr.decode(errors="replace").strip()[-400:] or "上传手机服务失败")
    restarted = False
    if not state.get("watch") or not state.get("running"):
        # Older service: stop it and start it again with the same arguments (a supervisor may beat us to it).
        # The bracket keeps pkill/pgrep from matching this very command line.
        restart = ("pkill -f '[m]obile/host[.]py' || true; sleep 2; "
                   "pgrep -f '[m]obile/host[.]py' >/dev/null || (cd " + shlex.quote(state.get("cwd") or root) + " && nohup " + state["args"] +
                   " >/dev/null 2>&1 &)")
        subprocess.run(ssh(host, "sh", "-c", shlex.quote(restart)), capture_output=True, timeout=60)
        restarted = True
    orch_reloaded = False
    orch_trigger_files = {
        "Sources/HarnessDesk/Resources/orch.py",
        "Sources/HarnessDesk/Resources/live.py",
        "Sources/HarnessDesk/Resources/host.mjs",
    }
    if any(f in orch_trigger_files for f in changed):
        reload_probe = (
            "python3 -c \"import json,os,subprocess,sys; "
            "cands=[os.path.expanduser('~/.onecode/orch/daemon.json'),"
            "os.path.expanduser('~/.local/share/onecode/orch/daemon.json'),"
            "f'/tmp/onecode-{os.getuid()}/orch/daemon.json'];\n"
            "for p in cands:\n"
            "  if not os.path.isfile(p): continue\n"
            "  try:\n"
            "    with open(p,'r',encoding='utf-8') as f: d=json.load(f)\n"
            "  except Exception: continue\n"
            "  if int(d.get('protocolVersion') or 1) < 2: continue\n"
            "  py=d.get('pythonExe') or sys.executable; sc=d.get('scriptPath') or ''\n"
            "  if not (sc and os.path.isfile(sc)): continue\n"
            "  env=dict(os.environ); env['ONECODE_ORCH_DIR']=os.path.dirname(os.path.abspath(p))\n"
            "  r=subprocess.run([py,sc,'--admin','reload','--drain-timeout','15','--host-label',str(d.get('host') or 'local'),'--port',str(int(d.get('port') or 18477))],input=b'{}',stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,timeout=30)\n"
            "  if r.returncode==0: print('RELOADED'); break\""
        )
        try:
            rr = subprocess.run(ssh(host, "sh", "-c", shlex.quote(reload_probe)), capture_output=True, timeout=40)
            orch_reloaded = rr.returncode == 0 and b"RELOADED" in (rr.stdout or b"")
        except Exception:
            orch_reloaded = False
    return {"host": host, "running": True, "root": root, "args": state.get("args"), "updated": changed, "restarted": restarted, "orchReloaded": orch_reloaded}

def query(host, request):
    encoded = base64.b64encode(json.dumps(request).encode()).decode()
    if host == "local":
        node = shutil.which("node") or next((p for p in ("/opt/homebrew/bin/node", "/usr/local/bin/node") if os.path.isfile(p)), "node")
        cmd = [node, "--no-warnings", "--input-type=module", "-", encoded]
    else:
        cmd = ssh(host, "node", "--no-warnings", "--input-type=module", "-", encoded)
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
        script = source.read_bytes()
        # Send source and request in separate stdin frames. User text never becomes shell code.
        loader = "import sys; r=sys.stdin.buffer; exec(compile(r.read(int(r.readline())), 'live.py', 'exec'))"
        import shlex
        remote = 'p=$(command -v python3.9 || command -v python3) && exec "$p" -c ' + shlex.quote(loader)
        cmd = ssh(host, remote)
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
    sub.add_parser("priceLookup").add_argument("service_id")
    searcher = sub.add_parser("search")
    searcher.add_argument("agent"); searcher.add_argument("id"); searcher.add_argument("query")
    history = sub.add_parser("history")
    history.add_argument("agent")
    history.add_argument("id")
    history.add_argument("--before",type=int)
    history.add_argument("--after",help="等待原生记录变更的版本标记")
    for name in ("priceRead","priceSave"):
        price=sub.add_parser(name)
        price.add_argument("provider"); price.add_argument("model")
    image = sub.add_parser("image")
    image.add_argument("agent"); image.add_argument("id")
    image.add_argument("index",type=int); image.add_argument("part",type=int)
    changes = sub.add_parser("changes")
    changes.add_argument("path")
    changes.add_argument("scope", choices=["working","staged","branch"])
    changes.add_argument("--base")
    changes.add_argument("--file")
    changes.add_argument("--context",type=int,choices=[3,20,10000],default=3)
    read_file = sub.add_parser("read-file")
    read_file.add_argument("path")
    read_file.add_argument("--root", default="")
    search_all = sub.add_parser("search-all")
    search_all.add_argument("query")
    folders = sub.add_parser("folders")
    folders.add_argument("path",nargs="?",default="")
    syncer = sub.add_parser("sync-phone-host")
    syncer.add_argument("source", help="与仓库目录结构相同的源目录")
    syncer.add_argument("--root", help="上次见到的部署目录（服务未运行时使用）")
    syncer.add_argument("--args", help="上次见到的启动参数")
    create = sub.add_parser("create")
    create.add_argument("agent")
    create.add_argument("project")
    for op in ("status","send","steer","queue","info","attachment","interrupt","rename","updateQueue"):
        command = sub.add_parser(op)
        command.add_argument("agent")
        command.add_argument("id")
        if op in ("send","steer"): command.add_argument("--structured",action="store_true")
        if op=="attachment": command.add_argument("attachment_id")
        if op=="updateQueue":
            command.add_argument("item_id")
            command.add_argument("queue_action")
        if op in ("steer","interrupt"):
            command.add_argument("--turn-id", help="Codex 界面所显示的活动轮次 ID")
    args = ap.parse_args()
    hosts = list(dict.fromkeys(args.host or ["local"]))
    if args.op == "priceLookup":
        from rthprice import lookup
        print(json.dumps(lookup(args.service_id),ensure_ascii=False))
        return
    if args.op == "sync-phone-host":
        if len(hosts) != 1 or hosts[0] == "local": ap.error("请指定一台 SSH 开发机")
        print(json.dumps(sync_phone_host(hosts[0], args.source, args.root, args.args), ensure_ascii=False))
        return
    if args.op == "changes":
        if len(hosts)!=1: ap.error("请选择一台开发机")
        print(json.dumps(query(hosts[0],dict(op="changes",path=args.path,scope=args.scope,base=args.base,file=args.file,context=args.context)),ensure_ascii=False))
        return
    if args.op == "read-file":
        if len(hosts)!=1: ap.error("请选择一台开发机")
        print(json.dumps(query(hosts[0],dict(op="readFile",path=args.path,root=args.root)),ensure_ascii=False))
        return
    if args.op == "search-all":
        from concurrent.futures import ThreadPoolExecutor
        def one(h):
            try:
                res = query(h, dict(op="searchAll", query=args.query))
                return [dict(hit, host=h) for hit in res.get("hits", [])], res.get("scanned", 0)
            except Exception:
                return [], 0
        hits, scanned = [], 0
        with ThreadPoolExecutor(max_workers=max(1, len(hosts))) as pool:
            for h_hits, n in pool.map(one, hosts):
                hits.extend(h_hits); scanned += n
        hits.sort(key=lambda x: x.get("updated", 0), reverse=True)
        print(json.dumps({"hits": hits[:60], "scanned": scanned}, ensure_ascii=False))
        return
    if args.op == "folders":
        if len(hosts)!=1: ap.error("浏览目录需要一台主机")
        print(json.dumps(query(hosts[0],{"op":"folders","path":args.path})))
        return
    if args.op == "create":
        if len(hosts)!=1: ap.error("新建会话需要指定一台主机")
        result = live(hosts[0],dict(op="create",agent=args.agent,project=args.project,text=sys.stdin.read(),localDesktop=False))
        print(json.dumps(result))
        return
    if args.op in ("status","send","steer","queue","attachment","info","interrupt","rename","updateQueue"):
        if len(hosts)!=1: ap.error("实时操作需要指定一台主机")
        text = sys.stdin.read() if args.op in ("send","steer","queue","rename","updateQueue") else ""
        request = dict(op=args.op, agent=args.agent, id=args.id, text=text)
        if getattr(args,"structured",False):
            payload=json.loads(text)
            request.update({k:payload[k] for k in ("text","images","options") if k in payload})
        if args.op=="info": request["localDesktop"]=hosts[0]=="local"
        if args.op=="rename": request["title"]=text
        if args.op=="attachment": request["attachmentId"]=args.attachment_id
        if args.op=="updateQueue":
            request["itemId"]=args.item_id
            request["queueAction"]=args.queue_action
        if getattr(args, "turn_id", None):
            request["expectedTurnId"] = args.turn_id
        if args.op=="info" and args.agent == "Claude Code":
            print(json.dumps(query(hosts[0],dict(op="quota",agent=args.agent)),ensure_ascii=False))
        else:
            print(json.dumps(live(hosts[0],request),ensure_ascii=False))
        return
    if args.op in ("priceRead","priceSave"):
        if len(hosts)!=1: ap.error("请选择一台机器")
        payload=dict(op=args.op,provider=args.provider,model=args.model)
        if args.op=="priceSave": payload["price"]=json.load(sys.stdin)
        print(json.dumps(query(hosts[0],payload)))
        return
    if args.op == "image":
        if len(hosts)!=1: ap.error("读取附件需要一台主机")
        print(json.dumps(query(hosts[0],dict(op="image",agent=args.agent,id=args.id,index=args.index,part=args.part))))
        return
    if args.op == "search":
        if len(hosts) != 1: ap.error("搜索会话需选择一台主机")
        print(json.dumps(query(hosts[0], {"op":"search", "agent":args.agent, "id":args.id, "query":args.query}), ensure_ascii=False))
        return
    if args.op == "history":
        if len(hosts) != 1:
            ap.error("读取会话正文时需选择一台主机")
        print(json.dumps(query(hosts[0], {"op":"history", "agent":args.agent, "id":args.id, "before":args.before,"after":args.after}), ensure_ascii=False))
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
