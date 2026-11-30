"""Provision one phone and one host. Keep the phone fragment off the relay."""
import argparse
import hashlib
import json
import os
import secrets
from pathlib import Path
from urllib.parse import urlencode

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dir",type=Path)
    parser.add_argument("--origin",required=True)
    parser.add_argument("--name",required=True)
    args=parser.parse_args()
    if not args.origin.startswith("https://"):
        parser.error("需要 HTTPS")
    os.umask(0o077)
    args.dir.mkdir(mode=0o700,parents=True,exist_ok=False)
    host, phone, key = (secrets.token_urlsafe(32) for _ in range(3))
    def write(name, data):
        (args.dir/name).write_text(json.dumps(data) if isinstance(data,dict) else data)
    write("relay.json",{role:hashlib.sha256(value.encode()).hexdigest() for role,value in (("host",host),("phone",phone))})
    write("host.json",{"name":args.name,"relay":args.origin.replace("https:","wss:",1),"hostToken":host,"key":key})
    write("phone.url",args.origin+"/#"+urlencode({"t":phone,"k":key}))
