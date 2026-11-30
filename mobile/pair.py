"""Provision relay and host credentials on a trusted workstation."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
from pathlib import Path
from urllib.parse import urlencode, urlsplit

def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

def save(path, data):
    with path.open("x") as handle:
        handle.write(json.dumps(data) if isinstance(data,dict) else data)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dir",type=Path,help="新的私有配对目录，或已有的配对目录")
    parser.add_argument("--origin",help="首次配对的 HTTPS 中转地址")
    parser.add_argument("--name",required=True)
    parser.add_argument("--add-host",metavar="ID",help="用现有手机令牌添加开发机")
    args=parser.parse_args()
    os.umask(0o077)
    if args.add_host:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}",args.add_host) or args.add_host=="default":
            parser.error("主机 ID 无效")
        with (args.dir/".pair.lock").open("a") as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            settings=args.dir/"relay.json"
            config=json.loads(settings.read_text())
            hosts=config.setdefault("hosts",{})
            if args.add_host in hosts: parser.error("主机 ID 已存在")
            owner=json.loads((args.dir/"host.json").read_text())
            host=secrets.token_urlsafe(32)
            filename=args.dir/("host-"+args.add_host+".json")
            save(filename,{"name":args.name,"target":args.add_host,"relay":owner["relay"],"hostToken":host,"key":owner["key"]})
            temporary=args.dir/(".relay-"+secrets.token_hex(12))
            try:
                hosts[args.add_host]={"name":args.name,"digest":digest(host)}
                save(temporary,config)
                os.replace(temporary,settings)
            except BaseException:
                filename.unlink(missing_ok=True)
                raise
            finally:
                temporary.unlink(missing_ok=True)
        return
    url=urlsplit(args.origin or "")
    if url.scheme!="https" or not url.hostname or url.username or url.password or url.path not in ("","/") or url.query or url.fragment:
        parser.error("需要 HTTPS 中转地址")
    args.dir.mkdir(mode=0o700,parents=True,exist_ok=False)
    host,phone,key=(secrets.token_urlsafe(32) for _ in range(3))
    save(args.dir/"relay.json",{"name":args.name,"host":digest(host),"phone":digest(phone)})
    save(args.dir/"host.json",{"name":args.name,"relay":"wss://"+url.netloc,"hostToken":host,"key":key})
    save(args.dir/"phone.url","https://"+url.netloc+"/#"+urlencode({"t":phone,"k":key}))

if __name__=="__main__":
    main()
