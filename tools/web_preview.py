"""Serve the phone web UI from this checkout against a live relay, for development.

    python3 tools/web_preview.py --pairing ~/path/phone.url --port 8788

Opens http://127.0.0.1:8788, which counts as a secure context, so the page's
WebCrypto path behaves exactly as it does on the real relay. /hosts and /rpc are
forwarded to the relay named in the pairing file; everything else is read from
mobile/web, so edits show up on reload.
"""
import argparse
import http.server
import json
import mimetypes
import ssl
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "mobile/web"
ALLOWED = {"index.html", "app.js", "transport.mjs", "conversation.mjs", "markdown.mjs", "style.css",
           "manifest.webmanifest", "onecode-192.png", "onecode-512.png", "agent-marks.png"}


class Preview(http.server.BaseHTTPRequestHandler):
    origin = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def forward(self, body=None):
        path = self.path if self.path.startswith("/rpc") else "/hosts"
        request = urllib.request.Request(self.origin + path, data=body, method=self.command)
        for header in ("Authorization", "Content-Type"):
            if self.headers.get(header):
                request.add_header(header, self.headers[header])
        context = ssl._create_unverified_context()
        try:
            with urllib.request.urlopen(request, context=context, timeout=120) as reply:
                payload, status = reply.read(), reply.status
        except urllib.error.HTTPError as error:
            payload, status = error.read(), error.code
        except OSError as error:
            payload, status = json.dumps({"error": str(error)}).encode(), 502
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.forward(self.rfile.read(length))

    def do_GET(self):
        route = urllib.parse.urlsplit(self.path).path
        if route in ("/hosts", "/rpc"):
            return self.forward()
        name = route.lstrip("/") or "index.html"
        if name not in ALLOWED:
            self.send_error(404)
            return
        data = (ASSETS / name).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairing", type=Path, required=True, help="phone.url written by mobile/pair.py")
    parser.add_argument("--port", type=int, default=8788)
    args = parser.parse_args()
    link = args.pairing.read_text().strip()
    split = urllib.parse.urlsplit(link)
    Preview.origin = split.scheme + "://" + split.netloc
    server = Server(("127.0.0.1", args.port), Preview)
    print("http://127.0.0.1:%d/#%s" % (args.port, split.fragment), flush=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
