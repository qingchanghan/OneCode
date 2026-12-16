"""Multi-host HTTPS rendezvous. Only ciphertext and delivery metadata cross the relay."""
import argparse
import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import ssl
from pathlib import Path
from aiohttp import web, WSMsgType

ASSETS = Path(__file__).with_name("web")
PWA_ASSETS = Path(__file__).with_name("pwa")
REQUEST_ID = re.compile(r"[0-9a-f]{32}\Z")
MAX_PACKET = 13 * 1024 * 1024


@web.middleware
async def headers(request, handler):
    response = await handler(request)
    is_static_asset = request.path.endswith((".js", ".css", ".png", ".webmanifest"))
    response.headers.update({
        "Cache-Control": "public, max-age=600" if is_static_asset else "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Strict-Transport-Security": "max-age=86400",
    })
    return response


class Relay:
    def __init__(self, config):
        self.keys = config
        self.hosts = {}
        self.routes = {"default":{"digest":config["host"],"name":config.get("name","devbox")}, **config.get("hosts",{})}
        self.pending = {}

    def authorize(self, req, expected):
        value = req.headers.get("Authorization", "")
        scheme, _, token = value.partition(" ")
        digest = hashlib.sha256(token.encode()).hexdigest()
        allowed = [expected] if isinstance(expected, str) else list(expected)
        if scheme != "Bearer" or not any(hmac.compare_digest(digest, item) for item in allowed if isinstance(item, str)):
            raise web.HTTPUnauthorized()

    def phone_digests(self):
        items = []
        if isinstance(self.keys.get("phone"), str):
            items.append(self.keys["phone"])
        for extra in (self.keys.get("phones") or []):
            if isinstance(extra, str):
                items.append(extra)
        return items

    async def connect(self, req):
        target=req.query.get("target","default")
        if target not in self.routes: raise web.HTTPUnauthorized()
        self.authorize(req,self.routes[target]["digest"])
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=MAX_PACKET, compress=False)
        await ws.prepare(req)
        previous = self.hosts.get(target)
        self.hosts[target] = ws
        if previous is not None:
            await previous.close()
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    break
                packet = json.loads(msg.data)
                entry = self.pending.get(packet["id"])
                if entry and entry[0] is ws and not entry[1].done():
                    entry[1].set_result(packet)
        finally:
            if self.hosts.get(target) is ws:
                del self.hosts[target]
            for socket, fut in list(self.pending.values()):
                if socket is ws and not fut.done():
                    fut.cancel()
        return ws

    async def machines(self,req):
        self.authorize(req,self.phone_digests())
        return web.json_response({"hosts":[{"id":k,"name":v.get("name",k),"online":k in self.hosts}
            for k,v in self.routes.items()]})

    async def exchange(self, req):
        self.authorize(req, self.phone_digests())
        ws = self.hosts.get(req.query.get("target","default"))
        if ws is None or ws.closed:
            raise web.HTTPServiceUnavailable(text="开发机离线")
        data = await req.json()
        rid = data.get("id") if isinstance(data, dict) else None
        if not isinstance(rid, str) or not REQUEST_ID.fullmatch(rid) or not isinstance(data.get("box"), str):
            raise web.HTTPBadRequest()
        if rid in self.pending or len(self.pending) >= 20:
            raise web.HTTPTooManyRequests()
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = (ws, fut)
        try:
            await ws.send_json(data)
            result = await asyncio.wait_for(fut, timeout=195)
            return web.json_response(result)
        except (asyncio.TimeoutError, asyncio.CancelledError, ConnectionError):
            raise web.HTTPBadGateway(text="连接中断，请核对会话记录")
        finally:
            self.pending.pop(rid, None)


def make_app(config):
    relay = Relay(config)
    app = web.Application(client_max_size=MAX_PACKET, middlewares=[headers])
    app.router.add_get("/hosts", relay.machines)
    app.router.add_get("/host", relay.connect)
    app.router.add_post("/rpc", relay.exchange)
    async def static(req):
        name = req.match_info.get("name") or "index.html"
        if name == "mark.svg":
            raise web.HTTPFound("/onecode-192.png")
        if name == "apple-touch-icon.png":
            name = "onecode-192.png"
        use_pwa = (PWA_ASSETS / "index.html").is_file()
        allowed_pwa = {"index.html", "mobile.js", "mobile.css", "manifest.webmanifest", "onecode-192.png", "onecode-512.png"}
        allowed_web = {"index.html", "app.js", "transport.mjs", "conversation.mjs", "markdown.mjs", "style.css", "manifest.webmanifest", "onecode-192.png", "onecode-512.png", "agent-marks.png"}
        target = None
        if use_pwa and name in allowed_pwa and (PWA_ASSETS / name).is_file():
            target = PWA_ASSETS / name
        elif name in allowed_web:
            target = ASSETS / name
        if target is None:
            raise web.HTTPNotFound()
        # Serve pre-compressed .gz for large JS/CSS bundles when client supports gzip
        gz = target.with_name(target.name + ".gz")
        if name.endswith((".js", ".css")) and gz.is_file() and "gzip" in req.headers.get("Accept-Encoding", ""):
            ct = "application/javascript; charset=utf-8" if name.endswith(".js") else "text/css; charset=utf-8"
            resp = web.FileResponse(gz, headers={"Content-Encoding": "gzip", "Content-Type": ct, "Vary": "Accept-Encoding"})
        else:
            resp = web.FileResponse(target)
        return resp
    app.router.add_get("/", static)
    app.router.add_get("/{name}", static)
    return app


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--credentials", default=os.environ.get("CREDENTIALS_DIRECTORY"))
    args = ap.parse_args()
    directory = Path(args.credentials)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(directory/"fullchain.pem", directory/"privkey.pem")
    web.run_app(make_app(json.loads((directory/"relay.json").read_text())),
                host="0.0.0.0", port=args.port, ssl_context=tls, access_log=None)
