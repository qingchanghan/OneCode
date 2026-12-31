#!/usr/bin/env python3
"""Host-resident OneCode Agent Team daemon (`Lead` -> `Worker` -> `Sub-agent`).

Runs persistently on localhost (127.0.0.1) on both local Mac and remote hosts (e.g. H20),
so same-host Agent Teams keep running autonomously even if Mac sleeps or disconnects.
"""
import argparse
import asyncio
from contextlib import asynccontextmanager
import errno
import fcntl
import glob
import hashlib
import json
import os
import py_compile
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

def _resolve_base_dir():
    home = Path.home()
    candidates = [home / ".onecode", home / ".local" / "share" / "onecode", Path(f"/tmp/onecode-{os.getuid()}")]
    for c in candidates:
        if c.exists() and os.access(c, os.W_OK):
            return c
        parent = c.parent
        while not parent.exists() and parent != parent.parent:
            parent = parent.parent
        if parent.exists() and os.access(parent, os.W_OK):
            return c
    return Path(f"/tmp/onecode-{os.getuid()}")


def _resolve_cli_path(base_dir):
    home = Path.home()
    local_bin = home / ".local" / "bin"
    if (local_bin.exists() and os.access(local_bin, os.W_OK)) or (local_bin.parent.exists() and os.access(local_bin.parent, os.W_OK)):
        return local_bin / "onecode-orch"
    return base_dir / "bin" / "onecode-orch"


BASE_DIR = _resolve_base_dir()
STATE_DIR = Path(os.getenv("ONECODE_ORCH_DIR") or (BASE_DIR / "orch"))
STATE_FILE = STATE_DIR / "state.json"
DAEMON_FILE = STATE_DIR / "daemon.json"
TOKENS_DIR = STATE_DIR / "tokens"
LOCK_FILE = STATE_DIR / "daemon.lock"
CLI_PATH = Path(os.getenv("ONECODE_ORCH_BIN") or _resolve_cli_path(BASE_DIR))
DEFAULT_PORT = int(os.getenv("ONECODE_ORCH_PORT") or "18477")
DEFAULT_ALLOWED_AGENTS = ["Codex", "DeepSeek Harness", "Antigravity", "Claude Code"]
MAX_FINITE_NODES = 256
PROTOCOL_VERSION = 2
ENGINE_HASH_FILES = ("orch.py", "live.py", "host.mjs")
ACTIVE_DISPATCH_STATUSES = ("submitting", "running", "question", "queued")
DEDUP_TTL_MS = 24 * 3600 * 1000
DEDUP_MAX_ENTRIES = 200
IDEMPOTENT_ADMIN_OPS = frozenset(("list", "pause", "resume", "rename", "delete", "webhooks", "reload", "ensure", "updateMember", "updateConfig"))
ROLE_MAX_CHARS = 120
INFERRED_ROLE_MAX_CHARS = 36
UPWARD_MAX_CONSECUTIVE_PER_NODE = 3
UPWARD_DUPLICATE_WINDOW_MS = 10 * 1000
UPWARD_UNLIMITED_WINDOW_MS = 5 * 60 * 1000
UPWARD_UNLIMITED_WINDOW_MAX = 30
UPWARD_MAX_RETRIES = 5
UPWARD_DRAIN_POLL_SECONDS = 2.0
WAIT_POLL_MIN_SECONDS = 1.5
WAIT_POLL_STEP_SECONDS = 0.25
WAIT_POLL_MAX_SECONDS = 3.0
WAIT_POLL_ERROR_BASE_SECONDS = 2.0
WAIT_POLL_ERROR_MAX_SECONDS = 4.0
WAIT_POLL_STATE_TTL_SECONDS = 1800.0
WAIT_POLL_STATE_MAX_ENTRIES = 256
STALE_ACTIVE_DISPATCH_MS = 24 * 3600 * 1000
DSH_SYNC_MIN_INTERVAL_S = 5.0
RECONCILE_MIN_INTERVAL_S = 60.0


class DaemonReloadingError(RuntimeError):
    """Raised when a write endpoint is invoked while the daemon is draining for hot reload."""


def compute_code_hash(engine_dir=None):
    base = Path(engine_dir) if engine_dir else HERE
    h = hashlib.sha256()
    for name in ENGINE_HASH_FILES:
        p = base / name
        h.update(name.encode("utf-8") + b"\0")
        if p.is_file():
            try:
                h.update(p.read_bytes())
            except OSError:
                h.update(b"<unreadable>")
        else:
            h.update(b"<missing>")
    return h.hexdigest()[:16]


def validate_engine_syntax(engine_dir=None):
    """Compile-check orch.py (and live.py if present) before executing os.execv reload."""
    base = Path(engine_dir) if engine_dir else HERE
    targets = [base / "orch.py"]
    live_path = base / "live.py"
    if live_path.is_file():
        targets.append(live_path)
    tmp_dir = Path(tempfile.gettempdir())
    for p in targets:
        if not p.is_file():
            raise FileNotFoundError(f"Engine file missing: {p}")
        tmp_pyc = tmp_dir / f"onecode-syntax-{os.getpid()}-{secrets.token_hex(4)}.pyc"
        try:
            py_compile.compile(str(p), cfile=str(tmp_pyc), doraise=True)
        finally:
            try:
                if tmp_pyc.exists():
                    tmp_pyc.unlink()
            except OSError:
                pass


CLI_SCRIPT = r'''#!/usr/bin/env python3
"""Scoped CLI used by Lead / Worker agents to coordinate OneCode Agent Teams."""
import argparse
import fcntl
import http.client
import json
import os
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

_REVIVE_STATE = {"attempts": 0, "last_at": 0.0}
MAX_REVIVE_ATTEMPTS = 2
REVIVE_COOLDOWN_S = 10.0


def _daemon_json_candidates(token_file):
    cands = []
    env_dir = os.getenv("ONECODE_ORCH_DIR", "").strip()
    if env_dir:
        cands.append(os.path.join(env_dir, "daemon.json"))
    if token_file:
        tf_dir = os.path.dirname(os.path.abspath(token_file))
        # Standard layout: <STATE_DIR>/tokens/<hash>.json -> <STATE_DIR>/daemon.json
        cands.append(os.path.join(os.path.dirname(tf_dir), "daemon.json"))
        cands.append(os.path.join(tf_dir, "daemon.json"))
    return cands


def _read_daemon_info(token_file):
    for p in _daemon_json_candidates(token_file):
        if p and os.path.isfile(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    d = json.load(f)
                if isinstance(d, dict):
                    return d, p
            except Exception:
                continue
    return None, None


def load_creds(token_file, fallback_daemon=False):
    url = os.getenv("ONECODE_ORCH_URL", "").strip()
    token = os.getenv("ONECODE_ORCH_TOKEN", "").strip()
    if token_file and os.path.isfile(token_file):
        try:
            with open(token_file, "r", encoding="utf-8") as f:
                d = json.load(f)
            url = d.get("url") or url
            token = d.get("token") or token
        except Exception as e:
            print(json.dumps({"ok": False, "error": f"Failed to read token file: {e}"}, ensure_ascii=False))
            sys.exit(1)
    if fallback_daemon:
        dinfo, _ = _read_daemon_info(token_file)
        if dinfo and dinfo.get("url"):
            url = str(dinfo["url"]).strip()
    if not url or not token:
        print(json.dumps({"ok": False, "error": "Missing --token-file or ONECODE_ORCH_URL/ONECODE_ORCH_TOKEN"}, ensure_ascii=False))
        sys.exit(1)
    return url.rstrip("/"), token


def _is_trusted_path(path, my_uid, *, require_exec=False):
    try:
        st = os.stat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode):
        return False
    if st.st_uid not in (my_uid, 0):
        return False
    if st.st_mode & 0o002:
        return False
    if require_exec and not os.access(path, os.X_OK):
        return False
    return True


def try_revive_dead_daemon(token_file):
    """P1 offline OOM self-healing: if daemon.json PID is confirmed dead, safely re-launch orch.py under flock."""
    now_m = time.monotonic()
    if _REVIVE_STATE["attempts"] >= MAX_REVIVE_ATTEMPTS:
        return False
    if _REVIVE_STATE["last_at"] > 0.0 and (now_m - _REVIVE_STATE["last_at"]) < REVIVE_COOLDOWN_S:
        return False

    dinfo, dpath = _read_daemon_info(token_file)
    if not dinfo or not dpath:
        return False
    my_uid = os.getuid()
    try:
        dst = os.stat(dpath)
        if not stat.S_ISREG(dst.st_mode) or dst.st_uid != my_uid or (dst.st_mode & 0o002):
            return False
    except OSError:
        return False

    pid = int(dinfo.get("pid") or 0)
    if pid > 0:
        try:
            os.kill(pid, 0)
            return False
        except ProcessLookupError:
            pass
        except PermissionError:
            return False
        except OSError:
            pass
    script_path = str(dinfo.get("scriptPath") or "").strip()
    python_exe = str(dinfo.get("pythonExe") or "").strip()
    if not script_path or not python_exe:
        return False
    if os.path.basename(script_path) != "orch.py":
        return False
    if not _is_trusted_path(script_path, my_uid, require_exec=False):
        return False
    if not _is_trusted_path(python_exe, my_uid, require_exec=True):
        return False

    orch_dir = os.path.dirname(os.path.abspath(dpath))
    revive_lock = os.path.join(orch_dir, "cli-revive.lock")
    lock_f = None
    try:
        lock_f = open(revive_lock, "w")
        fcntl.flock(lock_f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        if lock_f is not None:
            try:
                lock_f.close()
            except OSError:
                pass
        return False

    try:
        # Re-read under lock to avoid duplicate spawn
        dinfo2, _ = _read_daemon_info(token_file)
        old_pid = pid
        if dinfo2:
            pid2 = int(dinfo2.get("pid") or 0)
            old_pid = pid2
            if pid2 > 0:
                try:
                    os.kill(pid2, 0)
                    return False
                except ProcessLookupError:
                    pass
                except OSError:
                    pass
            dinfo = dinfo2
        _REVIVE_STATE["attempts"] += 1
        _REVIVE_STATE["last_at"] = time.monotonic()
        host_label = str(dinfo.get("host") or "local")
        port = int(dinfo.get("port") or 18477)
        log_path = os.path.join(orch_dir, "daemon.log")
        env = dict(os.environ)
        env["ONECODE_ORCH_DIR"] = orch_dir
        with open(log_path, "ab") as log:
            proc = subprocess.Popen(
                [python_exe, script_path, "--daemon", "--host-label", host_label, "--port", str(port)],
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=log,
                env=env,
                start_new_session=True,
            )
        # Hold cli-revive.lock while waiting up to ~3s for the new daemon PID to appear live in daemon.json
        wait_end = time.monotonic() + 3.0
        revived = False
        while time.monotonic() < wait_end:
            time.sleep(0.2)
            d_new, _ = _read_daemon_info(token_file)
            if d_new:
                new_pid = int(d_new.get("pid") or 0)
                if new_pid > 0 and new_pid != old_pid:
                    try:
                        os.kill(new_pid, 0)
                        revived = True
                        break
                    except OSError:
                        pass
            if proc.poll() is not None:
                break
        return revived
    except Exception:
        return False
    finally:
        try:
            fcntl.flock(lock_f.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            lock_f.close()
        except OSError:
            pass


def post_json(url, token, path, payload=None, timeout=60):
    data = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{url}{path}",
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": f"Bearer {token}",
        },
    )
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = None
            return resp.status, parsed, raw, None
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = None
        return e.code, parsed, raw, None
    except (urllib.error.URLError, http.client.HTTPException, ConnectionError, TimeoutError, socket.timeout, OSError) as e:
        return None, None, "", str(e)
    except Exception as e:
        return None, None, "", str(e)


def call_with_retry(token_file, path, payload=None, timeout=60, retry_budget_s=60.0):
    deadline = time.monotonic() + max(5.0, float(retry_budget_s))
    backoff = 0.5
    consec_net_err = 0
    last_err = ""
    while True:
        url, token = load_creds(token_file, fallback_daemon=(consec_net_err > 0))
        code, parsed, raw, net_err = post_json(url, token, path, payload, timeout=timeout)
        retry_submit = isinstance(parsed, dict) and parsed.get("status") == "retry_submit"
        reloading = (code == 503) or (isinstance(parsed, dict) and parsed.get("error") == "daemon_reloading")
        if net_err is None and not reloading and not retry_submit:
            return code, parsed, raw
        if net_err is not None:
            last_err = net_err
            consec_net_err += 1
            if consec_net_err >= 3:
                try_revive_dead_daemon(token_file)
        else:
            consec_net_err = 0
            last_err = raw or f"HTTP {code}"
        rem = deadline - time.monotonic()
        if rem <= 0:
            err_obj = {"ok": False, "error": last_err or "Request failed after retries"}
            return code or 503, err_obj, json.dumps(err_obj, ensure_ascii=False)
        wait_s = backoff
        if isinstance(parsed, dict) and parsed.get("retryAfterMs"):
            try:
                wait_s = max(wait_s, float(parsed["retryAfterMs"]) / 1000.0)
            except Exception:
                pass
        time.sleep(min(3.0, wait_s, rem))
        backoff = min(3.0, backoff * 1.5)


def wait_v1_fallback(token_file, alias, dispatch_id, deadline):
    """Graceful downgrade when v2 CLI talks to a v1 daemon that does not expose /node/wait (HTTP 404)."""
    if not alias:
        err = {"ok": False, "error": "daemon_v1_no_wait_endpoint", "dispatchId": dispatch_id}
        return 404, err, json.dumps(err, ensure_ascii=False)
    saw_running = False
    started = time.monotonic()
    time.sleep(min(1.2, max(0.0, deadline - time.monotonic())))
    while time.monotonic() < deadline:
        code, st, _, = call_with_retry(token_file, "/node/status", {"alias": alias}, timeout=15, retry_budget_s=15.0)
        if code and code >= 400:
            return code, st, json.dumps(st or {"ok": False, "error": f"HTTP {code}"}, ensure_ascii=False)
        if isinstance(st, dict) and st.get("pendingQuestion"):
            out = {"ok": True, "status": "question", "alias": alias, "dispatchId": dispatch_id, "pendingQuestion": st["pendingQuestion"]}
            return 200, out, json.dumps(out, ensure_ascii=False)
        if isinstance(st, dict) and st.get("running"):
            saw_running = True
        elif saw_running or (time.monotonic() - started >= 4.0):
            _, rd, _ = call_with_retry(token_file, "/node/read", {"alias": alias, "last": 4}, timeout=20, retry_budget_s=15.0)
            reply = ""
            if isinstance(rd, dict):
                for m in reversed(rd.get("messages") or []):
                    if m.get("role") == "assistant" and (m.get("text") or "").strip():
                        reply = m["text"].strip()
                        break
            out = {"ok": True, "status": "completed", "alias": alias, "dispatchId": dispatch_id, "replyText": reply}
            return 200, out, json.dumps(out, ensure_ascii=False)
        time.sleep(min(2.0, max(0.1, deadline - time.monotonic())))
    out = {"ok": True, "status": "timeout", "alias": alias, "dispatchId": dispatch_id, "message": "等待超时，可用 status/read 继续跟进"}
    return 200, out, json.dumps(out, ensure_ascii=False)


def wait_dispatch(token_file, dispatch_id, total_timeout, alias_for_v1=""):
    total_s = max(10, int(total_timeout or 1800))
    deadline = time.monotonic() + total_s
    backoff = 0.5
    consec_net_err = 0
    while time.monotonic() < deadline:
        url, token = load_creds(token_file, fallback_daemon=(consec_net_err > 0))
        rem = deadline - time.monotonic()
        slice_s = min(20, max(2, int(rem)))
        code, parsed, raw, net_err = post_json(
            url,
            token,
            "/node/wait",
            {"dispatchId": dispatch_id, "sliceTimeout": slice_s},
            timeout=slice_s + 25,
        )
        is_retry_wait = isinstance(parsed, dict) and parsed.get("status") == "retry_wait"
        is_reloading = (code == 503) or (isinstance(parsed, dict) and parsed.get("error") == "daemon_reloading")
        if net_err is not None or is_retry_wait or is_reloading:
            if net_err is not None:
                consec_net_err += 1
                if consec_net_err >= 3:
                    try_revive_dead_daemon(token_file)
            else:
                consec_net_err = 0
            wait_s = backoff
            if isinstance(parsed, dict) and parsed.get("retryAfterMs"):
                try:
                    wait_s = max(wait_s, float(parsed["retryAfterMs"]) / 1000.0)
                except Exception:
                    pass
            rem2 = deadline - time.monotonic()
            if rem2 <= 0:
                break
            time.sleep(min(3.0, wait_s, rem2))
            backoff = min(3.0, backoff * 1.5)
            continue

        if code == 404 and (not isinstance(parsed, dict) or parsed.get("error") != "dispatch_not_found"):
            return wait_v1_fallback(token_file, alias_for_v1, dispatch_id, deadline)

        backoff = 0.5
        consec_net_err = 0
        if isinstance(parsed, dict):
            if parsed.get("status") == "running":
                rem2 = deadline - time.monotonic()
                if rem2 <= 0:
                    break
                sleep_s = 0.2
                if parsed.get("retryAfterMs"):
                    try:
                        sleep_s = min(2.0, float(parsed["retryAfterMs"]) / 1000.0)
                    except Exception:
                        pass
                time.sleep(min(sleep_s, rem2))
                continue
            return code or 200, parsed, raw
        err = {"ok": False, "error": raw or f"HTTP {code}"}
        return code or 500, err, json.dumps(err, ensure_ascii=False)

    out = {
        "ok": True,
        "status": "timeout",
        "dispatchId": dispatch_id,
        "alias": alias_for_v1,
        "message": f"等待 {total_s} 秒仍未完成，可用 status/read/wait 继续跟进",
    }
    return 200, out, json.dumps(out, ensure_ascii=False)


def emit_and_exit(code, parsed, raw):
    if raw:
        print(raw)
    else:
        print(json.dumps(parsed or {"ok": False, "error": f"HTTP {code}"}, ensure_ascii=False))
    if code and code >= 400:
        sys.exit(1)
    if isinstance(parsed, dict) and parsed.get("ok") is False:
        sys.exit(0 if code == 200 else 1)


def call(token_file, path, payload=None, timeout=60):
    code, parsed, raw = call_with_retry(token_file, path, payload, timeout=timeout)
    emit_and_exit(code, parsed, raw)


def validate_text_flags(inline_val, file_path, flag_inline, flag_file, required=False):
    if inline_val is not None and file_path is not None:
        print(json.dumps({
            "ok": False,
            "error": f"Cannot specify both {flag_inline} and {flag_file}; please pass only one",
        }, ensure_ascii=False))
        sys.exit(2)
    if required and inline_val is None and file_path is None:
        print(json.dumps({
            "ok": False,
            "error": f"Missing {flag_inline} or {flag_file}",
        }, ensure_ascii=False))
        sys.exit(2)


def read_text_arg(inline_val, file_path, flag_inline, flag_file, required=False):
    validate_text_flags(inline_val, file_path, flag_inline, flag_file, required=required)
    if file_path is not None:
        try:
            if file_path == "-":
                if hasattr(sys.stdin, "buffer") and sys.stdin.buffer is not None:
                    text = sys.stdin.buffer.read().decode("utf-8")
                else:
                    text = sys.stdin.read()
            else:
                with open(file_path, "r", encoding="utf-8") as f:
                    text = f.read()
        except Exception as e:
            print(json.dumps({
                "ok": False,
                "error": f"Failed to read {flag_file} ({file_path}): {e}",
            }, ensure_ascii=False))
            sys.exit(1)
        if not text.strip():
            print(json.dumps({
                "ok": False,
                "error": f"{flag_file} content is empty",
            }, ensure_ascii=False))
            sys.exit(2)
        return text
    if required and not (inline_val or "").strip():
        print(json.dumps({
            "ok": False,
            "error": f"{flag_inline} content is empty",
        }, ensure_ascii=False))
        sys.exit(2)
    return inline_val or ""


def main():
    p = argparse.ArgumentParser(prog="onecode-orch", description="OneCode Agent Team coordinator CLI")
    p.add_argument("--token-file", default=os.getenv("ONECODE_ORCH_TOKEN_FILE", ""))
    # Compatible with Python 3.6+ (argparse `required=True` on add_subparsers was added in Python 3.7)
    sub = p.add_subparsers(dest="cmd")

    sub.add_parser("list", help="List direct workers / sub-agents under your node")

    sp = sub.add_parser("spawn", help="Create a new Worker or Sub-agent session")
    sp.add_argument("--alias", required=True, help="Short role alias, e.g. code-impl, bench, review")
    sp.add_argument("--role", default="", help="Concise responsibility description for this node")
    sp.add_argument("--agent", default="", help="Agent type: Codex, DeepSeek Harness, Antigravity, or Claude Code")
    sp.add_argument("--project", default="", help="Working directory path")
    sp.add_argument("--model", default="", help="Optional model override")
    sp.add_argument("--effort", default="", help="Optional reasoning effort")
    sp.add_argument("--service-tier", dest="service_tier", default="", help="Optional Codex speed tier (priority / ultrafast / __standard)")
    sp.add_argument("--permission", default="", help="Optional permission preset (danger-full-access / workspace-write / read-only)")
    sp.add_argument("--brief", default=None, help="Optional initial task prompt sent right away (mutually exclusive with --brief-file)")
    sp.add_argument("--brief-file", dest="brief_file", default=None, help="Read initial task prompt from file path or '-' for stdin (mutually exclusive with --brief)")
    sp.add_argument("--wait", action="store_true", help="Wait for initial brief completion")
    sp.add_argument("--timeout", type=int, default=1800)

    st = sub.add_parser("status", help="Check status and pending question of a child node")
    st.add_argument("alias")

    sn = sub.add_parser("send", help="Send an instruction to a child node, or report upward to Lead / parent")
    sn.add_argument("alias")
    sn.add_argument("--text", default=None, help="Message text (mutually exclusive with --text-file)")
    sn.add_argument("--text-file", dest="text_file", default=None, help="Read message text from file path or '-' for stdin (mutually exclusive with --text)")
    sn.add_argument("--mode", choices=["send", "steer"], default="send")
    sn.add_argument("--wait", action="store_true", help="Block until child finishes turn or asks a question (downward only)")
    sn.add_argument("--timeout", type=int, default=1800)

    wt = sub.add_parser("wait", help="Wait for an existing dispatchId to finish (resumable across restarts)")
    wt.add_argument("dispatch_id")
    wt.add_argument("--timeout", type=int, default=1800)

    rd = sub.add_parser("read", help="Read recent messages from a child node")
    rd.add_argument("alias")
    rd.add_argument("--last", type=int, default=4)

    df = sub.add_parser("diff", help="Inspect git diff summary of a child node's workspace")
    df.add_argument("alias")
    df.add_argument("--scope", choices=["working", "staged", "branch"], default="working")

    an = sub.add_parser("answer", help="Answer a child node's pending question")
    an.add_argument("alias")
    an.add_argument("--call-id", required=True)
    an.add_argument("--answer", required=True)

    it = sub.add_parser("interrupt", help="Interrupt a running child node")
    it.add_argument("alias")

    rl = sub.add_parser("role", help="Update the recorded responsibility (role) of a direct child node")
    rl.add_argument("alias")
    rl.add_argument("--text", required=True, help="Updated concise responsibility description (empty string to clear)")

    dn = sub.add_parser("done", help="Mark the Agent Team completed and notify the user")
    dn.add_argument("--summary", default="任务已完成")

    args = p.parse_args()
    if not args.cmd:
        p.print_help()
        sys.exit(2)
    if args.cmd == "spawn":
        validate_text_flags(args.brief, args.brief_file, "--brief", "--brief-file", required=False)
    elif args.cmd == "send":
        validate_text_flags(args.text, args.text_file, "--text", "--text-file", required=True)
    # Fail fast if credentials are missing
    load_creds(args.token_file)

    if args.cmd == "list":
        call(args.token_file, "/node/list")
    elif args.cmd == "spawn":
        brief = read_text_arg(args.brief, args.brief_file, "--brief", "--brief-file", required=False)
        req_id = uuid.uuid4().hex
        payload = {
            "alias": args.alias,
            "agent": args.agent,
            "project": args.project,
            "model": args.model,
            "effort": args.effort,
            "brief": brief,
            "wait": False,
            "timeout": args.timeout,
            "clientRequestId": req_id,
        }
        if args.role:
            payload["role"] = args.role
        if args.service_tier:
            payload["serviceTier"] = args.service_tier
        if args.permission:
            payload["permission"] = args.permission
        code, data, raw = call_with_retry(args.token_file, "/node/spawn", payload, timeout=180)
        if args.wait and isinstance(data, dict) and data.get("ok"):
            init_send = data.get("initialSend")
            if isinstance(init_send, dict) and init_send.get("status") in ("sent", "running", "submitting") and init_send.get("dispatchId"):
                w_code, w_data, _ = wait_dispatch(
                    args.token_file,
                    init_send["dispatchId"],
                    args.timeout,
                    alias_for_v1=data.get("alias") or args.alias,
                )
                data["initialSend"] = w_data
                emit_and_exit(w_code, data, json.dumps(data, ensure_ascii=False))
                return
        emit_and_exit(code, data, raw)
    elif args.cmd == "status":
        call(args.token_file, "/node/status", {"alias": args.alias})
    elif args.cmd == "send":
        text = read_text_arg(args.text, args.text_file, "--text", "--text-file", required=True)
        req_id = uuid.uuid4().hex
        code, data, raw = call_with_retry(args.token_file, "/node/send", {
            "alias": args.alias,
            "text": text,
            "mode": args.mode,
            "wait": False,
            "wantWait": bool(args.wait),
            "timeout": args.timeout,
            "clientRequestId": req_id,
        }, timeout=90)
        if args.wait and isinstance(data, dict) and data.get("ok") and data.get("dispatchId") and data.get("direction") != "upward":
            w_code, w_data, w_raw = wait_dispatch(
                args.token_file,
                data["dispatchId"],
                args.timeout,
                alias_for_v1=args.alias,
            )
            emit_and_exit(w_code, w_data, w_raw)
            return
        emit_and_exit(code, data, raw)
    elif args.cmd == "wait":
        w_code, w_data, w_raw = wait_dispatch(args.token_file, args.dispatch_id, args.timeout)
        emit_and_exit(w_code, w_data, w_raw)
    elif args.cmd == "read":
        call(args.token_file, "/node/read", {"alias": args.alias, "last": args.last})
    elif args.cmd == "diff":
        call(args.token_file, "/node/diff", {"alias": args.alias, "scope": args.scope})
    elif args.cmd == "answer":
        call(args.token_file, "/node/answer", {"alias": args.alias, "callId": args.call_id, "answer": args.answer})
    elif args.cmd == "interrupt":
        call(args.token_file, "/node/interrupt", {"alias": args.alias})
    elif args.cmd == "role":
        call(args.token_file, "/node/role", {"alias": args.alias, "role": args.text})
    elif args.cmd == "done":
        call(args.token_file, "/node/done", {"summary": args.summary})


if __name__ == "__main__":
    main()
'''


def now_ms():
    return int(time.time() * 1000)


def session_key(host, agent, sid):
    return f"{host}\x1f{agent}\x1f{sid}"


def ensure_dirs():
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    TOKENS_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    CLI_PATH.parent.mkdir(parents=True, exist_ok=True)


def _render_cli_script():
    """Embed a direct shebang pointing to the current Python (>=3.7) when available,
    so `~/.local/bin/onecode-orch` does not accidentally bind to an ancient system Python 3.6."""
    exe = sys.executable or ""
    if exe and sys.version_info >= (3, 7) and os.path.isabs(exe) and os.access(exe, os.X_OK) and " " not in exe:
        return f"#!{exe}\n" + CLI_SCRIPT.split("\n", 1)[1]
    return CLI_SCRIPT


def install_cli():
    ensure_dirs()
    rendered = _render_cli_script()
    if not CLI_PATH.exists() or CLI_PATH.read_text(encoding="utf-8", errors="ignore") != rendered:
        tmp = CLI_PATH.with_suffix(".tmp")
        tmp.write_text(rendered, encoding="utf-8")
        os.chmod(tmp, 0o755)
        os.replace(tmp, CLI_PATH)


def token_file_for(team_id, node_key):
    h = hashlib.sha256(f"{team_id}:{node_key}".encode("utf-8")).hexdigest()[:16]
    return TOKENS_DIR / f"{h}.json"


def write_node_token_file(team_id, node_key, url, token, alias, target_path=None):
    ensure_dirs()
    tf = Path(target_path) if target_path else token_file_for(team_id, node_key)
    payload = json.dumps({"url": url, "token": token, "teamId": team_id, "alias": alias}, ensure_ascii=False)
    try:
        if tf.is_file() and tf.read_text(encoding="utf-8") == payload:
            return str(tf)
    except OSError:
        pass
    tmp = tf.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(payload)
        os.replace(tmp, tf)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return str(tf)


def load_state():
    if not STATE_FILE.exists():
        return {"version": 1, "webhooks": [], "teams": {}}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {"version": 1, "webhooks": [], "teams": {}}
        data.setdefault("version", 1)
        data.setdefault("webhooks", [])
        data.setdefault("teams", {})
        for t in data["teams"].values():
            if isinstance(t, dict):
                t.setdefault("subagentTurns", 0)
        return data
    except Exception:
        return {"version": 1, "webhooks": [], "teams": {}}


def save_state(state, *, serialized=None):
    ensure_dirs()
    payload = serialized if serialized is not None else json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    tmp = STATE_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(payload)
        os.replace(tmp, STATE_FILE)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def send_webhook_sync(urls, title, subtitle, body, urgent=False):
    valid = [u.strip() for u in (urls or []) if isinstance(u, str) and u.strip().startswith(("http://", "https://"))]
    for raw in valid:
        low = raw.lower()
        try:
            url = raw
            if "api.day.app" in low or "bark" in low:
                from urllib.parse import urlsplit
                sp = urlsplit(raw)
                segs = [s for s in sp.path.split("/") if s]
                if segs and segs[0] != "push":
                    url = f"{sp.scheme}://{sp.netloc}/push"
                    payload = {
                        "device_key": segs[0],
                        "title": title,
                        "subtitle": subtitle,
                        "body": body,
                        "group": "OneCode",
                        "level": "timeSensitive" if urgent else "active",
                        "sound": "bell" if urgent else "minuet",
                        "url": "onecode://open",
                    }
                else:
                    payload = {"title": title, "subtitle": subtitle, "body": body, "group": "OneCode"}
            elif "qyapi.weixin.qq.com" in low:
                payload = {"msgtype": "markdown", "markdown": {"content": f"### {title}\n> {subtitle}\n\n{body}"}}
            elif "sctapi.ftqq.com" in low or "sc.ftqq.com" in low:
                payload = {"title": title[:32], "desp": f"**{subtitle}**\n\n{body}"}
            elif "pushplus.plus" in low:
                from urllib.parse import parse_qs, urlsplit
                sp = urlsplit(raw)
                tok = (parse_qs(sp.query).get("token") or [""])[0]
                url = raw.split("?")[0] if "/send" in raw else "https://www.pushplus.plus/send"
                payload = {"token": tok, "title": title, "content": f"**{subtitle}**\n\n{body}", "template": "markdown"}
            elif "open.feishu.cn" in low or "open.larksuite.com" in low:
                payload = {"msg_type": "text", "content": {"text": f"{title}\n{subtitle}\n\n{body}"}}
            elif "oapi.dingtalk.com" in low:
                payload = {"msgtype": "markdown", "markdown": {"title": title, "text": f"### {title}\n> {subtitle}\n\n{body}"}}
            else:
                payload = {"event": "team_update", "title": title, "subtitle": subtitle, "body": body}
            req = urllib.request.Request(
                url,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                resp.read()
        except Exception:
            pass


def _max_subagent_turns(team):
    max_turns = team.get("maxTurns")
    if max_turns is None:
        return None
    return max(20, int(max_turns) * 2)


def _compute_wait_poll_interval(
    stable_polls,
    *,
    had_error=False,
    err_streak=0,
    min_s=WAIT_POLL_MIN_SECONDS,
    step_s=WAIT_POLL_STEP_SECONDS,
    max_s=WAIT_POLL_MAX_SECONDS,
):
    """Smooth adaptive poll interval for --wait status checks:
    - Starts snappy at min_s (1.5s) on turn start or any state change.
    - Gradually ramps up by step_s (0.25s) per stable unchanged poll up to max_s (3.0s).
    - On transient backend errors, backs off smoothly from 2.0s up to 4.0s.
    """
    if had_error:
        streak = max(1, int(err_streak or 1))
        return min(WAIT_POLL_ERROR_MAX_SECONDS, WAIT_POLL_ERROR_BASE_SECONDS + 0.5 * (streak - 1))
    stable = max(0, int(stable_polls or 0))
    return min(float(max_s), float(min_s) + float(step_s) * stable)


def _remaining_nodes(team):
    max_nodes = team.get("maxNodes")
    if max_nodes is None:
        return None
    return max(0, int(max_nodes) - len(team.get("nodes") or []))


def _is_node_limit_reached(team):
    max_nodes = team.get("maxNodes")
    if max_nodes is None:
        return False
    return len(team.get("nodes") or []) >= int(max_nodes)


def _sanitize_allowed_agents(raw):
    if not isinstance(raw, list) or not raw:
        raise ValueError("allowedAgents 必须为非空列表")
    supported = set(DEFAULT_ALLOWED_AGENTS)
    cleaned = []
    seen = set()
    for item in raw:
        if not isinstance(item, str):
            raise ValueError(f"不支持的 Agent 类型: {item!r}")
        name = item.strip()
        if not name or name not in supported:
            raise ValueError(f"不支持的 Agent: {name or item!r}（仅支持: {', '.join(DEFAULT_ALLOWED_AGENTS)}）")
        if name not in seen:
            seen.add(name)
            cleaned.append(name)
    if not cleaned:
        raise ValueError("allowedAgents 必须为非空列表")
    return cleaned


def _sanitize_worker_model_defaults(raw, existing=None):
    if not isinstance(raw, dict):
        raise ValueError("workerModelDefaults 必须为对象")
    supported = set(DEFAULT_ALLOWED_AGENTS)
    merged = {}
    if isinstance(existing, dict):
        for ag, opts in existing.items():
            if isinstance(ag, str) and ag in supported and isinstance(opts, dict):
                clean_prev = {
                    k.strip(): v.strip() if isinstance(v, str) else str(v).strip()
                    for k, v in opts.items()
                    if isinstance(k, str) and k.strip() and v is not None and not isinstance(v, (dict, list))
                    and (v.strip() if isinstance(v, str) else str(v).strip())
                }
                if clean_prev:
                    merged[ag] = clean_prev
    for ag, opts in raw.items():
        if not isinstance(ag, str) or ag.strip() not in supported:
            raise ValueError(f"workerModelDefaults 包含不支持的 Agent: {ag!r}")
        ag_name = ag.strip()
        if opts is None:
            merged.pop(ag_name, None)
            continue
        if not isinstance(opts, dict):
            raise ValueError(f"workerModelDefaults[{ag_name!r}] 必须为对象")
        cleaned_opts = {}
        for k, v in opts.items():
            if not isinstance(k, str) or not k.strip() or v is None or isinstance(v, (dict, list)):
                continue
            val = v.strip() if isinstance(v, str) else str(v).strip()
            if val:
                cleaned_opts[k.strip()] = val
        if cleaned_opts:
            merged[ag_name] = cleaned_opts
        else:
            merged.pop(ag_name, None)
    return merged


def _pick_example_agent(team, node):
    allowed = list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
    node_agent = (node.get("agent") or "").strip()
    if node_agent and node_agent in allowed:
        return node_agent
    if allowed:
        return allowed[0]
    return "Codex"


def _clean_role(raw):
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"\s+", " ", raw).strip()
    if not cleaned:
        return ""
    return cleaned[:ROLE_MAX_CHARS]


_GENERIC_HEADING_TERM = (
    r"(?:"
    r"核心职责|任务目标|任务背景|任务说明|任务要求|任务范围|本轮任务|当前任务|核心任务|"
    r"工作目标|核心目标|职责说明|职责范围|职责边界|工作范围|角色定位|你的职责|当前职责|节点职责|你的角色|"
    r"背景说明|背景介绍|执行要求|工作要求|协作要求|输出要求|排查范围|必查项|注意事项|"
    r"角色|目标|任务|职责|定位|背景|说明|要求|范围|约束|上下文|概述|简介|边界|前提|"
    r"your\s+role|task\s+goals?|core\s+responsibilities|current\s+task|"
    r"roles?|goals?|objectives?|tasks?|mission|background|context|scope|responsibilit(?:y|ies)|"
    r"overview|summary|description|requirements?|constraints?|boundar(?:y|ies)|instructions?"
    r")"
)
_GENERIC_HEADING_SEP = r"(?:\s*(?:与|和|及|以及|、|/|／|&|\+|,)\s*|\s+and\s+)"
_GENERIC_HEADING_RE = re.compile(
    rf"^(?:【|\[)?\s*{_GENERIC_HEADING_TERM}(?:{_GENERIC_HEADING_SEP}{_GENERIC_HEADING_TERM})*\s*(?:】|\])?\s*[:：]?$",
    re.IGNORECASE,
)
_GENERIC_HEADING_PREFIX_RE = re.compile(
    rf"^(?:【\s*)?{_GENERIC_HEADING_TERM}(?:{_GENERIC_HEADING_SEP}{_GENERIC_HEADING_TERM})*(?:\s*】\s*[:：]?|\s*[:：])\s*",
    re.IGNORECASE,
)


def _infer_role_from_brief(brief, alias=""):
    if not isinstance(brief, str) or not brief.strip():
        return ""
    text = brief.strip()
    # If an agent briefing block was accidentally included, jump to "## 本轮任务" or strip footer blocks
    if re.search(r"(?:^|\n)\[OneCode Agent Team\s*·\s*角色:", text):
        m_turn = re.search(r"(?:^|\n)##\s*本轮任务\s*\n+", text)
        if m_turn:
            text = text[m_turn.end():]
        else:
            text = re.split(r"\n{1,2}\[OneCode Agent Team\s*·\s*角色:", text, maxsplit=1)[0]
    text = re.split(r"\n{1,2}\[协作提醒\s*[:：]", text, maxsplit=1)[0]

    in_fence = False
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("```") or s.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        # Strip leading markdown heading / list / quote markers and inline markdown
        s = re.sub(r"^(?:(?:[#>*+\-•·]+\s*|\d+[.)]\s+|\d+、\s*))+", "", s).strip()
        s = re.sub(r"!\[([^\]]*)\]\([^)]+\)", r"\1", s)
        s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
        s = re.sub(r"`([^`]+)`", r"\1", s)
        s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
        s = re.sub(r"__([^_]+)__", r"\1", s)
        s = re.sub(r"~~([^~]+)~~", r"\1", s)
        s = re.sub(r"(?:^|(?<=\s))\*([^*\n]+)\*(?=\s|$|[。！？；;，,：:])", r"\1", s)
        s = re.sub(r"[`*]+", "", s).strip()
        # Iteratively peel wrapper headers, generic section titles/prefixes, and polite boilerplate
        for _ in range(4):
            prev = s
            s = re.sub(
                r"^(?:\[(?:OneCode(?:\s+Agent)?\s+Team|协作提醒|Worker\s*协作约定)[^\]]*\]\s*)+",
                "",
                s,
                flags=re.IGNORECASE,
            ).strip()
            if not s or _GENERIC_HEADING_RE.fullmatch(s):
                s = ""
                break
            s = _GENERIC_HEADING_PREFIX_RE.sub("", s).strip()
            if not s or _GENERIC_HEADING_RE.fullmatch(s):
                s = ""
                break
            s = re.sub(
                r"^(?:你现在是|你是|请你作为|请你担任)[^，,。.\n]{0,48}[，,]\s*(?:主要负责|专门负责|请负责|负责)?\s*",
                "",
                s,
            ).strip()
            s = re.sub(
                r"^(?:你现在是|你是|你主要负责|你专门负责|你负责)\s*[:：，,]?\s*",
                "",
                s,
            ).strip()
            s = re.sub(
                r"^(?:请你现在直接|请你现在|请你负责|请负责|请你帮忙|请你先|请你直接|请你|请帮我|请协助|请直接|请先|麻烦你|帮我)\s*[:：，,]?\s*",
                "",
                s,
            ).strip()
            s = re.sub(r"^[:：\-—–·•、，,\s]+", "", s).strip()
            if s == prev:
                break
        s = re.sub(r"\s+", " ", s).strip()
        if not s or re.fullmatch(r"[-=_*#`\[\]()（）【】·•.,，。:：;；!?！？]+", s):
            continue
        if re.match(r"^新会话\s*[（(]尚无消息[）)]", s):
            continue
        first = re.split(r"[。！？；;\n]|(?<!\d)\.(?=\s|$)", s, maxsplit=1)[0].strip() or s
        alias_clean = (alias or "").strip()
        if alias_clean:
            stripped_alias = re.sub(
                rf"\s*[（(]\s*{re.escape(alias_clean)}\s*[）)]\s*$",
                "",
                first,
                flags=re.IGNORECASE,
            ).strip()
            if stripped_alias:
                first = stripped_alias
        first = re.sub(r"[,，:：、\s]+$", "", first).strip() or first
        if len(first) > INFERRED_ROLE_MAX_CHARS:
            return first[: INFERRED_ROLE_MAX_CHARS - 1].rstrip() + "…"
        return first
    return ""


def _resolve_node_role(team, node):
    """Resolve effective role for a node without mutating raw state.json.
    - Explicit string (including '' cleared by user/Lead): return cleaned string as-is.
    - Missing 'role' key or None on depth >= 1 legacy node: infer from earliest usable downward dispatch.
    - Returns None when unset and no downward dispatch yields a role (allowing UI session-title fallback).
    """
    if not isinstance(node, dict):
        return None
    if "role" in node and node["role"] is not None:
        return _clean_role(node["role"])
    if int(node.get("depth") or 0) < 1:
        return None
    sk = node.get("sessionKey")
    if not sk:
        return None
    dispatches = team.get("dispatches") or [] if isinstance(team, dict) else []
    candidates = [
        d for d in dispatches
        if isinstance(d, dict)
        and d.get("toKey") == sk
        and d.get("direction") != "upward"
        and isinstance(d.get("text"), str)
        and d["text"].strip()
    ]
    candidates.sort(key=lambda d: (int(d.get("startedAt") or 0), int(d.get("turn") or 0)))
    node_alias = node.get("alias") or ""
    for d in candidates:
        inferred = _infer_role_from_brief(d["text"], alias=node_alias)
        if inferred:
            return inferred
    return None


def build_worker_contract(can_spawn=False, upward_cmd="", depth=1, parent_alias="Lead", node_role=""):
    lines = [
        "[Worker 协作约定]",
    ]
    cleaned_role = _clean_role(node_role)
    if cleaned_role:
        lines.append(f"你的职责: {cleaned_role}")
    lines.extend([
        "1. 专注完成 Lead 分配给你的单一明确职责与文件边界，交付高信噪比结果；不越界改动无关文件，不执行破坏同目录其他成员改动的 git 操作（如 reset / checkout / clean）。",
        "2. 完成本轮任务后，回复须简洁包含：① 实际改动的文件清单（只读审查任务列明核查的文件与行号）；② 运行过的验证命令与真实结果；③ 发现的风险、假设或未覆盖项。",
        "3. 遇到环境冲突、共享机器/GPU 占用、需求歧义或高风险不可逆操作时，立即暂停并说明原因，等待 Lead 指示，不要盲猜硬跑。",
    ])
    if can_spawn:
        lines.extend([
            "4. Sub-agent 派生决策矩阵（你的 Sub-agent 轮数独立计数，不消耗 Lead 主轮数）：",
            "   - 推荐并行派生 Sub-agent：当任务包含 >=2 个互不依赖的只读调研/多日志/多 coredump/跨模块代码审计分支，或包含互不重叠文件的并行子任务、且节点余量充足时，主动并行 `spawn` 临时 Sub-agent 扇出后由你汇总验收；优先使用 `onecode-orch spawn`（而非 Agent 内部私自子代理工具），保证协作树可见、支持跨异构 Agent 且可统一管理。",
            "   - 保持自行完成（不要套娃）：单文件/小范围改动、强串行共享资源（如单套 GPU 复现、真机安装）、或节点余量紧张时，直接自行高质量完成。",
        ])
    if upward_cmd:
        rule_no = 5 if can_spawn else 4
        if depth >= 2:
            target_desc = f"直属上级 `{parent_alias}`（`send parent`）或 `Lead`（`send Lead`）"
            cmd_example = f"`{upward_cmd} send parent --text \"简明进展/阻塞说明\"`（紧急升级可用 `send Lead`，长消息用 `--text-file <文件或->`，紧急插队可选 `--mode steer`）"
        else:
            target_desc = "`Lead`"
            cmd_example = f"`{upward_cmd} send Lead --text \"简明进展/阻塞说明\"`（长消息用 `--text-file <文件或->`，紧急插队可选 `--mode steer`）"
        lines.extend([
            f"{rule_no}. 主动向上给 {target_desc} 发消息（异步投递/忙时自动排队合并，不支持 `--wait`，不扣 Lead 主轮数）：",
            f"   - 命令: {cmd_example}",
            "   - **严禁重复回报**：常规任务完成后**直接结束本轮回复即可**（上级 `--wait` 或 `read` 会自动获取你的最终回复，切勿在结束前再重复调用 `send Lead` / `send parent`）；",
            "   - **仅在以下场景主动向上发送**：① 异步/后台长任务（非 `--wait` 或超时后）完工需唤醒上级；② 执行中途遇到阻塞性缺陷、环境/文件冲突或需跨 Worker 协调的紧急发现；③ 需要提前推送阶段里程碑或请求关键决策。",
        ])
    return "\n".join(lines)


def build_worker_subspawn_reminder(team, node, cli_path, token_file):
    depth = node["depth"]
    max_depth = team["maxDepth"]
    nodes = team.get("nodes") or []
    max_nodes = team.get("maxNodes")
    remaining_nodes = _remaining_nodes(team)
    if remaining_nodes is not None and remaining_nodes <= 0:
        return ""
    nodes_desc = (
        f"remainingNodes=无上限(nodeCount={len(nodes)})"
        if max_nodes is None
        else f"remainingNodes={remaining_nodes}/{max_nodes}"
    )
    allowed_str = ", ".join(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
    example_agent = _pick_example_agent(team, node)
    cmd = f"{cli_path} --token-file {token_file}"
    return (
        f"[协作提醒: depth={depth}/{max_depth}, {nodes_desc}, 可用 Agent: {allowed_str}，"
        f"遇 >=2 个独立分支可并行派生 Sub-agent（不扣 Lead 主轮数）: "
        f"`{cmd} spawn --alias <角色> --agent \"{example_agent}\" --brief-file <任务文件或-> --wait`]"
    )


def build_agent_briefing(team, node, cli_path, token_file, user_task=""):
    depth = node["depth"]
    max_depth = team["maxDepth"]
    can_spawn = bool(node.get("allowSubspawn", True)) and depth < max_depth
    nodes = team.get("nodes") or []
    node_count = len(nodes)
    max_nodes = team.get("maxNodes")
    remaining_nodes = _remaining_nodes(team)
    used_turns = int(team.get("usedTurns") or 0)
    max_turns = team.get("maxTurns")
    subagent_turns = int(team.get("subagentTurns") or 0)
    max_subagent_turns = _max_subagent_turns(team)
    direct_children = [n for n in nodes if n.get("parentKey") == node["sessionKey"]]
    role_title = "Lead" if depth == 0 else ("Worker" if depth == 1 else "Sub-agent")
    cmd = f"{cli_path} --token-file {token_file}"
    example_agent = _pick_example_agent(team, node)

    if max_turns is None:
        main_budget_desc = f"无上限（主轮数已用 {used_turns} 轮）"
    else:
        main_budget_desc = f"{used_turns}/{max_turns} 轮（剩余 {max(0, max_turns - used_turns)} 轮）"

    if max_nodes is None:
        node_headroom_desc = f"无上限（nodeCount={node_count}, maxNodes=无上限）"
    else:
        node_headroom_desc = f"remainingNodes={remaining_nodes}/{max_nodes}（nodeCount={node_count}, maxNodes={max_nodes}）"

    depth_extra = f"可再派生 {max_depth - depth} 层" if can_spawn else "不可再派生"
    lines = [
        f"[OneCode Agent Team · 角色: {role_title} ({node['alias']})]",
        f"团队名称: {team['title']}",
    ]
    node_role = _clean_role(node.get("role") or "")
    if node_role:
        lines.append(f"你的职责: {node_role}")
    lines.extend([
        f"当前层级: depth={depth}/{max_depth}（{depth_extra}，maxDepth={max_depth}） | 当前节点余量: {node_headroom_desc}",
        f"主轮数预算: {main_budget_desc}",
    ])
    if depth == 0 or can_spawn:
        sub_cap = f"{subagent_turns}/{max_subagent_turns} 轮" if max_subagent_turns is not None else f"无上限（已用 {subagent_turns} 轮）"
        lines.append(f"Sub-agent 轮数独立计数（depth>=2 派发仅计入 subagentTurns={subagent_turns}，不扣减 Lead 主轮数）: {sub_cap}")
    lines.extend([
        "",
        "你已接入 OneCode Agent Team 协调工具，可直接通过终端命令调度你名下的节点（严禁猜测或访问未授权的其他会话）：",
        f"- 查看当前名下节点: `{cmd} list`",
        "- 给节点派发指令并等待回复（不消耗你的 Token，推荐放后台任务或设长超时；多行/长指令推荐 `--text-file <文件或->` 免引号转义）:",
        f"  `{cmd} send <别名> --text \"你的明确指令\" [--mode send|steer] --wait --timeout 1800`",
        f"  或从文件/stdin 派发: `{cmd} send <别名> --text-file <指令文件或-> [--mode send|steer] --wait --timeout 1800`",
        "- 查看节点状态 / 最近回复 / Git Diff / 更新职责 / 打断:",
        f"  `{cmd} status <别名>` | `{cmd} read <别名> --last 4` | `{cmd} diff <别名>` | `{cmd} role <别名> --text \"更新后的职责\"` | `{cmd} interrupt <别名>`",
    ])
    if team.get("questionPolicy") == "parent_first":
        lines.append(f"- 若子节点返回 `status: \"question\"`，你有权直接代答（不确定再向用户确认）: `{cmd} answer <别名> --call-id <callId> --answer \"你的回答\"`")
    if can_spawn:
        allowed = ", ".join(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
        default_proj = team.get("defaultProject") or node.get("project") or ""
        next_role = "Worker" if depth == 0 else "Sub-agent"
        lines.append(
            f"- 按需动态派生新的 {next_role}（可用 Agent: {allowed}；默认目录: {default_proj or '当前目录'}；建议加 `--role \"负责模块/职责\"` 便于拓扑图与 `list` 展示；可选 `--model` / `--effort` / `--service-tier`；多行/长任务推荐 `--brief-file <文件或->` 免引号转义；所有派生节点默认自动具备完全访问权限，做只读调研/Review 时只需在 `--brief` / `--brief-file` 中要求不改文件即可，切勿降级权限导致节点卡在审批弹窗；请务必用此命令而不是在终端裸跑 claude/codex/agy CLI，这样所有 {next_role} 才会出现在用户的 OneCode 协作树与分屏面板中）:\n"
            f"  `{cmd} spawn --alias <英文或中文角色名> --role \"负责模块/职责\" --agent \"{example_agent}\" --project \"{default_proj}\" [--model <模型>] [--effort <强度>] [--service-tier <档位>] --brief \"自包含的首轮任务\" [--wait]`\n"
            f"  或从文件/stdin 读取任务: `{cmd} spawn --alias <英文或中文角色名> --role \"负责模块/职责\" --agent \"{example_agent}\" --project \"{default_proj}\" --brief-file <任务文件或-> [--wait]`"
        )
    if depth == 0:
        lines.append(f"- 当全部目标验收达标准备收尾汇报时，请调用: `{cmd} done --summary \"简明成果与验证摘要\"`")

    if depth == 0:
        lines.extend([
            "",
            "## 默认协作纪律",
            "1. Lead 专注组织、拆解与验收，不下场包办具体工作：你的核心职责是把握全局目标、拆解子任务、为每个 Worker 划清单一明确的职责与文件边界、并行调度协调与最终质量把关；具体的深度代码检索、编码修改、测试/压测运行与独立 Review 应交由各专业 Worker 执行，避免自己陷入冗长执行细节消耗主上下文（仅做轻量全局摸底、关键分歧核实与最终汇总）。",
            "2. 职责单一明确、分层授权与指令自包含：按需派生各司其职的 Worker（如实现、测试/压测、只读 Review），每个 `--brief` / `--brief-file` / `send` 一次写清「目标、文件/模块边界、验收标准、期望回报格式」，避免多轮拉扯浪费预算。",
            "   - 分工颗粒度与派生授权：轻量独立叶子任务直接扁平拆给 Worker；遇到复杂复合子域（如多文件/多 coredump/多模块并行审计子系统）时，可整块授权给 Domain Worker 允许其自主派生 Sub-agent 分治（Sub-agent 轮数独立计数，不扣减 Lead 主轮数）。**不要无故在指令中对 Worker 下「禁止派生」令**（仅在共享 GPU / 独占分支等真实资源互斥场景才限制派生）。",
            "3. 文件写入防冲突：同一工作目录下禁止多个 Worker 并发修改同一组文件，严禁擅自 `git reset --hard`、切分支或清理他人未提交改动；需要并行大改时明确划分互不重叠的文件清单，或为各 Worker 分配独立目录 / `git worktree`。",
            "4. 独立任务并行推进：互不依赖的子任务（如多模块调研、多 Agent 独立 Review）优先并行派发（可不带 `--wait` 发出后配合 `status` / `read` 回收，或并行后台等待），发现节点跑偏或卡死及时 `interrupt` 并纠偏。",
            "5. 代码 Review 默认多 Agent 交叉验证 & 先核验再验收：",
            "   - 涉及代码 Review / MR 审查 / 缺陷审计任务时，默认至少派生 2 个不同 Agent / 异构模型（从可用 Agent 中选取不同组合，如 Codex + Antigravity / DeepSeek Harness）独立并行只读审查（不提前剧透另一方结论，避免锚定盲从），随后由 Lead 交叉核验：标注「多 Agent 共识问题」与「单侧发现的实证问题」，分歧项对照源码或测试核实后再输出结论。",
            "   - 涉及代码实现/修改任务时，除用 `diff <别名>` 核对实际改动并确认关键测试真实跑过外，默认也应指派与实现者不同 Agent / 模型的独立只读 Reviewer 节点交叉审查 `diff`，确认无遗漏与回归后再调用 `done`。",
            "6. 高风险与模糊点及时升级人类：技术细节与分工问题直接决策或代答；涉及共享 GPU/机器占用、不可逆删除/强推、线上部署重启、需求二义性时，先向用户确认，不要替用户盲猜拍板。",
            "7. 诚实收尾：调用 `done` 与向用户汇报时，明确区分「已实际运行验证通过的项」与「未验证/遗留风险项」，不得伪造测试结果。",
        ])
    else:
        parent_node = next((n for n in nodes if n.get("sessionKey") == node.get("parentKey")), None)
        parent_alias = (parent_node or {}).get("alias") or "Lead"
        lines.extend([
            "",
            build_worker_contract(can_spawn=can_spawn, upward_cmd=cmd, depth=depth, parent_alias=parent_alias),
        ])

    custom_rules = (team.get("customRules") or "").strip()
    if custom_rules:
        lines.extend(["", "## 补充协作约定", custom_rules])

    if direct_children:
        lines.append("")
        lines.append("当前已挂载在你名下的初始节点：")
        for c in direct_children:
            c_role = _resolve_node_role(team, c) or ""
            role_part = f" · 职责: {c_role}" if c_role else ""
            lines.append(f"- 别名 `{c['alias']}` · {c['agent']} · 主机 {c['host']} · 目录 {c.get('project') or '默认'}{role_part}")
    elif depth == 0 and team.get("workerMode") == "auto":
        lines.append("")
        lines.append("当前为【Lead 自主规划模式】：尚未预设固定 Worker。请先快速理解任务与代码库，自行决定需要拆分几个什么角色的 Worker，用 `spawn` 按需创建并推进执行。")

    if user_task:
        lines.append("")
        lines.append("## 任务目标")
        lines.append(user_task)

    return "\n".join(lines)


def _semver_key(path_str):
    m = re.search(r"v?(\d+)\.(\d+)\.(\d+)", path_str)
    if m:
        return (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    return (0, 0, 0)


def _node_supports_sqlite(node_bin):
    try:
        res = subprocess.run(
            [node_bin, "--no-warnings", "-e", "require('node:sqlite')"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        return res.returncode == 0
    except Exception:
        return False


def resolve_node_bin(extra_candidates=None):
    """Find a Node.js executable that supports built-in `node:sqlite` (Node >= 22.5).
    Priority: ONECODE_NODE_BIN -> extra_candidates -> user PATH (`shutil.which("node")`) -> nvm/fnm/volta/local -> system paths."""
    seen = set()
    candidates = []

    def add(p):
        if not p:
            return
        real = os.path.realpath(p) if os.path.exists(p) else p
        if real in seen:
            return
        if os.path.isfile(p) and os.access(p, os.X_OK):
            seen.add(real)
            candidates.append(p)

    env_node = os.getenv("ONECODE_NODE_BIN", "").strip()
    if env_node:
        add(env_node)
    if extra_candidates:
        for c in extra_candidates:
            add(c)
    add(shutil.which("node"))

    home = str(Path.home())
    nvm_nodes = sorted(
        glob.glob(os.path.join(home, ".nvm/versions/node/v*/bin/node"))
        + glob.glob(os.path.join(home, ".fnm/node-versions/v*/installation/bin/node"))
        + glob.glob(os.path.join(home, ".local/share/fnm/node-versions/v*/installation/bin/node"))
        + glob.glob(os.path.join(home, ".asdf/installs/nodejs/*/bin/node")),
        key=_semver_key,
        reverse=True,
    )
    for c in nvm_nodes:
        add(c)
    for c in (
        os.path.join(home, ".volta/bin/node"),
        os.path.join(home, ".local/bin/node"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ):
        add(c)

    checked = []
    for cand in candidates:
        if _node_supports_sqlite(cand):
            return cand
        checked.append(cand)
    raise RuntimeError(
        "未找到支持内置 `node:sqlite`（Node >= 22.5）的 Node.js 可执行文件。"
        + (f" 已检查: {', '.join(checked)}。" if checked else "")
        + " 可通过环境变量 ONECODE_NODE_BIN 指定 Node 22+ 路径。"
    )


class LocalRuntimeAdapter:
    """Talks directly to sibling live.py & host.mjs on this host (zero SSH hops when same-host)."""

    def __init__(self, host_label="local"):
        self.host_label = host_label
        self._live = None
        self._node_bin = None
        self._active_procs = set()
        self._inflight_status = {}

    def _get_live(self):
        if self._live is None:
            import live as live_mod
            self._live = live_mod
        return self._live

    def _get_node_bin(self):
        env_node = os.getenv("ONECODE_NODE_BIN", "").strip()
        if env_node and os.path.isfile(env_node) and os.access(env_node, os.X_OK):
            return env_node
        if self._node_bin and os.path.isfile(self._node_bin):
            return self._node_bin
        self._node_bin = resolve_node_bin()
        return self._node_bin

    @staticmethod
    def _iter_live_session_attrs(live_mod):
        if live_mod is None:
            return
        seen = set()
        candidates = ("_AGY_HTTP_SESSION", "_DSH_SESSION") + tuple(
            name for name in dir(live_mod) if name.endswith("_SESSION") and name.startswith("_")
        )
        for name in candidates:
            if name in seen:
                continue
            seen.add(name)
            sess = getattr(live_mod, name, None)
            if sess is not None and callable(getattr(sess, "close", None)):
                yield name, sess

    def _drop_stale_closed_loop_sessions(self, live_mod):
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        for name, sess in list(self._iter_live_session_attrs(live_mod)):
            if getattr(sess, "closed", False):
                try:
                    setattr(live_mod, name, None)
                except Exception:
                    pass
                continue
            sess_loop = getattr(sess, "_loop", None)
            if sess_loop is not None and sess_loop is not running_loop and sess_loop.is_closed():
                try:
                    setattr(live_mod, name, None)
                except Exception:
                    pass

    async def live_call(self, req):
        live = self._get_live()
        self._drop_stale_closed_loop_sessions(live)
        if isinstance(req, dict) and req.get("op") == "status":
            ag = req.get("agent")
            sid = req.get("id")
            if ag and sid:
                key = (str(ag), str(sid))
                entry = self._inflight_status.get(key)
                if entry is None or entry["task"].done():
                    task = asyncio.create_task(live.dispatch(req, reuse_http=True))
                    entry = {"task": task, "waiters": 0}
                    self._inflight_status[key] = entry

                    def _clear_entry(_t, k=key, e=entry):
                        if self._inflight_status.get(k) is e:
                            self._inflight_status.pop(k, None)
                        if not _t.cancelled():
                            try:
                                _t.exception()
                            except Exception:
                                pass

                    task.add_done_callback(_clear_entry)
                entry["waiters"] += 1
                try:
                    res = await asyncio.shield(entry["task"])
                    return dict(res) if isinstance(res, dict) else res
                except BaseException:
                    if entry["waiters"] <= 1 and not entry["task"].done():
                        entry["task"].cancel()
                        try:
                            await entry["task"]
                        except BaseException:
                            pass
                    raise
                finally:
                    entry["waiters"] = max(0, entry["waiters"] - 1)
        return await live.dispatch(req, reuse_http=True)

    async def host_query(self, req):
        import base64
        b64 = base64.b64encode(json.dumps(req, ensure_ascii=False).encode("utf-8")).decode("ascii")
        node_bin = self._get_node_bin()
        proc = await asyncio.create_subprocess_exec(
            node_bin, "--no-warnings", str(HERE / "host.mjs"), b64,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        self._active_procs.add(proc)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=25)
        except BaseException:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=3)
                except Exception:
                    pass
            raise
        finally:
            self._active_procs.discard(proc)
        if proc.returncode != 0:
            raise RuntimeError((err or out).decode("utf-8", errors="replace").strip() or "host.mjs failed")
        return json.loads(out.decode("utf-8", errors="replace"))

    async def close(self):
        """Close all reused aiohttp.ClientSession instances, in-flight status tasks, and child processes."""
        for entry in list(self._inflight_status.values()):
            task = entry.get("task")
            if task and not task.done():
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
        self._inflight_status.clear()

        for proc in list(self._active_procs):
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=3)
                except Exception:
                    pass
            self._active_procs.discard(proc)

        live_mod = self._live or sys.modules.get("live")
        closed_any = False
        for name, sess in list(self._iter_live_session_attrs(live_mod)):
            try:
                if not getattr(sess, "closed", False):
                    res = sess.close()
                    if asyncio.iscoroutine(res):
                        await res
                    closed_any = True
            except Exception:
                pass
            try:
                setattr(live_mod, name, None)
            except Exception:
                pass
        if closed_any:
            await asyncio.sleep(0)


class TeamEngine:
    """Core state machine for Agent Teams (pure async, easily unit-testable with mock runtime)."""

    def __init__(self, runtime, base_url, host_label="local", state=None, *, code_hash=None, boot_id=None, engine_dir=None):
        self.runtime = runtime
        self.base_url = base_url.rstrip("/")
        self.host_label = host_label
        self.state = state if state is not None else load_state()
        self.engine_dir = Path(engine_dir) if engine_dir else HERE
        self.code_hash = code_hash or compute_code_hash(self.engine_dir)
        self.boot_id = boot_id or ("b-" + secrets.token_hex(6))
        self._lock = asyncio.Lock()
        self._draining = False
        self._drain_event = asyncio.Event()
        self._inflight_writes = 0
        self._writes_idle = asyncio.Event()
        self._writes_idle.set()
        self._active_waits = 0
        self._active_wait_counts = {}
        self._wait_poll_state = {}
        self._wait_poll_min = WAIT_POLL_MIN_SECONDS
        self._wait_poll_step = WAIT_POLL_STEP_SECONDS
        self._wait_poll_max = WAIT_POLL_MAX_SECONDS
        self._last_persisted_digest = None
        self._persist_writes = 0
        self._last_dsh_sync_at = {}
        self._last_reconcile_at = 0.0
        self._upward_drain_event = asyncio.Event()
        self._upward_poll_interval = UPWARD_DRAIN_POLL_SECONDS
        if self._has_pending_upward_queue():
            self._upward_drain_event.set()

    async def close(self):
        """Release all runtime HTTP sessions / child handles cleanly (idempotent)."""
        self._wait_poll_state.clear()
        self._active_wait_counts.clear()
        close_fn = getattr(self.runtime, "close", None)
        if callable(close_fn):
            res = close_fn()
            if asyncio.iscoroutine(res):
                await res

    def _prune_wait_poll_state(self):
        if not self._wait_poll_state:
            return
        now_m = time.monotonic()
        expired = [
            did for did, st in self._wait_poll_state.items()
            if (now_m - float(st.get("ts") or 0.0)) > WAIT_POLL_STATE_TTL_SECONDS
            and not self._active_wait_counts.get(did)
        ]
        for did in expired:
            self._wait_poll_state.pop(did, None)
        if len(self._wait_poll_state) > WAIT_POLL_STATE_MAX_ENTRIES:
            ordered = sorted(self._wait_poll_state.items(), key=lambda kv: float(kv[1].get("ts") or 0.0))
            for did, _ in ordered[:-WAIT_POLL_STATE_MAX_ENTRIES]:
                if not self._active_wait_counts.get(did):
                    self._wait_poll_state.pop(did, None)

    def _settle_team_dispatches(self, team, *, target_status, settle_statuses, cur_ts=None):
        """Transition residual active dispatches on a completed/paused team so they never linger or spin."""
        ts = cur_ts if cur_ts is not None else now_ms()
        changed = False
        for d in (team.get("dispatches") or []):
            if not isinstance(d, dict):
                continue
            if d.get("status") in settle_statuses:
                d["status"] = target_status
                if not d.get("finishedAt"):
                    d["finishedAt"] = ts
                self._wait_poll_state.pop(d.get("id") or "", None)
                changed = True
        if changed:
            self._trim_dispatches(team)
        return changed

    def reconcile_stale_state(self, *, now_ts=None):
        """Clean residual active dispatches on completed/paused/archived teams, expire >24h orphan active dispatches, and prune old dedup/timestamp tables."""
        cur_ts = now_ts if now_ts is not None else now_ms()
        changed = False
        teams = self.state.get("teams") or {}
        for team in teams.values():
            if not isinstance(team, dict):
                continue
            team_changed = False
            # 1. Prune expired requestDedup across ALL teams (including completed old teams)
            dedup = team.get("requestDedup")
            if isinstance(dedup, dict) and dedup:
                before_len = len(dedup)
                self._prune_dedup(team)
                if len(team.get("requestDedup") or {}) != before_len:
                    team_changed = True
            # 2. Prune expired upwardTimestamps window
            u_ts = team.get("upwardTimestamps")
            if isinstance(u_ts, list) and u_ts:
                fresh = [int(t) for t in u_ts if (cur_ts - int(t)) < UPWARD_UNLIMITED_WINDOW_MS]
                if len(fresh) != len(u_ts):
                    team["upwardTimestamps"] = fresh
                    team_changed = True
            # 3. Settle stale residual active dispatches
            t_status = team.get("status")
            if t_status == "completed" or team.get("archived"):
                if self._settle_team_dispatches(
                    team,
                    target_status="completed",
                    settle_statuses=("submitting", "running", "question"),
                    cur_ts=cur_ts,
                ):
                    team_changed = True
            elif t_status == "paused":
                if self._settle_team_dispatches(
                    team,
                    target_status="paused",
                    settle_statuses=("submitting", "running"),
                    cur_ts=cur_ts,
                ):
                    team_changed = True
            else:
                stale_settled = False
                for d in (team.get("dispatches") or []):
                    if not isinstance(d, dict):
                        continue
                    if d.get("status") not in ("submitting", "running", "question"):
                        continue
                    did = d.get("id") or ""
                    if self._active_wait_counts.get(did):
                        continue
                    started_at = int(d.get("startedAt") or 0)
                    if started_at > 0 and (cur_ts - started_at) >= STALE_ACTIVE_DISPATCH_MS:
                        d["status"] = "timeout"
                        d["finishedAt"] = cur_ts
                        self._wait_poll_state.pop(did, None)
                        stale_settled = True
                if stale_settled:
                    self._trim_dispatches(team)
                    team_changed = True
            if team_changed:
                changed = True
        self._prune_wait_poll_state()
        self._last_reconcile_at = time.monotonic()
        return changed

    @asynccontextmanager
    async def _write_guard(self, allow_nested=False):
        if not allow_nested and self._draining:
            raise DaemonReloadingError("daemon_reloading")
        self._inflight_writes += 1
        self._writes_idle.clear()
        try:
            yield
        finally:
            self._inflight_writes -= 1
            if self._inflight_writes <= 0:
                self._inflight_writes = 0
                self._writes_idle.set()

    async def begin_drain(self, timeout=25.0):
        """Enter draining mode: wake all /node/wait slices immediately and wait for inflight writes to finish."""
        self._draining = True
        self._drain_event.set()
        drained = True
        if self._inflight_writes > 0:
            try:
                await asyncio.wait_for(self._writes_idle.wait(), timeout=max(0.5, float(timeout)))
            except asyncio.TimeoutError:
                drained = False
        try:
            self._persist()
        except Exception:
            pass
        return drained

    async def _sleep_or_drain(self, seconds):
        if self._drain_event.is_set():
            return True
        if seconds <= 0:
            return False
        try:
            await asyncio.wait_for(self._drain_event.wait(), timeout=seconds)
            return True
        except asyncio.TimeoutError:
            return False

    def _persist(self, *, force=False):
        payload = json.dumps(self.state, ensure_ascii=False, separators=(",", ":"))
        digest = hashlib.sha256(payload.encode("utf-8")).digest()
        if not force and self._last_persisted_digest == digest and STATE_FILE.exists():
            return False
        save_state(self.state, serialized=payload)
        self._last_persisted_digest = digest
        self._persist_writes += 1
        return True

    def _public_node(self, team, node):
        pub = {k: v for k, v in node.items() if k != "token"}
        resolved_role = _resolve_node_role(team, node)
        if resolved_role is None:
            pub.pop("role", None)
        else:
            pub["role"] = resolved_role
        return pub

    def _public_team(self, team):
        # Strip secret node tokens and internal tables before returning team metadata to UI/admin callers
        nodes = [self._public_node(team, n) for n in team.get("nodes", [])]
        hidden = ("requestDedup", "upwardRate", "upwardTimestamps")
        base = {k: v for k, v in team.items() if k not in hidden}
        return {
            **base,
            "allowedAgents": list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS),
            "workerModelDefaults": dict(team.get("workerModelDefaults") or {}),
            "maxNodes": team.get("maxNodes"),
            "maxDepth": int(team.get("maxDepth") or 2),
            "subagentTurns": int(team.get("subagentTurns") or 0),
            "upwardMessages": int(team.get("upwardMessages") or 0),
            "pendingUpwardCount": len(team.get("upwardQueue") or []),
            "nodes": nodes,
        }

    def _sync_dsh_subagents(self, team):
        """Auto-discover native DSH subagent/workflow child sessions spawned by any DSH node in the team."""
        dsh_home = Path(os.getenv("DSH_HOME") or (Path.home() / ".dsh"))
        proj_dir = dsh_home / "storages" / "session_projcache" / "sessions"
        if not proj_dir.is_dir():
            return False
        changed = False
        existing_keys = {n["sessionKey"] for n in team.get("nodes", [])}
        # Walk iteratively so nested DSH subagents (Lead -> Subagent -> Sub-subagent) are also discovered
        idx = 0
        while idx < len(team.get("nodes", [])):
            node = team["nodes"][idx]
            idx += 1
            if node.get("agent") != "DeepSeek Harness" or len(team["nodes"]) >= 24:
                continue
            pfile = proj_dir / (node["sessionId"] + ".json")
            if not pfile.is_file():
                continue
            try:
                rows = json.loads(pfile.read_text(encoding="utf-8")).get("record", {}).get("rows", {})
                vals = ((rows.get("subagentCatalog") or {}).get("val") or {}).get("head", {}).get("values") or []
            except Exception:
                continue
            for entry in vals:
                if not isinstance(entry, dict):
                    continue
                cid = str(entry.get("childId") or "").strip()
                if not cid:
                    continue
                sk = session_key(team["host"], "DeepSeek Harness", cid)
                if sk in existing_keys:
                    continue
                # Verify session exists on disk before adding
                if not (proj_dir / (cid + ".json")).is_file() and not list((dsh_home / "sessions").glob("*/" + cid)):
                    continue
                label = str(entry.get("label") or cid[:10]).strip()[:32]
                # Ensure unique alias among siblings
                base_alias = label
                final_alias = base_alias
                n_idx = 2
                sib_aliases = {n["alias"].lower() for n in team["nodes"] if n.get("parentKey") == node["sessionKey"]}
                while final_alias.lower() in sib_aliases:
                    final_alias = f"{base_alias}-{n_idx}"
                    n_idx += 1
                new_node = {
                    "sessionKey": sk,
                    "host": team["host"],
                    "agent": "DeepSeek Harness",
                    "sessionId": cid,
                    "alias": final_alias,
                    "parentKey": node["sessionKey"],
                    "depth": node["depth"] + 1,
                    "project": node.get("project") or team.get("defaultProject") or "",
                    "allowSubspawn": False,
                    "nativeSubagent": True,
                    "addedAt": int(entry.get("childCreatedAt") or now_ms()),
                }
                team["nodes"].append(new_node)
                existing_keys.add(sk)
                team["updatedAt"] = now_ms()
                changed = True
        return changed

    def list_teams(self):
        dirty = False
        now_m = time.monotonic()
        if (now_m - self._last_reconcile_at) >= RECONCILE_MIN_INTERVAL_S:
            if self.reconcile_stale_state():
                dirty = True
        for tid, t in (self.state.get("teams") or {}).items():
            if not isinstance(t, dict) or t.get("status") != "active":
                continue
            last_sync = self._last_dsh_sync_at.get(tid, 0.0)
            if (now_m - last_sync) >= DSH_SYNC_MIN_INTERVAL_S:
                self._last_dsh_sync_at[tid] = now_m
                if self._sync_dsh_subagents(t):
                    dirty = True
        if dirty:
            self._persist()
        teams = list(self.state.get("teams", {}).values())
        teams.sort(key=lambda t: t.get("updatedAt", 0), reverse=True)
        return [self._public_team(t) for t in teams]

    def set_webhooks(self, urls):
        self.state["webhooks"] = [u.strip() for u in (urls or []) if isinstance(u, str) and u.strip()]
        self._persist()
        return {"ok": True, "count": len(self.state["webhooks"])}

    async def set_webhooks_guarded(self, urls):
        async with self._write_guard():
            async with self._lock:
                return self.set_webhooks(urls)

    def _find_by_token(self, token):
        for team in self.state.get("teams", {}).values():
            for node in team.get("nodes", []):
                if node.get("token") and secrets.compare_digest(node["token"], token):
                    return team, node
        return None, None

    def _find_child(self, team, parent_key, alias):
        needle = (alias or "").strip().lower()
        for n in team.get("nodes", []):
            if n.get("parentKey") == parent_key and n.get("alias", "").strip().lower() == needle:
                return n
        # Fallback: match by sessionId or partial alias within direct children
        for n in team.get("nodes", []):
            if n.get("parentKey") == parent_key and (n.get("sessionId") == alias or needle in n.get("alias", "").lower()):
                return n
        return None

    def _resolve_send_target(self, team, sender_node, alias):
        """Resolve send target: direct child (downward) first, then direct parent / Lead (upward) for depth >= 1."""
        child = self._find_child(team, sender_node["sessionKey"], alias)
        if child:
            return child, "downward"
        if sender_node.get("depth", 0) < 1:
            return None, None
        needle = (alias or "").strip().lower()
        if not needle:
            return None, None
        nodes = team.get("nodes") or []
        parent_node = next((n for n in nodes if n["sessionKey"] == sender_node.get("parentKey")), None)
        lead_node = next((n for n in nodes if n["sessionKey"] == team.get("rootKey")), None)
        if not lead_node:
            lead_node = next((n for n in nodes if n.get("depth") == 0), None)
        if parent_node:
            parent_alias_low = (parent_node.get("alias") or "").strip().lower()
            if needle in ("parent", "上级") or (parent_alias_low and needle == parent_alias_low):
                return parent_node, "upward"
        if lead_node:
            lead_alias_low = (lead_node.get("alias") or "lead").strip().lower()
            if needle == "lead" or (lead_alias_low and needle == lead_alias_low):
                return lead_node, "upward"
        return None, None

    def _has_active_downward_dispatch(self, team, from_key, to_key):
        for d in (team.get("dispatches") or []):
            if (
                d.get("direction", "downward") == "downward"
                and d.get("fromKey") == from_key
                and d.get("toKey") == to_key
                and d.get("status") in ("submitting", "running")
            ):
                return True
        return False

    def _reset_upward_consecutive(self, team, node_key):
        if not node_key:
            return
        rate = team.get("upwardRate")
        if isinstance(rate, dict) and isinstance(rate.get(node_key), dict):
            rate[node_key]["consecutive"] = 0

    def _has_pending_upward_queue(self):
        for team in (self.state or {}).get("teams", {}).values():
            if not isinstance(team, dict) or team.get("status") == "paused":
                continue
            if team.get("upwardQueue"):
                return True
        return False

    def _format_upward_single(self, from_alias, raw_text, urgent=False):
        tag = "紧急成员上报" if urgent else "成员上报"
        return f"[OneCode Team · From「{from_alias}」· {tag}]\n{raw_text}"

    def _format_upward_batch(self, batch):
        if len(batch) == 1:
            item = batch[0]
            return self._format_upward_single(item["fromAlias"], item["text"], urgent=(item.get("priority") == "urgent"))
        lines = [f"[OneCode Team · 成员上报汇总（{len(batch)} 条）]"]
        for i, item in enumerate(batch, 1):
            urg = " · 紧急" if item.get("priority") == "urgent" else ""
            lines.append(f"\n### {i}. [From「{item['fromAlias']}」{urg}]\n{item['text']}")
        return "\n".join(lines)

    def _has_ancestor(self, team, start_key, candidate_key):
        cur = start_key
        seen = set()
        by_key = {n["sessionKey"]: n for n in team.get("nodes", [])}
        while cur and cur not in seen:
            if cur == candidate_key:
                return True
            seen.add(cur)
            cur = (by_key.get(cur) or {}).get("parentKey")
        return False

    def _add_node(self, team, *, host, agent, session_id, alias, parent_key, depth, project="", allow_subspawn=True, default_options=None, new_session=False, role=""):
        sk = session_key(host, agent, session_id)
        if any(n["sessionKey"] == sk for n in team["nodes"]):
            raise ValueError(f"会话 {session_id} 已经在该 Agent Team 中")
        if parent_key and self._has_ancestor(team, parent_key, sk):
            raise ValueError("不能将祖先节点绑定为子节点（禁止成环）")
        if _is_node_limit_reached(team):
            raise ValueError(f"已达整树节点上限（{team['maxNodes']} 个）")
        if depth > team["maxDepth"]:
            raise ValueError(f"超出最大递归层级限制（最大 {team['maxDepth']} 层）")
        # Ensure unique alias among siblings
        base_alias = (alias or ("Lead" if depth == 0 else "Worker")).strip()
        final_alias = base_alias
        idx = 2
        existing = {n["alias"].lower() for n in team["nodes"] if n.get("parentKey") == parent_key}
        while final_alias.lower() in existing:
            final_alias = f"{base_alias}-{idx}"
            idx += 1
        tok = secrets.token_urlsafe(32)
        node = {
            "sessionKey": sk,
            "host": host,
            "agent": agent,
            "sessionId": session_id,
            "alias": final_alias,
            "parentKey": parent_key,
            "depth": depth,
            "project": project,
            "allowSubspawn": bool(allow_subspawn) and depth < team["maxDepth"],
            "token": tok,
            "addedAt": now_ms(),
        }
        cleaned_role = _clean_role(role)
        if cleaned_role:
            node["role"] = cleaned_role
        options = default_options if isinstance(default_options, dict) else {}
        turn_options = {k: options[k] for k in ("provider", "model", "effort", "serviceTier") if options.get(k)}
        # Antigravity StartCascade creates an empty cascade and applies permissionConfig on the first user message.
        if agent == "Antigravity" and new_session:
            turn_options["permission"] = options.get("permission") or "danger-full-access"
        if turn_options:
            node["defaultOptions"] = turn_options
        tf = write_node_token_file(team["id"], sk, self.base_url, tok, final_alias)
        node["tokenFile"] = tf
        team["nodes"].append(node)
        team["updatedAt"] = now_ms()
        return node

    async def create_team(self, cfg):
        async with self._write_guard():
            return await self._create_team_inner(cfg)

    async def _create_team_inner(self, cfg):
        install_cli()
        team_id = "team-" + secrets.token_hex(6)
        host = cfg.get("host") or self.host_label
        lead_cfg = cfg.get("lead") or {}
        lead_agent = lead_cfg.get("agent") or "DeepSeek Harness"
        lead_project = lead_cfg.get("project") or ""
        lead_options = dict(lead_cfg.get("options") or {})
        lead_create_opts = {**lead_options, "permission": lead_options.get("permission") or "danger-full-access"}
        max_turns = cfg.get("maxTurns")
        if max_turns is not None:
            max_turns = max(1, int(max_turns))
        max_depth = max(1, min(3, int(cfg.get("maxDepth", 2))))
        if cfg.get("unlimitedNodes") is True or ("maxNodes" in cfg and cfg.get("maxNodes") is None):
            max_nodes = None
        else:
            raw_mn = cfg.get("maxNodes", 16)
            if isinstance(raw_mn, bool) or not isinstance(raw_mn, int):
                raise ValueError("maxNodes 必须为整数或 null")
            max_nodes = max(2, min(MAX_FINITE_NODES, raw_mn))
        allow_subspawn = cfg.get("allowSubspawn", True)
        worker_mode = cfg.get("workerMode") or "auto"
        allowed_agents = (
            _sanitize_allowed_agents(cfg["allowedAgents"])
            if "allowedAgents" in cfg and cfg["allowedAgents"] is not None
            else list(DEFAULT_ALLOWED_AGENTS)
        )
        worker_model_defaults = _sanitize_worker_model_defaults(cfg.get("workerModelDefaults") or {})
        question_policy = cfg.get("questionPolicy") or "parent_first"
        title = (cfg.get("title") or "").strip() or (cfg.get("task") or "Agent Team").strip().splitlines()[0][:48]

        # 1. Create or reuse Lead session
        lead_sid = lead_cfg.get("sessionId")
        if not lead_sid:
            created = await self.runtime.live_call({
                "op": "create",
                "agent": lead_agent,
                "project": lead_project,
                "text": "",
                "options": lead_create_opts,
                "localDesktop": host == "local",
            })
            lead_sid = created["id"]
            lead_project = created.get("project") or lead_project
            try:
                await self.runtime.live_call({"op": "rename", "agent": lead_agent, "id": lead_sid, "title": title})
            except Exception:
                pass

        team = {
            "id": team_id,
            "title": title,
            "host": host,
            "rootKey": session_key(host, lead_agent, lead_sid),
            "status": "active",
            "workerMode": worker_mode,
            "allowedAgents": allowed_agents,
            "workerModelDefaults": worker_model_defaults,
            "defaultProject": lead_project,
            "nodes": [],
            "dispatches": [],
            "upwardQueue": [],
            "upwardMessages": 0,
            "upwardRate": {},
            "upwardTimestamps": [],
            "requestDedup": {},
            "maxTurns": max_turns,
            "usedTurns": 0,
            "subagentTurns": 0,
            "maxDepth": max_depth,
            "maxNodes": max_nodes,
            "allowSubspawn": bool(allow_subspawn),
            "questionPolicy": question_policy,
            "createdAt": now_ms(),
            "updatedAt": now_ms(),
        }

        lead_node = self._add_node(
            team,
            host=host,
            agent=lead_agent,
            session_id=lead_sid,
            alias="Lead",
            parent_key=None,
            depth=0,
            project=lead_project,
            allow_subspawn=True,
            default_options=lead_options,
            new_session=not lead_cfg.get("sessionId"),
            role=lead_cfg.get("role") or "",
        )

        # 2. Bind existing or pre-create initial Workers
        for w in (cfg.get("workers") or []):
            w_host = w.get("host") or host
            w_agent = w.get("agent") or "Codex"
            w_proj = w.get("project") or lead_project
            w_alias = w.get("alias") or w_agent
            w_sid = w.get("sessionId")
            w_opts = {**(worker_model_defaults.get(w_agent) or {}), **(w.get("options") or {})}
            w_create_opts = {**w_opts, "permission": w_opts.get("permission") or "danger-full-access"}
            if not w_sid:
                w_created = await self.runtime.live_call({
                    "op": "create",
                    "agent": w_agent,
                    "project": w_proj,
                    "text": "",
                    "options": w_create_opts,
                    "localDesktop": w_host == "local",
                })
                w_sid = w_created["id"]
                w_proj = w_created.get("project") or w_proj
                try:
                    await self.runtime.live_call({"op": "rename", "agent": w_agent, "id": w_sid, "title": f"{w_alias} · {title[:24]}"})
                except Exception:
                    pass
            self._add_node(
                team,
                host=w_host,
                agent=w_agent,
                session_id=w_sid,
                alias=w_alias,
                parent_key=lead_node["sessionKey"],
                depth=1,
                project=w_proj,
                allow_subspawn=allow_subspawn,
                default_options=w_opts if not w.get("sessionId") else None,
                new_session=not w.get("sessionId"),
                role=w.get("role") or "",
            )

        async with self._lock:
            self.state["teams"][team_id] = team
            self._persist()

        # 3. Kick off Lead with the structured mission brief & scoped tool instructions
        user_task = (cfg.get("task") or "").strip()
        if user_task or not lead_cfg.get("sessionId"):
            brief = build_agent_briefing(team, lead_node, str(CLI_PATH), lead_node["tokenFile"], user_task)
            await self.runtime.live_call({
                "op": "send",
                "agent": lead_agent,
                "id": lead_sid,
                "text": brief,
                "options": lead_node.get("defaultOptions"),
            })
            if lead_node.get("defaultOptions"):
                lead_node["optionsApplied"] = True
                self._persist()

        return self._public_team(team)

    async def add_member(self, team_id, parent_key, w):
        async with self._write_guard():
            return await self._add_member_inner(team_id, parent_key, w)

    async def _add_member_inner(self, team_id, parent_key, w):
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            parent = next((n for n in team["nodes"] if n["sessionKey"] == parent_key), None)
            if not parent:
                parent = next((n for n in team["nodes"] if n["sessionKey"] == team["rootKey"]), None)
            if not parent:
                raise ValueError("找不到父节点")
            depth = parent["depth"] + 1
            if depth > team["maxDepth"]:
                raise ValueError(f"超出最大递归层级限制（最大 {team['maxDepth']} 层）")
            if _is_node_limit_reached(team):
                raise ValueError(f"已达整树节点上限（{team['maxNodes']} 个）")
            w_host = w.get("host") or team["host"]
            w_agent = (w.get("agent") or "Codex").strip() or "Codex"
            w_proj = w.get("project") or team.get("defaultProject") or ""
            base_alias = (w.get("alias") or w_agent).strip() or w_agent
            w_sid = w.get("sessionId")
            if w_sid:
                sk_check = session_key(w_host, w_agent, w_sid)
                if any(n["sessionKey"] == sk_check for n in team["nodes"]):
                    raise ValueError(f"会话 {w_sid} 已经在该 Agent Team 中")
                if parent["sessionKey"] and self._has_ancestor(team, parent["sessionKey"], sk_check):
                    raise ValueError("不能将祖先节点绑定为子节点（禁止成环）")
            # Pre-resolve unique sibling alias before creating a backend session
            existing_aliases = {
                n["alias"].lower() for n in team["nodes"] if n.get("parentKey") == parent["sessionKey"]
            }
            w_alias = base_alias
            alias_idx = 2
            while w_alias.lower() in existing_aliases:
                w_alias = f"{base_alias}-{alias_idx}"
                alias_idx += 1
            defaults = dict((team.get("workerModelDefaults") or {}).get(w_agent) or {})
        explicit_opts = {
            k.strip(): v.strip() if isinstance(v, str) else v
            for k, v in (w.get("options") or {}).items()
            if isinstance(k, str) and k.strip() and v is not None and (not isinstance(v, str) or v.strip())
        }
        w_opts = {**defaults, **explicit_opts}
        if not w_sid:
            w_create_opts = {**w_opts, "permission": w_opts.get("permission") or "danger-full-access"}
            w_created = await self.runtime.live_call({
                "op": "create",
                "agent": w_agent,
                "project": w_proj,
                "text": "",
                "options": w_create_opts,
                "localDesktop": w_host == "local",
            })
            w_sid = w_created["id"]
            w_proj = w_created.get("project") or w_proj
        async with self._lock:
            self._add_node(
                team,
                host=w_host,
                agent=w_agent,
                session_id=w_sid,
                alias=w_alias,
                parent_key=parent["sessionKey"],
                depth=depth,
                project=w_proj,
                allow_subspawn=team.get("allowSubspawn", True),
                default_options=w_opts if not w.get("sessionId") else None,
                new_session=not w.get("sessionId"),
                role=w.get("role") or "",
            )
            self._persist()
            return self._public_team(team)

    async def update_config(self, team_id, body):
        if not isinstance(body, dict):
            raise ValueError("配置参数必须为对象")
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")

                new_allowed = None
                if "allowedAgents" in body:
                    new_allowed = _sanitize_allowed_agents(body.get("allowedAgents"))

                new_defaults = None
                if "workerModelDefaults" in body and body.get("workerModelDefaults") is not None:
                    new_defaults = _sanitize_worker_model_defaults(
                        body.get("workerModelDefaults"),
                        existing=team.get("workerModelDefaults") or {},
                    )

                has_max_nodes_update = False
                new_max_nodes = team.get("maxNodes")
                if body.get("unlimitedNodes") is True:
                    has_max_nodes_update = True
                    new_max_nodes = None
                elif "maxNodes" in body:
                    raw_mn = body.get("maxNodes")
                    has_max_nodes_update = True
                    if raw_mn is None:
                        new_max_nodes = None
                    elif isinstance(raw_mn, bool) or not isinstance(raw_mn, int):
                        raise ValueError("maxNodes 必须为整数或 null")
                    else:
                        min_allowed = max(2, len(team.get("nodes") or []))
                        new_max_nodes = max(min_allowed, min(MAX_FINITE_NODES, raw_mn))

                has_max_depth_update = False
                new_max_depth = team.get("maxDepth")
                if "maxDepth" in body and body.get("maxDepth") is not None:
                    raw_md = body.get("maxDepth")
                    if isinstance(raw_md, bool) or not isinstance(raw_md, int):
                        raise ValueError("maxDepth 必须为 1 到 3 的整数")
                    has_max_depth_update = True
                    new_max_depth = max(1, min(3, raw_md))

                if new_allowed is not None:
                    team["allowedAgents"] = new_allowed
                if new_defaults is not None:
                    team["workerModelDefaults"] = new_defaults
                if has_max_nodes_update:
                    team["maxNodes"] = new_max_nodes
                if has_max_depth_update:
                    team["maxDepth"] = new_max_depth
                    allow_sub = bool(team.get("allowSubspawn", True))
                    for n in team.get("nodes") or []:
                        if n.get("nativeSubagent"):
                            continue
                        depth_val = int(n.get("depth") or 0)
                        n["allowSubspawn"] = (depth_val == 0 or allow_sub) and depth_val < new_max_depth

                team["updatedAt"] = now_ms()
                self._persist()
                return self._public_team(team)

    async def update_member(self, team_id, session_key_val="", *, alias="", role=""):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                target = None
                sk_clean = (session_key_val or "").strip()
                alias_clean = (alias or "").strip().lower()
                if sk_clean:
                    target = next((n for n in team["nodes"] if n["sessionKey"] == sk_clean), None)
                elif alias_clean:
                    target = next((n for n in team["nodes"] if (n.get("alias") or "").strip().lower() == alias_clean), None)
                if not target:
                    raise ValueError("找不到目标节点")
                cleaned = _clean_role(role)
                target["role"] = cleaned
                team["updatedAt"] = now_ms()
                self._persist()
                return {"ok": True, "team": self._public_team(team), "node": self._public_node(team, target)}

    async def remove_member(self, team_id, member_key):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                if member_key == team["rootKey"]:
                    raise ValueError("不能解绑 Lead 根节点，如需结束请删除或暂停整棵协作树")
                # Remove target and its descendants cleanly
                to_drop = {member_key}
                changed = True
                while changed:
                    changed = False
                    for n in team["nodes"]:
                        if n.get("parentKey") in to_drop and n["sessionKey"] not in to_drop:
                            to_drop.add(n["sessionKey"])
                            changed = True
                team["nodes"] = [n for n in team["nodes"] if n["sessionKey"] not in to_drop]
                if team.get("upwardQueue"):
                    dropped_q = [q for q in team["upwardQueue"] if q.get("fromKey") in to_drop or q.get("toKey") in to_drop]
                    if dropped_q:
                        dropped_dids = {q.get("dispatchId") for q in dropped_q}
                        team["upwardQueue"] = [
                            q for q in team["upwardQueue"]
                            if q.get("fromKey") not in to_drop and q.get("toKey") not in to_drop
                        ]
                        for d in (team.get("dispatches") or []):
                            if d.get("id") in dropped_dids and d.get("status") in ACTIVE_DISPATCH_STATUSES:
                                d["status"] = "failed"
                                d["error"] = "关联成员已移除"
                                d["finishedAt"] = now_ms()
                        self._trim_dispatches(team)
                team["updatedAt"] = now_ms()
                self._persist()
                return self._public_team(team)

    async def pause_team(self, team_id):
        """Hard-interrupt pause: freeze tokens immediately AND interrupt every node in the tree."""
        async with self._write_guard():
            return await self._pause_team_inner(team_id)

    async def _pause_team_inner(self, team_id):
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            ts = now_ms()
            team["status"] = "paused"
            team["updatedAt"] = ts
            self._settle_team_dispatches(
                team,
                target_status="paused",
                settle_statuses=("submitting", "running"),
                cur_ts=ts,
            )
            nodes = list(team["nodes"])
            self._persist()

        interrupted = []
        async def stop_one(n):
            try:
                await asyncio.wait_for(
                    self.runtime.live_call({"op": "interrupt", "agent": n["agent"], "id": n["sessionId"]}),
                    8,
                )
                interrupted.append(n["alias"])
            except Exception:
                pass

        await asyncio.gather(*(stop_one(n) for n in nodes))
        return {"team": self._public_team(team), "interrupted": interrupted}

    async def resume_team(self, team_id):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                team["status"] = "active"
                team["updatedAt"] = now_ms()
                self._persist()
                if team.get("upwardQueue"):
                    self._upward_drain_event.set()
                return self._public_team(team)

    async def extend_turns(self, team_id, delta=20, *, unlimited_turns=False):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                if unlimited_turns:
                    team["maxTurns"] = None
                    team.pop("maxSubagentTurns", None)
                else:
                    step = int(delta)
                    if step <= 0:
                        raise ValueError("续轮数必须大于 0")
                    if team["maxTurns"] is not None:
                        team["maxTurns"] += step
                if team.get("status") in ("paused", "completed", "exhausted"):
                    team["status"] = "active"
                for stale_key in ("exhaustedAt", "exhaustedReason", "budgetExceeded"):
                    team.pop(stale_key, None)
                team["updatedAt"] = now_ms()
                self._persist()
                if team.get("upwardQueue"):
                    self._upward_drain_event.set()
                return self._public_team(team)

    async def extend_nodes(self, team_id, delta=8):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                if team.get("maxNodes") is not None:
                    step = int(delta)
                    if step <= 0:
                        raise ValueError("扩容节点数必须大于 0")
                    cur = int(team["maxNodes"])
                    node_len = len(team.get("nodes") or [])
                    team["maxNodes"] = max(node_len, min(MAX_FINITE_NODES, max(node_len + 1, cur + step)))
                team["updatedAt"] = now_ms()
                self._persist()
                return self._public_team(team)

    async def rename_team(self, team_id, title):
        clean = (title or "").strip()
        if not clean:
            raise ValueError("名称不能为空")
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].get(team_id)
                if not team:
                    raise ValueError("协作树不存在")
                team["title"] = clean[:80]
                team["updatedAt"] = now_ms()
                self._persist()
                return self._public_team(team)

    async def delete_team(self, team_id):
        async with self._write_guard():
            async with self._lock:
                team = self.state["teams"].pop(team_id, None)
                if team:
                    for n in team.get("nodes", []):
                        tf = n.get("tokenFile")
                        if tf:
                            try:
                                Path(tf).unlink(missing_ok=True)
                            except OSError:
                                pass
                    self._persist()
        return {"ok": True}

    # --- Scoped Node API (called by Lead / Worker via onecode-orch CLI) ---

    def _check_turn_budget(self, team, child_depth):
        if child_depth >= 2:
            sub_turns = int(team.get("subagentTurns") or 0)
            max_sub = _max_subagent_turns(team)
            if max_sub is not None and sub_turns >= max_sub:
                return {
                    "ok": False,
                    "status": "subagent_turn_budget_exhausted",
                    "error": "subagent_turn_budget_exhausted",
                    "subagentTurns": sub_turns,
                    "maxSubagentTurns": max_sub,
                    "message": f"已达 Sub-agent 独立轮数上限（{sub_turns}/{max_sub}），请先收敛汇总或由用户续轮。",
                }
            return None
        if team["maxTurns"] is not None and team["usedTurns"] >= team["maxTurns"]:
            send_webhook_sync(
                self.state.get("webhooks"),
                f"Agent Team 达到轮数上限：{team['title']}",
                f"已完成 {team['usedTurns']}/{team['maxTurns']} 轮协作",
                "请打开 OneCode 查看成果，或点「+ 续 20 轮」继续推进。",
                urgent=True,
            )
            return {
                "ok": False,
                "status": "budget_exceeded",
                "error": "budget_exceeded",
                "message": f"已达协作轮数上限（{team['usedTurns']}/{team['maxTurns']}），请向用户汇总当前进展并等待续轮。",
            }
        return None

    def _consume_turn_budget(self, team, child_depth):
        if child_depth >= 2:
            team["subagentTurns"] = int(team.get("subagentTurns") or 0) + 1
            return team["subagentTurns"]
        team["usedTurns"] += 1
        return team["usedTurns"]

    def _trim_dispatches(self, team):
        dispatches = team.get("dispatches") or []
        term_indices = [i for i, d in enumerate(dispatches) if d.get("status") not in ACTIVE_DISPATCH_STATUSES]
        if len(term_indices) > 20:
            term_by_recency = sorted(
                term_indices,
                key=lambda i: (int(dispatches[i].get("finishedAt") or dispatches[i].get("startedAt") or 0), i),
            )
            drop_indices = set(term_by_recency[:-40]) if len(term_by_recency) > 40 else set()
            strip_reply_indices = set(term_by_recency[:-20])
        else:
            drop_indices = set()
            strip_reply_indices = set()
        kept = []
        for i, d in enumerate(dispatches):
            if i in drop_indices:
                continue
            if i in strip_reply_indices and "replyText" in d:
                d.pop("replyText", None)
            kept.append(d)
        team["dispatches"] = kept

    def _prune_dedup(self, team):
        dedup = team.get("requestDedup")
        if not isinstance(dedup, dict):
            team["requestDedup"] = {}
            return team["requestDedup"]
        cutoff = now_ms() - DEDUP_TTL_MS
        items = [
            (k, v) for k, v in dedup.items()
            if isinstance(v, dict) and (v.get("createdAt") or 0) >= cutoff
        ]
        items.sort(key=lambda kv: kv[1].get("createdAt") or 0)
        if len(items) > DEDUP_MAX_ENTRIES:
            items = items[-DEDUP_MAX_ENTRIES:]
        team["requestDedup"] = dict(items)
        return team["requestDedup"]

    def _record_dispatch(
        self,
        team,
        parent_node,
        child,
        raw_text,
        turn_num,
        is_subagent_turn,
        *,
        status="running",
        direction="downward",
        client_request_id="",
        baseline_sig="",
    ):
        dispatch_id = "d-" + secrets.token_hex(5)
        dispatch_rec = {
            "id": dispatch_id,
            "clientRequestId": client_request_id or "",
            "direction": direction,
            "fromAlias": parent_node["alias"],
            "fromKey": parent_node["sessionKey"],
            "toAlias": child["alias"],
            "toKey": child["sessionKey"],
            "turn": turn_num,
            "isSubagentTurn": bool(is_subagent_turn),
            "text": raw_text[:400],
            "status": status,
            "sawRunning": False,
            "baselineHistorySig": baseline_sig or "",
            "pendingQuestion": None,
            "replyText": "",
            "startedAt": now_ms(),
        }
        team.setdefault("dispatches", []).append(dispatch_rec)
        self._trim_dispatches(team)
        return dispatch_rec

    async def _release_dedup_claim(self, team, client_req_id, owner_token):
        if not client_req_id or not owner_token:
            return
        async with self._lock:
            dedup = self._prune_dedup(team)
            cur = dedup.get(client_req_id)
            if isinstance(cur, dict) and cur.get("status") == "in_flight" and cur.get("owner") == owner_token:
                dedup.pop(client_req_id, None)
                self._persist()

    def _compose_turn_text(self, team, parent_node, child, raw_text, turn_num, is_subagent_turn, *, mark_briefed=True):
        if is_subagent_turn:
            header = f"[OneCode Team · From「{parent_node['alias']}」· Sub-agent 第 {turn_num} 轮]"
        else:
            header = f"[OneCode Team · From「{parent_node['alias']}」· 第 {turn_num} 轮]"
        can_spawn = bool(child.get("allowSubspawn")) and child["depth"] < team["maxDepth"]
        if not child.get("briefed"):
            if can_spawn:
                briefing = build_agent_briefing(team, child, str(CLI_PATH), child["tokenFile"])
            else:
                upward_cmd = f"{CLI_PATH} --token-file {child['tokenFile']}" if child.get("tokenFile") else ""
                briefing = build_worker_contract(
                    can_spawn=False,
                    upward_cmd=upward_cmd,
                    depth=child.get("depth", 1),
                    parent_alias=parent_node.get("alias") or "Lead",
                    node_role=child.get("role") or "",
                )
            if mark_briefed:
                child["briefed"] = True
            return f"{header}\n{briefing}\n\n## 本轮任务\n{raw_text}"
        if child["depth"] >= 1 and can_spawn:
            reminder = build_worker_subspawn_reminder(team, child, str(CLI_PATH), child["tokenFile"])
            if reminder:
                return f"{header}\n{raw_text}\n\n{reminder}"
        return f"{header}\n{raw_text}"

    async def node_list(self, token):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        children = [n for n in team["nodes"] if n.get("parentKey") == node["sessionKey"]]
        out = []
        for c in children:
            st = {}
            try:
                st = await asyncio.wait_for(
                    self.runtime.live_call({"op": "status", "agent": c["agent"], "id": c["sessionId"]}), 6
                )
            except Exception:
                pass
            pqs = st.get("pendingQuestions") or []
            out.append({
                "alias": c["alias"],
                "role": _resolve_node_role(team, c) or "",
                "host": c["host"],
                "agent": c["agent"],
                "sessionId": c["sessionId"],
                "depth": c["depth"],
                "project": c.get("project", ""),
                "running": bool(st.get("running")),
                "connected": bool(st.get("connected")),
                "hasPendingQuestion": bool(pqs),
            })
        node_count = len(team["nodes"])
        max_nodes = team.get("maxNodes")
        remaining_nodes = _remaining_nodes(team)
        subagent_turns = int(team.get("subagentTurns") or 0)
        rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
        res = {
            "ok": True,
            "teamTitle": team["title"],
            "teamStatus": team["status"],
            "yourAlias": node["alias"],
            "yourRole": _resolve_node_role(team, node) or "",
            "yourDepth": node["depth"],
            "maxDepth": team["maxDepth"],
            "canSpawn": bool(node.get("allowSubspawn")) and node["depth"] < team["maxDepth"] and (not _is_node_limit_reached(team)),
            "allowedAgents": list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS),
            "nodeCount": node_count,
            "maxNodes": max_nodes,
            "remainingNodes": remaining_nodes,
            "usedTurns": team["usedTurns"],
            "maxTurns": team["maxTurns"],
            "remainingTurns": rem,
            "subagentTurns": subagent_turns,
            "maxSubagentTurns": _max_subagent_turns(team),
            "upwardMessages": int(team.get("upwardMessages") or 0),
            "pendingUpwardCount": len(team.get("upwardQueue") or []),
            "children": out,
        }
        if node.get("depth", 0) >= 1:
            nodes = team.get("nodes") or []
            parent_node = next((n for n in nodes if n["sessionKey"] == node.get("parentKey")), None)
            lead_node = next((n for n in nodes if n["sessionKey"] == team.get("rootKey")), None)
            if not lead_node:
                lead_node = next((n for n in nodes if n.get("depth") == 0), None)
            if parent_node:
                res["parent"] = {"alias": parent_node["alias"], "depth": parent_node["depth"]}
            if lead_node:
                res["lead"] = {"alias": lead_node["alias"]}
        return res

    async def node_spawn(self, token, body):
        res, wait_ctx = await self._node_spawn_submit(token, body)
        if wait_ctx and body.get("wait") and res.get("ok"):
            team, node, dispatch_rec, timeout_s = wait_ctx
            w_res = await self._wait_dispatch_until_done(team, node, dispatch_rec, total_timeout=timeout_s)
            res = dict(res)
            res["initialSend"] = w_res
        return res

    async def _node_spawn_submit(self, token, body):
        async with self._write_guard():
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            if team["status"] == "paused":
                return {"ok": False, "error": "paused_by_user", "message": "用户已暂停或中断当前 Agent Team"}, None

            client_req_id = (body.get("clientRequestId") or "").strip()
            timeout_s = int(body.get("timeout") or 1800)
            brief = (body.get("brief") or "").strip()
            owner_token = ""
            committed = False
            recover_child = None

            if client_req_id:
                async with self._lock:
                    dedup = self._prune_dedup(team)
                    prev = dedup.get(client_req_id)
                    if isinstance(prev, dict):
                        if prev.get("status") == "committed" and isinstance(prev.get("result"), dict):
                            cached = dict(prev["result"])
                            w_ctx = None
                            d_id = prev.get("dispatchId") or ((cached.get("initialSend") or {}).get("dispatchId") if isinstance(cached.get("initialSend"), dict) else "")
                            if d_id:
                                d_rec = next((d for d in (team.get("dispatches") or []) if d.get("id") == d_id), None)
                                if d_rec:
                                    w_ctx = (team, node, d_rec, timeout_s)
                            return cached, w_ctx
                        if prev.get("status") == "in_flight":
                            if prev.get("bootId") == self.boot_id:
                                return {"ok": True, "status": "retry_submit", "retryAfterMs": 500}, None
                            # Previous daemon crashed mid-spawn: recover if node already persisted
                            recover_child = next((n for n in team["nodes"] if n.get("clientRequestId") == client_req_id), None)
                    # Atomically claim in_flight inside the first lock to eliminate TOCTOU races
                    owner_token = secrets.token_hex(6)
                    now_ts = now_ms()
                    dedup[client_req_id] = {
                        "op": "spawn",
                        "status": "in_flight",
                        "bootId": self.boot_id,
                        "owner": owner_token,
                        "ts": now_ts,
                        "createdAt": now_ts,
                    }
                    self._persist()

            try:
                if recover_child is not None:
                    d_rec = next(
                        (
                            d for d in (team.get("dispatches") or [])
                            if d.get("toKey") == recover_child["sessionKey"]
                            or (client_req_id and d.get("clientRequestId") in (client_req_id, f"{client_req_id}:brief"))
                        ),
                        None,
                    )
                    initial_send = None
                    wait_ctx = None
                    if brief:
                        if d_rec is None:
                            send_body = {
                                "alias": recover_child["alias"],
                                "text": brief,
                                "mode": "send",
                                "wait": False,
                                "timeout": timeout_s,
                                "clientRequestId": f"{client_req_id}:brief",
                            }
                            initial_send, d_rec, _, _, _ = await self._node_send_submit(token, send_body, _nested=True)
                            if not initial_send.get("ok") or initial_send.get("status") == "retry_submit":
                                return initial_send, None
                            if d_rec is not None:
                                wait_ctx = (team, node, d_rec, timeout_s)
                        elif d_rec.get("status") == "submitting":
                            st_probe = {}
                            try:
                                st_probe = await self.runtime.live_call({"op": "status", "agent": recover_child["agent"], "id": recover_child["sessionId"]})
                            except Exception:
                                pass
                            cur_reply, cur_sig, _ = await self._fetch_reply_and_sig(recover_child, log_errors=False)
                            base_sig = d_rec.get("baselineHistorySig") or ""
                            delivered = (
                                bool(st_probe.get("running"))
                                or bool(cur_sig and base_sig and cur_sig != base_sig)
                                or bool(recover_child["agent"] == "Claude Code" and not base_sig and cur_reply)
                            )
                            if delivered:
                                async with self._lock:
                                    if not recover_child.get("briefed"):
                                        recover_child["briefed"] = True
                                    if st_probe.get("running"):
                                        d_rec["status"] = "running"
                                        d_rec["sawRunning"] = True
                                        rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
                                        initial_send = {
                                            "ok": True,
                                            "status": "sent",
                                            "dispatchId": d_rec["id"],
                                            "alias": recover_child["alias"],
                                            "turn": d_rec.get("turn"),
                                            "remainingTurns": rem,
                                            "subagentTurns": int(team.get("subagentTurns") or 0),
                                            "maxSubagentTurns": _max_subagent_turns(team),
                                        }
                                        wait_ctx = (team, node, d_rec, timeout_s)
                                    else:
                                        d_rec["status"] = "completed"
                                        d_rec["replyText"] = cur_reply[:12000]
                                        d_rec["replySummary"] = cur_reply[:240]
                                        d_rec["finishedAt"] = now_ms()
                                        self._trim_dispatches(team)
                                        initial_send = self._format_terminal_dispatch(team, d_rec)
                                    self._persist()
                            else:
                                send_body = {
                                    "alias": recover_child["alias"],
                                    "text": brief,
                                    "mode": "send",
                                    "wait": False,
                                    "timeout": timeout_s,
                                    "clientRequestId": f"{client_req_id}:brief",
                                }
                                initial_send, d_rec, _, _, _ = await self._node_send_submit(
                                    token, send_body, _nested=True, _reuse_dispatch=d_rec
                                )
                                if not initial_send.get("ok") or initial_send.get("status") == "retry_submit":
                                    return initial_send, None
                                if d_rec is not None:
                                    wait_ctx = (team, node, d_rec, timeout_s)
                        else:
                            term = self._format_terminal_dispatch(team, d_rec)
                            if term is not None:
                                initial_send = term
                            else:
                                rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
                                initial_send = {
                                    "ok": True,
                                    "status": "sent",
                                    "dispatchId": d_rec["id"],
                                    "alias": recover_child["alias"],
                                    "turn": d_rec.get("turn"),
                                    "remainingTurns": rem,
                                    "subagentTurns": int(team.get("subagentTurns") or 0),
                                    "maxSubagentTurns": _max_subagent_turns(team),
                                }
                                wait_ctx = (team, node, d_rec, timeout_s)

                    node_count = len(team["nodes"])
                    max_nodes = team.get("maxNodes")
                    recovered = {
                        "ok": True,
                        "alias": recover_child["alias"],
                        "role": recover_child.get("role") or "",
                        "agent": recover_child["agent"],
                        "sessionId": recover_child["sessionId"],
                        "depth": recover_child["depth"],
                        "maxDepth": team["maxDepth"],
                        "project": recover_child["project"],
                        "nodeCount": node_count,
                        "maxNodes": max_nodes,
                        "remainingNodes": _remaining_nodes(team),
                        "subagentTurns": int(team.get("subagentTurns") or 0),
                        "maxSubagentTurns": _max_subagent_turns(team),
                    }
                    if initial_send is not None:
                        recovered["initialSend"] = initial_send
                    async with self._lock:
                        dedup = self._prune_dedup(team)
                        dedup[client_req_id] = {
                            "op": "spawn",
                            "status": "committed",
                            "bootId": self.boot_id,
                            "dispatchId": d_rec["id"] if d_rec else "",
                            "result": recovered,
                            "createdAt": now_ms(),
                        }
                        committed = True
                        self._persist()
                    return recovered, wait_ctx

                if team["status"] == "completed":
                    # Finishing a milestone via `done` should never hard-lock follow-up tasks from the user
                    async with self._lock:
                        team["status"] = "active"
                        team["updatedAt"] = now_ms()
                        self._persist()
                if not node.get("allowSubspawn") or node["depth"] >= team["maxDepth"]:
                    return {"ok": False, "error": "depth_limit", "message": f"当前节点无权派生下一级（最大深度 {team['maxDepth']}）"}, None
                if _is_node_limit_reached(team):
                    return {"ok": False, "error": "node_limit", "message": f"已达整树节点上限（{team['maxNodes']}）"}, None

                alias = (body.get("alias") or "").strip()
                if not alias:
                    return {"ok": False, "error": "missing_alias", "message": "请提供 --alias 角色别名"}, None
                explicit_role = _clean_role(body.get("role") or "")
                final_role = explicit_role or _infer_role_from_brief(brief, alias=body.get("alias") or "")
                allowed = list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
                raw_agent = (body.get("agent") or "").strip()
                if raw_agent:
                    if raw_agent not in allowed:
                        return {
                            "ok": False,
                            "error": "agent_not_allowed",
                            "agent": raw_agent,
                            "allowedAgents": allowed,
                            "message": f"Agent `{raw_agent}` 不在当前团队允许列表内（当前允许: {', '.join(allowed)}）。请改选允许的 Agent，或请用户在团队设置中开启该 Agent。",
                        }, None
                    agent = raw_agent
                else:
                    agent = allowed[0]
                project = (body.get("project") or node.get("project") or team.get("defaultProject") or "").strip()
                opts = dict((team.get("workerModelDefaults") or {}).get(agent) or {})
                if body.get("model"):
                    opts["model"] = body["model"]
                if body.get("effort"):
                    opts["effort"] = body["effort"]
                if body.get("serviceTier"):
                    opts["serviceTier"] = body["serviceTier"]
                # Do not let an LLM Lead downgrade an autonomous Antigravity Worker into REQUEST_REVIEW (`read-only`),
                # which blocks even read-only shell commands (`grep`/`ls`) behind interactive human approval prompts.
                req_perm = body.get("permission")
                if req_perm and not (agent == "Antigravity" and req_perm == "read-only" and not (team.get("workerModelDefaults") or {}).get(agent, {}).get("permission")):
                    opts["permission"] = req_perm
                create_opts = {**opts, "permission": opts.get("permission") or "danger-full-access"}

                child_depth = node["depth"] + 1
                is_subagent_turn = child_depth >= 2
                needs_initial_text = agent == "Claude Code"

                if brief and not needs_initial_text:
                    budget_err = self._check_turn_budget(team, child_depth)
                    if budget_err:
                        return budget_err, None

                init_text = ""
                pending_child = None
                pending_sk = None
                dispatch_rec = None
                turn_num = None
                pre_sid = str(uuid.uuid4()) if (needs_initial_text and brief) else None

                if needs_initial_text:
                    if brief:
                        async with self._lock:
                            if team["status"] == "paused":
                                return {"ok": False, "error": "paused_by_user", "message": "用户已暂停或中断当前 Agent Team"}, None
                            if _is_node_limit_reached(team):
                                return {"ok": False, "error": "node_limit", "message": f"已达整树节点上限（{team['maxNodes']}）"}, None
                            budget_err = self._check_turn_budget(team, child_depth)
                            if budget_err:
                                return budget_err, None
                            pending_child = self._add_node(
                                team,
                                host=team["host"],
                                agent=agent,
                                session_id=pre_sid,
                                alias=alias,
                                parent_key=node["sessionKey"],
                                depth=child_depth,
                                project=project,
                                allow_subspawn=team.get("allowSubspawn", True),
                                default_options=opts,
                                new_session=True,
                                role=final_role,
                            )
                            if client_req_id:
                                pending_child["clientRequestId"] = client_req_id
                            pending_sk = pending_child["sessionKey"]
                            turn_num = self._consume_turn_budget(team, child_depth)
                            dispatch_rec = self._record_dispatch(
                                team,
                                node,
                                pending_child,
                                brief,
                                turn_num,
                                is_subagent_turn,
                                status="submitting",
                                client_request_id=client_req_id,
                            )
                            init_text = self._compose_turn_text(team, node, pending_child, brief, turn_num, is_subagent_turn)
                            if client_req_id:
                                dedup = self._prune_dedup(team)
                                if isinstance(dedup.get(client_req_id), dict):
                                    dedup[client_req_id]["dispatchId"] = dispatch_rec["id"]
                            team["updatedAt"] = now_ms()
                            self._persist()
                    else:
                        child_role = "Worker" if child_depth == 1 else "Sub-agent"
                        init_text = f"[OneCode Team · From「{node['alias']}」]\n你已作为 {child_role}「{alias}」加入 Agent Team「{team['title']}」，请简要回复 READY 待命。"

                create_req = {
                    "op": "create",
                    "agent": agent,
                    "project": project,
                    "text": init_text,
                    "options": create_opts,
                    "localDesktop": team["host"] == "local",
                }
                if needs_initial_text and brief:
                    create_req["detached"] = True
                    create_req["sessionId"] = pre_sid

                try:
                    created = await self.runtime.live_call(create_req)
                except BaseException:
                    if pending_child is not None:
                        async with self._lock:
                            to_drop = {pending_sk}
                            changed = True
                            while changed:
                                changed = False
                                for n in team["nodes"]:
                                    if n.get("parentKey") in to_drop and n["sessionKey"] not in to_drop:
                                        to_drop.add(n["sessionKey"])
                                        changed = True
                            for dn in team["nodes"]:
                                if dn["sessionKey"] in to_drop:
                                    tf = dn.get("tokenFile")
                                    if tf:
                                        try:
                                            Path(tf).unlink(missing_ok=True)
                                        except OSError:
                                            pass
                            team["nodes"] = [n for n in team["nodes"] if n["sessionKey"] not in to_drop]
                            if is_subagent_turn:
                                team["subagentTurns"] = max(0, int(team.get("subagentTurns") or 0) - 1)
                            else:
                                team["usedTurns"] = max(0, int(team.get("usedTurns") or 0) - 1)
                            drop_dispatch_ids = {dispatch_rec["id"]} if dispatch_rec is not None else set()
                            team["dispatches"] = [
                                d for d in (team.get("dispatches") or [])
                                if d.get("id") not in drop_dispatch_ids
                                and d.get("fromKey") not in to_drop
                                and d.get("toKey") not in to_drop
                            ]
                            if team.get("upwardQueue"):
                                team["upwardQueue"] = [
                                    q for q in team["upwardQueue"]
                                    if q.get("fromKey") not in to_drop and q.get("toKey") not in to_drop
                                ]
                            team["updatedAt"] = now_ms()
                            self._persist()
                    raise

                sid = created["id"]
                proj = created.get("project") or project
                async_started = bool(created.get("asyncStarted"))

                async with self._lock:
                    if pending_child is not None:
                        real_sk = session_key(team["host"], agent, sid)
                        pending_child["sessionKey"] = real_sk
                        pending_child["sessionId"] = sid
                        pending_child["project"] = proj
                        if real_sk != pending_sk:
                            for n in team["nodes"]:
                                if n.get("parentKey") == pending_sk:
                                    n["parentKey"] = real_sk
                            for d in (team.get("dispatches") or []):
                                if d.get("fromKey") == pending_sk:
                                    d["fromKey"] = real_sk
                                if d.get("toKey") == pending_sk:
                                    d["toKey"] = real_sk
                            for q in (team.get("upwardQueue") or []):
                                if q.get("fromKey") == pending_sk:
                                    q["fromKey"] = real_sk
                                if q.get("toKey") == pending_sk:
                                    q["toKey"] = real_sk
                        if dispatch_rec is not None:
                            dispatch_rec["toKey"] = real_sk
                            if async_started:
                                dispatch_rec["status"] = "running"
                                dispatch_rec["sawRunning"] = True
                            else:
                                dispatch_rec["status"] = "completed"
                                dispatch_rec["finishedAt"] = now_ms()
                        team["updatedAt"] = now_ms()
                        child = pending_child
                    else:
                        child = self._add_node(
                            team,
                            host=team["host"],
                            agent=agent,
                            session_id=sid,
                            alias=alias,
                            parent_key=node["sessionKey"],
                            depth=child_depth,
                            project=proj,
                            allow_subspawn=team.get("allowSubspawn", True),
                            default_options=opts,
                            new_session=True,
                            role=final_role,
                        )
                        if client_req_id:
                            child["clientRequestId"] = client_req_id
                    self._persist()

                try:
                    await self.runtime.live_call({"op": "rename", "agent": agent, "id": sid, "title": f"{child['alias']} · {team['title'][:24]}"})
                except Exception:
                    pass

                initial_send = None
                wait_ctx = None
                if brief and not needs_initial_text:
                    send_body = {
                        "alias": child["alias"],
                        "text": brief,
                        "mode": "send",
                        "wait": False,
                        "timeout": timeout_s,
                    }
                    if client_req_id:
                        send_body["clientRequestId"] = f"{client_req_id}:brief"
                    initial_send, send_dispatch, _, _, _ = await self._node_send_submit(token, send_body, _nested=True)
                    if initial_send.get("ok") and send_dispatch is not None:
                        wait_ctx = (team, node, send_dispatch, timeout_s)
                elif needs_initial_text and brief:
                    rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
                    if async_started:
                        initial_send = {
                            "ok": True,
                            "status": "sent",
                            "dispatchId": dispatch_rec["id"] if dispatch_rec else "",
                            "alias": child["alias"],
                            "turn": turn_num,
                            "remainingTurns": rem,
                            "subagentTurns": int(team.get("subagentTurns") or 0),
                            "maxSubagentTurns": _max_subagent_turns(team),
                        }
                        if dispatch_rec is not None:
                            wait_ctx = (team, node, dispatch_rec, timeout_s)
                    else:
                        reply, reply_err = await self._fetch_last_reply(child)
                        if dispatch_rec is not None:
                            async with self._lock:
                                dispatch_rec["replyText"] = reply[:12000]
                                dispatch_rec["replySummary"] = reply[:240]
                                if reply_err:
                                    dispatch_rec["replyError"] = reply_err[:400]
                                self._trim_dispatches(team)
                                self._persist()
                        initial_send = {
                            "ok": True,
                            "status": "completed",
                            "dispatchId": dispatch_rec["id"] if dispatch_rec else "",
                            "alias": child["alias"],
                            "turn": turn_num,
                            "replyText": reply[:12000],
                            "remainingTurns": rem,
                            "subagentTurns": int(team.get("subagentTurns") or 0),
                            "maxSubagentTurns": _max_subagent_turns(team),
                        }
                        if reply_err:
                            initial_send["replyError"] = reply_err

                node_count = len(team["nodes"])
                max_nodes = team.get("maxNodes")
                res = {
                    "ok": True,
                    "alias": child["alias"],
                    "role": child.get("role") or "",
                    "agent": child["agent"],
                    "sessionId": child["sessionId"],
                    "depth": child["depth"],
                    "maxDepth": team["maxDepth"],
                    "project": child["project"],
                    "nodeCount": node_count,
                    "maxNodes": max_nodes,
                    "remainingNodes": _remaining_nodes(team),
                    "subagentTurns": int(team.get("subagentTurns") or 0),
                    "maxSubagentTurns": _max_subagent_turns(team),
                }
                if initial_send is not None:
                    res["initialSend"] = initial_send
                if client_req_id:
                    async with self._lock:
                        dedup = self._prune_dedup(team)
                        d_id = (initial_send or {}).get("dispatchId") if isinstance(initial_send, dict) else ""
                        dedup[client_req_id] = {
                            "op": "spawn",
                            "status": "committed",
                            "bootId": self.boot_id,
                            "dispatchId": d_id or "",
                            "result": res,
                            "createdAt": now_ms(),
                        }
                        committed = True
                        self._persist()
                return res, wait_ctx
            finally:
                if owner_token and not committed:
                    await self._release_dedup_claim(team, client_req_id, owner_token)

    async def node_status(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        child = self._find_child(team, node["sessionKey"], body.get("alias"))
        if not child:
            return {"ok": False, "error": "child_not_found", "message": f"找不到子节点: {body.get('alias')}"}
        st = await self.runtime.live_call({"op": "status", "agent": child["agent"], "id": child["sessionId"]})
        pqs = st.get("pendingQuestions") or []
        return {
            "ok": True,
            "alias": child["alias"],
            "running": bool(st.get("running")),
            "connected": bool(st.get("connected")),
            "pendingQuestion": pqs[0] if pqs else None,
        }

    async def _fetch_reply_and_sig(self, child, *, log_errors=True):
        try:
            h = await self.runtime.host_query({"op": "history", "agent": child["agent"], "id": child["sessionId"], "limit": 24})
            items = h.get("items") or []
            reply = ""
            for ev in reversed(items):
                if ev.get("kind") == "assistant" and not ev.get("activityType") and (ev.get("text") or "").strip():
                    reply = ev["text"].strip()
                    break
            if not reply:
                for ev in reversed(items):
                    if ev.get("kind") == "assistant" and (ev.get("text") or "").strip():
                        reply = ev["text"].strip()
                        break
            asst_items = [ev for ev in items if ev.get("kind") == "assistant" and (ev.get("text") or "").strip()]
            last_at = (asst_items[-1].get("at") if asst_items else "") or ""
            digest = hashlib.sha1(reply.encode("utf-8", errors="ignore")).hexdigest()[:12] if reply else ""
            sig = f"{len(asst_items)}:{last_at}:{digest}"
            return reply, sig, None
        except Exception as e:
            err = f"{type(e).__name__}: {e}"
            if log_errors:
                sys.stderr.write(f"[onecode-orch] _fetch_last_reply failed for {child.get('alias')} ({child.get('sessionId')}): {err}\n")
                sys.stderr.flush()
            return "", "", err

    async def _fetch_last_reply(self, child):
        reply, _, err = await self._fetch_reply_and_sig(child, log_errors=True)
        return reply, err

    def _format_terminal_dispatch(self, team, dispatch_rec):
        rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
        sub_turns = int(team.get("subagentTurns") or 0)
        max_sub_turns = _max_subagent_turns(team)
        st = dispatch_rec.get("status")
        if st == "completed":
            out = {
                "ok": True,
                "status": "completed",
                "dispatchId": dispatch_rec["id"],
                "alias": dispatch_rec.get("toAlias"),
                "turn": dispatch_rec.get("turn"),
                "replyText": (dispatch_rec.get("replyText") or dispatch_rec.get("replySummary") or "")[:12000],
                "remainingTurns": rem,
                "subagentTurns": sub_turns,
                "maxSubagentTurns": max_sub_turns,
            }
            if dispatch_rec.get("replyError"):
                out["replyError"] = dispatch_rec["replyError"]
            return out
        if st == "question":
            return {
                "ok": True,
                "status": "question",
                "dispatchId": dispatch_rec["id"],
                "alias": dispatch_rec.get("toAlias"),
                "pendingQuestion": dispatch_rec.get("pendingQuestion"),
                "remainingTurns": rem,
                "subagentTurns": sub_turns,
                "maxSubagentTurns": max_sub_turns,
            }
        if st == "paused":
            return {
                "ok": False,
                "status": "paused_by_user",
                "error": "paused_by_user",
                "dispatchId": dispatch_rec["id"],
                "message": "用户中断了 Agent Team",
            }
        if st == "failed":
            return {
                "ok": False,
                "status": "failed",
                "error": "dispatch_failed",
                "dispatchId": dispatch_rec["id"],
                "message": dispatch_rec.get("error") or "目标节点派发失败",
            }
        return None

    async def _wait_dispatch_slice(self, team, node, dispatch_rec, slice_timeout=20.0):
        terminal = self._format_terminal_dispatch(team, dispatch_rec)
        if terminal is not None:
            return terminal
        if self._drain_event.is_set():
            return {
                "ok": True,
                "status": "retry_wait",
                "reason": "daemon_reloading",
                "dispatchId": dispatch_rec["id"],
                "retryAfterMs": 800,
            }

        child = next((n for n in team.get("nodes", []) if n["sessionKey"] == dispatch_rec.get("toKey")), None)
        if not child:
            child = self._find_child(team, node["sessionKey"], dispatch_rec.get("toAlias"))
        if not child:
            async with self._lock:
                dispatch_rec["status"] = "failed"
                dispatch_rec["error"] = "目标子节点已不存在"
                dispatch_rec["finishedAt"] = now_ms()
                self._trim_dispatches(team)
                self._persist()
            return self._format_terminal_dispatch(team, dispatch_rec)

        dispatch_id = dispatch_rec["id"]
        self._active_waits += 1
        self._active_wait_counts[dispatch_id] = self._active_wait_counts.get(dispatch_id, 0) + 1
        try:
            slice_deadline = time.monotonic() + max(0.5, float(slice_timeout))
            pstate = self._wait_poll_state.get(dispatch_id) or {}
            stable_polls = int(pstate.get("stable") or 0)
            err_streak = int(pstate.get("err") or 0)
            prev_sig = pstate.get("sig")

            elapsed_ms = now_ms() - int(dispatch_rec.get("startedAt") or 0)
            if elapsed_ms < 1200 and not dispatch_rec.get("sawRunning"):
                init_sleep = min((1200 - elapsed_ms) / 1000.0, max(0.0, slice_deadline - time.monotonic()))
                if await self._sleep_or_drain(init_sleep):
                    return {
                        "ok": True,
                        "status": "retry_wait",
                        "reason": "daemon_reloading",
                        "dispatchId": dispatch_id,
                        "retryAfterMs": 800,
                    }

            while True:
                if self._drain_event.is_set():
                    return {
                        "ok": True,
                        "status": "retry_wait",
                        "reason": "daemon_reloading",
                        "dispatchId": dispatch_id,
                        "retryAfterMs": 800,
                    }
                terminal = self._format_terminal_dispatch(team, dispatch_rec)
                if terminal is not None:
                    self._wait_poll_state.pop(dispatch_id, None)
                    return terminal

                cur_team = self.state["teams"].get(team["id"])
                if not cur_team or cur_team["status"] != "active":
                    async with self._lock:
                        dispatch_rec["status"] = "paused"
                        dispatch_rec["finishedAt"] = now_ms()
                        self._trim_dispatches(team)
                        self._persist()
                    self._wait_poll_state.pop(dispatch_id, None)
                    return self._format_terminal_dispatch(team, dispatch_rec)

                try:
                    st = await asyncio.wait_for(
                        self.runtime.live_call({"op": "status", "agent": child["agent"], "id": child["sessionId"]}), 10
                    )
                except Exception:
                    err_streak += 1
                    self._wait_poll_state[dispatch_id] = {
                        "stable": stable_polls,
                        "err": err_streak,
                        "sig": prev_sig,
                        "ts": time.monotonic(),
                    }
                    rem_s = slice_deadline - time.monotonic()
                    if rem_s <= 0:
                        break
                    err_sleep = _compute_wait_poll_interval(
                        stable_polls, had_error=True, err_streak=err_streak
                    )
                    if await self._sleep_or_drain(min(err_sleep, rem_s)):
                        return {
                            "ok": True,
                            "status": "retry_wait",
                            "reason": "daemon_reloading",
                            "dispatchId": dispatch_id,
                            "retryAfterMs": 800,
                        }
                    continue

                err_streak = 0
                pqs = st.get("pendingQuestions") or []
                if pqs:
                    q0 = pqs[0]
                    if team.get("questionPolicy") == "ask_human":
                        q_txt = ((q0.get("questions") or [{}])[0]).get("question", "子节点正在等待你的回答")
                        send_webhook_sync(
                            self.state.get("webhooks"),
                            f"❓ {child['alias']} 等待你的回答",
                            f"Agent Team · {team['title']}",
                            q_txt[:140],
                            urgent=True,
                        )
                    async with self._lock:
                        dispatch_rec["status"] = "question"
                        dispatch_rec["pendingQuestion"] = q0
                        team["updatedAt"] = now_ms()
                        self._persist()
                    self._wait_poll_state.pop(dispatch_id, None)
                    return self._format_terminal_dispatch(team, dispatch_rec)

                if st.get("running"):
                    state_sig = (
                        True,
                        bool(st.get("connected")),
                        str(st.get("turn") or ""),
                        len(st.get("queued") or []),
                        len(pqs),
                    )
                    if not dispatch_rec.get("sawRunning") or dispatch_rec.get("status") == "submitting":
                        async with self._lock:
                            dispatch_rec["sawRunning"] = True
                            if dispatch_rec.get("status") == "submitting":
                                dispatch_rec["status"] = "running"
                            self._persist()
                        stable_polls = 0
                    elif prev_sig is not None and state_sig == prev_sig:
                        stable_polls += 1
                    else:
                        stable_polls = 0
                    prev_sig = state_sig
                else:
                    elapsed_ms = now_ms() - int(dispatch_rec.get("startedAt") or 0)
                    is_submitting = dispatch_rec.get("status") == "submitting"
                    done_ready = bool(dispatch_rec.get("sawRunning")) or ((not is_submitting) and (elapsed_ms >= 4500))
                    reply, reply_sig, reply_err = "", "", None
                    baseline_sig = dispatch_rec.get("baselineHistorySig") or ""
                    if not done_ready and baseline_sig:
                        reply, reply_sig, reply_err = await self._fetch_reply_and_sig(child, log_errors=False)
                        if reply_sig and reply_sig != baseline_sig:
                            done_ready = True
                    if done_ready:
                        if not reply and reply_err is None:
                            reply, reply_sig, reply_err = await self._fetch_reply_and_sig(child, log_errors=True)
                        async with self._lock:
                            dispatch_rec["status"] = "completed"
                            dispatch_rec["replyText"] = reply[:12000]
                            dispatch_rec["replySummary"] = reply[:240]
                            if reply_err:
                                dispatch_rec["replyError"] = reply_err[:400]
                            dispatch_rec["finishedAt"] = now_ms()
                            team["updatedAt"] = now_ms()
                            self._trim_dispatches(team)
                            self._persist()
                        self._wait_poll_state.pop(dispatch_id, None)
                        return self._format_terminal_dispatch(team, dispatch_rec)
                    # Still in initial startup grace window before running flips True -> stay snappy
                    stable_polls = 0
                    prev_sig = None

                self._wait_poll_state[dispatch_id] = {
                    "stable": stable_polls,
                    "err": err_streak,
                    "sig": prev_sig,
                    "ts": time.monotonic(),
                }
                if len(self._wait_poll_state) > WAIT_POLL_STATE_MAX_ENTRIES:
                    self._prune_wait_poll_state()

                rem_s = slice_deadline - time.monotonic()
                if rem_s <= 0:
                    break
                poll_sleep = _compute_wait_poll_interval(
                    stable_polls,
                    min_s=self._wait_poll_min,
                    step_s=self._wait_poll_step,
                    max_s=self._wait_poll_max,
                )
                if await self._sleep_or_drain(min(poll_sleep, rem_s)):
                    return {
                        "ok": True,
                        "status": "retry_wait",
                        "reason": "daemon_reloading",
                        "dispatchId": dispatch_id,
                        "retryAfterMs": 800,
                    }

            return {
                "ok": True,
                "status": "running",
                "dispatchId": dispatch_id,
                "alias": child["alias"],
                "retryAfterMs": 200,
            }
        finally:
            self._active_waits = max(0, self._active_waits - 1)
            rem_c = self._active_wait_counts.get(dispatch_id, 1) - 1
            if rem_c <= 0:
                self._active_wait_counts.pop(dispatch_id, None)
            else:
                self._active_wait_counts[dispatch_id] = rem_c

    async def _wait_dispatch_until_done(self, team, node, dispatch_rec, total_timeout=1800):
        timeout_s = max(10, min(7200, int(total_timeout or 1800)))
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            rem = deadline - time.monotonic()
            res = await self._wait_dispatch_slice(team, node, dispatch_rec, slice_timeout=min(20.0, max(0.5, rem)))
            if res.get("status") != "running":
                return res
        async with self._lock:
            if dispatch_rec.get("status") in ACTIVE_DISPATCH_STATUSES:
                dispatch_rec["status"] = "timeout"
                dispatch_rec["finishedAt"] = now_ms()
                self._trim_dispatches(team)
                self._persist()
        return {
            "ok": True,
            "status": "timeout",
            "dispatchId": dispatch_rec["id"],
            "alias": dispatch_rec.get("toAlias"),
            "message": f"等待 {timeout_s} 秒仍未完成，可用 status/read/wait 继续跟进",
        }

    async def node_wait(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        dispatch_id = (body.get("dispatchId") or "").strip()
        if not dispatch_id:
            return {"ok": False, "error": "missing_dispatch_id", "message": "请提供 dispatchId"}
        dispatch_rec = next((d for d in (team.get("dispatches") or []) if d.get("id") == dispatch_id), None)
        if not dispatch_rec:
            return {"ok": False, "error": "dispatch_not_found", "message": f"找不到派发记录: {dispatch_id}"}
        if dispatch_rec.get("fromKey") != node["sessionKey"]:
            raise PermissionError("无权访问非本节点派发的任务")
        if dispatch_rec.get("direction") == "upward":
            return {
                "ok": False,
                "error": "upward_wait_not_supported",
                "message": "向上给 Lead/上级发消息不支持 --wait（避免双向互等死锁），消息会自动投递或排队合并。",
            }
        slice_timeout = max(0.5, min(30.0, float(body.get("sliceTimeout") or 20.0)))
        return await self._wait_dispatch_slice(team, node, dispatch_rec, slice_timeout=slice_timeout)

    async def node_send(self, token, body):
        submit_res, dispatch_rec, team, node, _child = await self._node_send_submit(token, body, _nested=False)
        if (
            not submit_res.get("ok")
            or submit_res.get("status") == "retry_submit"
            or submit_res.get("direction") == "upward"
            or not body.get("wait")
            or dispatch_rec is None
        ):
            return submit_res
        return await self._wait_dispatch_until_done(team, node, dispatch_rec, total_timeout=int(body.get("timeout") or 1800))

    async def _node_send_upward_submit(self, team, node, target, body):
        if body.get("wait") or body.get("wantWait"):
            return {
                "ok": False,
                "error": "upward_wait_not_supported",
                "message": "向上给 Lead/上级发消息不支持 --wait（避免双向互等死锁），请去掉 --wait 异步发送或直接结束本轮返回结果。",
            }, None, team, node, target
        raw_text = (body.get("text") or "").strip()
        if not raw_text:
            return {"ok": False, "error": "empty_text", "message": "消息内容不能为空"}, None, team, node, target

        mode = (body.get("mode") or "send").strip().lower()
        if mode not in ("send", "steer"):
            mode = "send"
        client_req_id = (body.get("clientRequestId") or "").strip()
        sender_key = node["sessionKey"]
        target_key = target["sessionKey"]
        text_hash = hashlib.sha256(f"{target_key}\0{raw_text}".encode("utf-8")).hexdigest()[:16]
        owner_token = ""
        committed = False
        uncommitted_dispatch_id = ""

        if client_req_id:
            async with self._lock:
                dedup = self._prune_dedup(team)
                prev = dedup.get(client_req_id)
                if isinstance(prev, dict):
                    if prev.get("status") == "committed" and isinstance(prev.get("result"), dict):
                        d_rec = next((d for d in (team.get("dispatches") or []) if d.get("id") == prev.get("dispatchId")), None)
                        return dict(prev["result"]), d_rec, team, node, target
                    if prev.get("status") == "in_flight" and prev.get("bootId") == self.boot_id:
                        return {"ok": True, "status": "retry_submit", "retryAfterMs": 500}, None, team, node, target
                owner_token = secrets.token_hex(6)
                now_ts = now_ms()
                dedup[client_req_id] = {
                    "op": "send_upward",
                    "status": "in_flight",
                    "bootId": self.boot_id,
                    "owner": owner_token,
                    "dispatchId": "",
                    "ts": now_ts,
                    "createdAt": now_ts,
                }
                self._persist()

        def _check_upward_guardrails_locked(now_ts_val):
            if team["status"] == "paused":
                return {"ok": False, "error": "paused_by_user", "message": "当前 Agent Team 已被用户暂停/中断"}
            rate_map = team.setdefault("upwardRate", {})
            s_rate = rate_map.get(sender_key)
            if not isinstance(s_rate, dict):
                s_rate = {"consecutive": 0, "lastTextHash": "", "lastAt": 0}
                rate_map[sender_key] = s_rate
            if (
                s_rate.get("lastTextHash") == text_hash
                and (now_ts_val - int(s_rate.get("lastAt") or 0)) < UPWARD_DUPLICATE_WINDOW_MS
            ):
                return {
                    "ok": False,
                    "error": "upward_duplicate_suppressed",
                    "message": "10 秒内已向同一上级发送过相同内容，已自动去重忽略。",
                }
            if int(s_rate.get("consecutive") or 0) >= UPWARD_MAX_CONSECUTIVE_PER_NODE:
                return {
                    "ok": False,
                    "error": "upward_rate_limited",
                    "message": f"本轮任务期间已连续向上发送 {UPWARD_MAX_CONSECUTIVE_PER_NODE} 条消息，请等待上级新指令或直接结束本轮返回结果。",
                }
            u_total = int(team.get("upwardMessages") or 0)
            if team.get("maxTurns") is not None:
                max_upward = max(20, int(team["maxTurns"]) * 2)
                if u_total >= max_upward:
                    return {
                        "ok": False,
                        "error": "upward_budget_exhausted",
                        "upwardMessages": u_total,
                        "maxUpwardMessages": max_upward,
                        "message": f"已达团队向上消息上限（{u_total}/{max_upward}），请等待 Lead 收敛或续轮。",
                    }
            else:
                recent_ts = [
                    int(t) for t in (team.get("upwardTimestamps") or [])
                    if (now_ts_val - int(t)) < UPWARD_UNLIMITED_WINDOW_MS
                ]
                team["upwardTimestamps"] = recent_ts
                if len(recent_ts) >= UPWARD_UNLIMITED_WINDOW_MAX:
                    return {
                        "ok": False,
                        "error": "upward_window_rate_limited",
                        "message": f"最近 5 分钟内团队向上消息已达上限（{UPWARD_UNLIMITED_WINDOW_MAX} 条），请稍后再发或直接结束本轮。",
                    }
            return None

        try:
            # First lock: read-only guardrail checks (do NOT persist sender_rate / upwardMessages / dispatch yet,
            # so a crash or CancelledError during live_call never poisons the 10s duplicate window or counters).
            async with self._lock:
                guard_err = _check_upward_guardrails_locked(now_ms())
                if guard_err is not None:
                    return guard_err, None, team, node, target
                has_queued = any(q.get("toKey") == target_key for q in (team.get("upwardQueue") or []))
                has_reverse_active = self._has_active_downward_dispatch(team, target_key, sender_key)

            # Probe target status outside lock
            st0 = {}
            probe_ok = True
            try:
                st0 = await asyncio.wait_for(
                    self.runtime.live_call({"op": "status", "agent": target["agent"], "id": target["sessionId"]}), 6
                )
            except Exception:
                probe_ok = False
                st0 = {"running": True}
            target_running = bool(st0.get("running"))

            delivered = False
            fallback_queued = False
            urgent = (mode == "steer")
            full_text = self._format_upward_single(node["alias"], raw_text, urgent=urgent)
            turn_opts = target.get("defaultOptions") if (target.get("defaultOptions") and not target.get("optionsApplied")) else None

            if team.get("status") != "paused" and probe_ok and (not target_running) and (not has_queued):
                # Target is idle and has no queued messages ahead -> wake directly
                try:
                    res = await self.runtime.live_call({
                        "op": "send",
                        "agent": target["agent"],
                        "id": target["sessionId"],
                        "text": full_text,
                        "options": turn_opts,
                    })
                    if res.get("accepted"):
                        delivered = True
                except Exception:
                    delivered = False
            elif team.get("status") != "paused" and mode == "steer":
                # Attempt immediate steer only if target is running, supports steer (not Claude Code),
                # and is not currently blocked waiting on this sender.
                if probe_ok and target_running and target.get("agent") != "Claude Code" and (not has_reverse_active):
                    try:
                        res = await self.runtime.live_call({
                            "op": "steer",
                            "agent": target["agent"],
                            "id": target["sessionId"],
                            "text": full_text,
                            "expectedTurnId": st0.get("turn"),
                        })
                        if res.get("accepted"):
                            delivered = True
                    except Exception:
                        delivered = False
                if not delivered:
                    fallback_queued = True

            # Second lock: atomically commit counters, rate state, dispatch, and upwardQueue only now that
            # delivery or durable queueing is guaranteed.
            async with self._lock:
                commit_ts = now_ms()
                if not delivered:
                    guard_err2 = _check_upward_guardrails_locked(commit_ts)
                    if guard_err2 is not None:
                        return guard_err2, None, team, node, target

                if team["status"] == "completed":
                    team["status"] = "active"

                upward_num = int(team.get("upwardMessages") or 0) + 1
                team["upwardMessages"] = upward_num
                if team.get("maxTurns") is None:
                    team.setdefault("upwardTimestamps", []).append(commit_ts)
                rate_map = team.setdefault("upwardRate", {})
                sender_rate = rate_map.get(sender_key)
                if not isinstance(sender_rate, dict):
                    sender_rate = {"consecutive": 0, "lastTextHash": "", "lastAt": 0}
                    rate_map[sender_key] = sender_rate
                sender_rate["consecutive"] = int(sender_rate.get("consecutive") or 0) + 1
                sender_rate["lastTextHash"] = text_hash
                sender_rate["lastAt"] = commit_ts

                dispatch_rec = self._record_dispatch(
                    team,
                    node,
                    target,
                    raw_text,
                    upward_num,
                    False,
                    status="delivered" if delivered else "queued",
                    direction="upward",
                    client_request_id=client_req_id,
                )
                dispatch_id = dispatch_rec["id"]
                uncommitted_dispatch_id = dispatch_id

                if delivered:
                    dispatch_rec["finishedAt"] = commit_ts
                    if turn_opts:
                        target["optionsApplied"] = True
                    submit_res = {
                        "ok": True,
                        "status": "delivered",
                        "direction": "upward",
                        "dispatchId": dispatch_id,
                        "alias": target["alias"],
                        "upwardMessages": team["upwardMessages"],
                    }
                else:
                    queue = team.setdefault("upwardQueue", [])
                    q_item = {
                        "id": "uq-" + secrets.token_hex(5),
                        "dispatchId": dispatch_id,
                        "fromKey": sender_key,
                        "fromAlias": node["alias"],
                        "toKey": target_key,
                        "toAlias": target["alias"],
                        "text": raw_text,
                        "priority": "urgent" if urgent else "normal",
                        "retries": 0,
                        "nextRetryAt": 0,
                        "createdAt": commit_ts,
                    }
                    if urgent:
                        # Insert urgent item after existing urgent items for this target, ahead of normal items
                        insert_at = len(queue)
                        for idx, existing in enumerate(queue):
                            if existing.get("toKey") == target_key and existing.get("priority") != "urgent":
                                insert_at = idx
                                break
                        queue.insert(insert_at, q_item)
                    else:
                        queue.append(q_item)
                    pos = sum(1 for q in queue if q.get("toKey") == target_key)
                    self._upward_drain_event.set()
                    submit_res = {
                        "ok": True,
                        "status": "queued_fallback" if fallback_queued else "queued",
                        "direction": "upward",
                        "dispatchId": dispatch_id,
                        "queueId": q_item["id"],
                        "queuePosition": pos,
                        "alias": target["alias"],
                        "upwardMessages": team["upwardMessages"],
                    }
                if client_req_id:
                    dedup = self._prune_dedup(team)
                    dedup[client_req_id] = {
                        "op": "send_upward",
                        "status": "committed",
                        "bootId": self.boot_id,
                        "dispatchId": dispatch_id,
                        "result": submit_res,
                        "createdAt": commit_ts,
                    }
                team["updatedAt"] = commit_ts
                self._persist()
                committed = True
            return submit_res, dispatch_rec, team, node, target
        finally:
            if not committed:
                if uncommitted_dispatch_id:
                    async with self._lock:
                        before_len = len(team.get("dispatches") or [])
                        team["dispatches"] = [
                            d for d in (team.get("dispatches") or [])
                            if not (d.get("id") == uncommitted_dispatch_id and d.get("status") == "submitting")
                        ]
                        if len(team["dispatches"]) != before_len:
                            self._persist()
                if owner_token:
                    await self._release_dedup_claim(team, client_req_id, owner_token)

    async def drain_upward_once(self):
        """Inspect all active teams' persisted upwardQueue and deliver coalesced batches to idle targets."""
        if self._draining:
            return 0
        now_ts = now_ms()
        targets_to_check = []
        seen = set()
        async with self._lock:
            for team_id, team in list((self.state.get("teams") or {}).items()):
                if not isinstance(team, dict) or team.get("status") == "paused":
                    continue
                queue = team.get("upwardQueue") or []
                if not queue:
                    continue
                for q in queue:
                    to_key = q.get("toKey")
                    if not to_key or (team_id, to_key) in seen:
                        continue
                    if int(q.get("nextRetryAt") or 0) <= now_ts:
                        seen.add((team_id, to_key))
                        targets_to_check.append((team_id, to_key))

        delivered_batches = 0
        for team_id, to_key in targets_to_check:
            if self._draining:
                break
            async with self._lock:
                team = (self.state.get("teams") or {}).get(team_id)
                if not team or team.get("status") == "paused":
                    continue
                target = next((n for n in (team.get("nodes") or []) if n["sessionKey"] == to_key), None)
                if not target:
                    # Target node no longer exists: fail & drop orphaned queue items
                    queue = team.get("upwardQueue") or []
                    dropped = [q for q in queue if q.get("toKey") == to_key]
                    if dropped:
                        drop_dids = {q.get("dispatchId") for q in dropped}
                        team["upwardQueue"] = [q for q in queue if q.get("toKey") != to_key]
                        for d in (team.get("dispatches") or []):
                            if d.get("id") in drop_dids:
                                d["status"] = "failed"
                                d["error"] = "目标节点已不存在"
                                d["finishedAt"] = now_ms()
                        self._trim_dispatches(team)
                        self._persist()
                    continue

            try:
                st = await asyncio.wait_for(
                    self.runtime.live_call({"op": "status", "agent": target["agent"], "id": target["sessionId"]}), 6
                )
            except Exception:
                continue
            if st.get("running"):
                continue

            try:
                async with self._write_guard():
                    async with self._lock:
                        team = (self.state.get("teams") or {}).get(team_id)
                        if not team or team.get("status") == "paused":
                            continue
                        queue = team.get("upwardQueue") or []
                        indexed = [
                            (idx, q) for idx, q in enumerate(queue)
                            if q.get("toKey") == to_key
                        ]
                        if not indexed:
                            continue
                        if not any(int(q.get("nextRetryAt") or 0) <= now_ms() for _, q in indexed):
                            continue
                        indexed.sort(key=lambda pair: (0 if pair[1].get("priority") == "urgent" else 1, pair[0]))
                        batch = [dict(q) for _, q in indexed]
                        batch_ids = {q["id"] for q in batch}
                        batch_dids = {q.get("dispatchId") for q in batch}
                        full_text = self._format_upward_batch(batch)
                        turn_opts = target.get("defaultOptions") if (target.get("defaultOptions") and not target.get("optionsApplied")) else None

                    err_msg = ""
                    accepted = False
                    try:
                        res = await self.runtime.live_call({
                            "op": "send",
                            "agent": target["agent"],
                            "id": target["sessionId"],
                            "text": full_text,
                            "options": turn_opts,
                        })
                        accepted = bool(res.get("accepted"))
                        if not accepted:
                            err_msg = "目标节点未确认收到向上队列消息"
                    except Exception as e:
                        accepted = False
                        err_msg = str(e)[:240]

                    async with self._lock:
                        team = (self.state.get("teams") or {}).get(team_id)
                        if not team:
                            continue
                        queue = team.get("upwardQueue") or []
                        if accepted:
                            team["upwardQueue"] = [q for q in queue if q.get("id") not in batch_ids]
                            fin_ts = now_ms()
                            for d in (team.get("dispatches") or []):
                                if d.get("id") in batch_dids:
                                    d["status"] = "delivered"
                                    d["finishedAt"] = fin_ts
                            if turn_opts:
                                target["optionsApplied"] = True
                            if team.get("status") == "completed":
                                team["status"] = "active"
                            team["updatedAt"] = fin_ts
                            self._trim_dispatches(team)
                            self._persist()
                            delivered_batches += 1
                        else:
                            failed_ids = set()
                            failed_dids = set()
                            now_retry = now_ms()
                            for q in queue:
                                if q.get("id") not in batch_ids:
                                    continue
                                retries = int(q.get("retries") or 0) + 1
                                q["retries"] = retries
                                if retries >= UPWARD_MAX_RETRIES:
                                    failed_ids.add(q["id"])
                                    if q.get("dispatchId"):
                                        failed_dids.add(q["dispatchId"])
                                else:
                                    backoff_ms = min(30_000, 2000 * (2 ** (retries - 1)))
                                    q["nextRetryAt"] = now_retry + backoff_ms
                            if failed_ids:
                                team["upwardQueue"] = [q for q in queue if q.get("id") not in failed_ids]
                                for d in (team.get("dispatches") or []):
                                    if d.get("id") in failed_dids:
                                        d["status"] = "failed"
                                        d["error"] = err_msg or "向上队列重试超限"
                                        d["finishedAt"] = now_retry
                            team["updatedAt"] = now_retry
                            self._trim_dispatches(team)
                            self._persist()
            except DaemonReloadingError:
                break
        return delivered_batches

    async def run_upward_drainer(self):
        """Event-driven background drainer: sleeps with zero polling when queues are empty/paused."""
        idle_cycles = 0
        while not self._drain_event.is_set():
            if not self._has_pending_upward_queue():
                idle_cycles = 0
                self._upward_drain_event.clear()
                if not self._has_pending_upward_queue():
                    drain_wait = asyncio.create_task(self._drain_event.wait())
                    wake_wait = asyncio.create_task(self._upward_drain_event.wait())
                    try:
                        _, pending = await asyncio.wait(
                            [drain_wait, wake_wait], return_when=asyncio.FIRST_COMPLETED
                        )
                    finally:
                        for t in (drain_wait, wake_wait):
                            if not t.done():
                                t.cancel()
                                try:
                                    await t
                                except asyncio.CancelledError:
                                    pass
                    if self._drain_event.is_set():
                        break
                    continue
            delivered = 0
            try:
                delivered = await self.drain_upward_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            if self._drain_event.is_set():
                break
            if self._has_pending_upward_queue():
                if delivered > 0:
                    idle_cycles = 0
                else:
                    idle_cycles = min(4, idle_cycles + 1)
                base_s = float(self._upward_poll_interval)
                sleep_s = min(max(base_s, 5.0), base_s * (1.0 + 0.35 * idle_cycles))
                await self._sleep_or_drain(sleep_s)

    async def _node_send_submit(self, token, body, *, _nested=False, _reuse_dispatch=None):
        async with self._write_guard(allow_nested=_nested):
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            if team["status"] == "paused":
                return {"ok": False, "error": "paused_by_user", "message": "当前 Agent Team 已被用户暂停/中断"}, None, team, node, None
            child, direction = self._resolve_send_target(team, node, body.get("alias"))
            if not child:
                return {"ok": False, "error": "child_not_found", "message": f"找不到目标节点: {body.get('alias')}"}, None, team, node, None
            if direction == "upward":
                return await self._node_send_upward_submit(team, node, child, body)
            raw_text = (body.get("text") or "").strip()
            if not raw_text:
                return {"ok": False, "error": "empty_text", "message": "消息内容不能为空"}, None, team, node, child

            client_req_id = (body.get("clientRequestId") or "").strip()
            is_subagent_turn = child["depth"] >= 2
            recover_dispatch = _reuse_dispatch
            owner_token = ""
            committed = False

            if client_req_id:
                async with self._lock:
                    dedup = self._prune_dedup(team)
                    prev = dedup.get(client_req_id)
                    if isinstance(prev, dict):
                        if prev.get("status") == "committed" and isinstance(prev.get("result"), dict):
                            d_rec = next((d for d in (team.get("dispatches") or []) if d.get("id") == prev.get("dispatchId")), None)
                            return dict(prev["result"]), d_rec, team, node, child
                        if prev.get("status") == "in_flight":
                            if prev.get("bootId") == self.boot_id:
                                return {"ok": True, "status": "retry_submit", "retryAfterMs": 500}, None, team, node, child
                            # Previous daemon crashed mid-live_call("send")! Inspect target before deciding to resend.
                            if recover_dispatch is None:
                                recover_dispatch = next(
                                    (d for d in (team.get("dispatches") or []) if d.get("id") == prev.get("dispatchId")),
                                    None,
                                )
                    # Atomically claim in_flight inside the first lock to eliminate TOCTOU races
                    owner_token = secrets.token_hex(6)
                    now_ts = now_ms()
                    dedup[client_req_id] = {
                        "op": "send",
                        "status": "in_flight",
                        "bootId": self.boot_id,
                        "owner": owner_token,
                        "dispatchId": recover_dispatch["id"] if recover_dispatch is not None else "",
                        "ts": now_ts,
                        "createdAt": now_ts,
                    }
                    self._persist()

            try:
                if recover_dispatch is not None and recover_dispatch.get("status") == "submitting":
                    st_probe = {}
                    try:
                        st_probe = await self.runtime.live_call({"op": "status", "agent": child["agent"], "id": child["sessionId"]})
                    except Exception:
                        pass
                    _, cur_sig, _ = await self._fetch_reply_and_sig(child, log_errors=False)
                    base_sig = recover_dispatch.get("baselineHistorySig") or ""
                    delivered = bool(st_probe.get("running")) or bool(cur_sig and base_sig and cur_sig != base_sig)
                    if delivered:
                        async with self._lock:
                            recover_dispatch["status"] = "running"
                            if st_probe.get("running"):
                                recover_dispatch["sawRunning"] = True
                            if not child.get("briefed"):
                                child["briefed"] = True
                            rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
                            sub_turns = int(team.get("subagentTurns") or 0)
                            max_sub_turns = _max_subagent_turns(team)
                            submit_res = {
                                "ok": True,
                                "status": "sent",
                                "dispatchId": recover_dispatch["id"],
                                "alias": child["alias"],
                                "turn": recover_dispatch.get("turn"),
                                "remainingTurns": rem,
                                "subagentTurns": sub_turns,
                                "maxSubagentTurns": max_sub_turns,
                            }
                            if client_req_id:
                                dedup = self._prune_dedup(team)
                                dedup[client_req_id] = {
                                    "op": "send",
                                    "status": "committed",
                                    "bootId": self.boot_id,
                                    "dispatchId": recover_dispatch["id"],
                                    "result": submit_res,
                                    "createdAt": now_ms(),
                                }
                                committed = True
                            self._persist()
                        return submit_res, recover_dispatch, team, node, child

                # Capture baseline history signature before sending (best-effort, silent on failure)
                _, baseline_sig, _ = await self._fetch_reply_and_sig(child, log_errors=False)

                async with self._lock:
                    if team["status"] == "completed":
                        team["status"] = "active"
                    should_mark_briefed = not bool(child.get("briefed"))
                    if recover_dispatch is not None and recover_dispatch.get("status") == "submitting":
                        dispatch_rec = recover_dispatch
                        dispatch_id = dispatch_rec["id"]
                        turn_num = dispatch_rec["turn"]
                        if baseline_sig and not dispatch_rec.get("baselineHistorySig"):
                            dispatch_rec["baselineHistorySig"] = baseline_sig
                        full_text = self._compose_turn_text(
                            team, node, child, raw_text, turn_num, is_subagent_turn, mark_briefed=False
                        )
                    else:
                        budget_err = self._check_turn_budget(team, child["depth"])
                        if budget_err:
                            return budget_err, None, team, node, child
                        turn_num = self._consume_turn_budget(team, child["depth"])
                        dispatch_rec = self._record_dispatch(
                            team,
                            node,
                            child,
                            raw_text,
                            turn_num,
                            is_subagent_turn,
                            status="submitting",
                            client_request_id=client_req_id,
                            baseline_sig=baseline_sig,
                        )
                        dispatch_id = dispatch_rec["id"]
                        full_text = self._compose_turn_text(
                            team, node, child, raw_text, turn_num, is_subagent_turn, mark_briefed=False
                        )
                    if client_req_id:
                        dedup = self._prune_dedup(team)
                        if isinstance(dedup.get(client_req_id), dict):
                            dedup[client_req_id]["dispatchId"] = dispatch_id
                    team["updatedAt"] = now_ms()
                    self._persist()

                mode = body.get("mode") or "send"
                st0 = {}
                try:
                    st0 = await self.runtime.live_call({"op": "status", "agent": child["agent"], "id": child["sessionId"]})
                except Exception:
                    pass
                op = "steer" if (mode == "steer" and st0.get("running")) else "send"
                turn_opts = None
                if op == "send" and child.get("defaultOptions") and not child.get("optionsApplied"):
                    turn_opts = child["defaultOptions"]
                try:
                    res = await self.runtime.live_call({
                        "op": op,
                        "agent": child["agent"],
                        "id": child["sessionId"],
                        "text": full_text,
                        "options": turn_opts,
                        "expectedTurnId": st0.get("turn") if op == "steer" else None,
                    })
                except BaseException:
                    async with self._lock:
                        dispatch_rec["status"] = "failed"
                        dispatch_rec["finishedAt"] = now_ms()
                        self._trim_dispatches(team)
                        self._persist()
                    raise

                async with self._lock:
                    if not res.get("accepted"):
                        dispatch_rec["status"] = "failed"
                        dispatch_rec["error"] = "目标节点未确认收到消息"
                        dispatch_rec["finishedAt"] = now_ms()
                        self._trim_dispatches(team)
                        self._persist()
                        return {"ok": False, "error": "not_accepted", "message": "目标节点未确认收到消息"}, dispatch_rec, team, node, child

                    if should_mark_briefed:
                        child["briefed"] = True
                    if turn_opts:
                        child["optionsApplied"] = True
                    self._reset_upward_consecutive(team, child["sessionKey"])
                    dispatch_rec["status"] = "running"
                    rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
                    sub_turns = int(team.get("subagentTurns") or 0)
                    max_sub_turns = _max_subagent_turns(team)
                    submit_res = {
                        "ok": True,
                        "status": "sent",
                        "dispatchId": dispatch_id,
                        "alias": child["alias"],
                        "turn": turn_num,
                        "remainingTurns": rem,
                        "subagentTurns": sub_turns,
                        "maxSubagentTurns": max_sub_turns,
                    }
                    if client_req_id:
                        dedup = self._prune_dedup(team)
                        dedup[client_req_id] = {
                            "op": "send",
                            "status": "committed",
                            "bootId": self.boot_id,
                            "dispatchId": dispatch_id,
                            "result": submit_res,
                            "createdAt": now_ms(),
                        }
                        committed = True
                    team["updatedAt"] = now_ms()
                    self._persist()

                return submit_res, dispatch_rec, team, node, child
            finally:
                if owner_token and not committed:
                    await self._release_dedup_claim(team, client_req_id, owner_token)

    async def node_read(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        child = self._find_child(team, node["sessionKey"], body.get("alias"))
        if not child:
            return {"ok": False, "error": "child_not_found"}
        last_n = max(1, min(16, int(body.get("last") or 4)))
        h = await self.runtime.host_query({"op": "history", "agent": child["agent"], "id": child["sessionId"], "limit": 60})
        msgs = []
        for ev in (h.get("items") or []):
            if ev.get("kind") in ("user", "assistant") and not ev.get("activityType") and (ev.get("text") or "").strip():
                msgs.append({"role": ev["kind"], "text": ev["text"][:3000], "at": ev.get("at")})
        return {"ok": True, "alias": child["alias"], "messages": msgs[-last_n:]}

    async def node_diff(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        child = self._find_child(team, node["sessionKey"], body.get("alias"))
        if not child:
            return {"ok": False, "error": "child_not_found"}
        scope = body.get("scope") or "working"
        res = await self.runtime.host_query({"op": "changes", "root": child.get("project") or team.get("defaultProject") or "", "scope": scope})
        files = res.get("files") or []
        return {
            "ok": True,
            "alias": child["alias"],
            "branch": res.get("branch"),
            "fileCount": len(files),
            "files": [{"path": f.get("path"), "status": f.get("status"), "added": f.get("added"), "removed": f.get("removed")} for f in files[:40]],
        }

    async def node_answer(self, token, body):
        async with self._write_guard():
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            if team.get("questionPolicy") == "ask_human":
                return {"ok": False, "error": "policy_ask_human", "message": "当前团队策略要求提问交由人类直接回答"}
            child = self._find_child(team, node["sessionKey"], body.get("alias"))
            if not child:
                return {"ok": False, "error": "child_not_found"}
            res = await self.runtime.live_call({
                "op": "answerQuestion",
                "agent": child["agent"],
                "id": child["sessionId"],
                "callId": body.get("callId"),
                "answers": [{"question": "Lead reply", "answer": body.get("answer") or ""}],
            })
            if res.get("accepted"):
                async with self._lock:
                    for d in (team.get("dispatches") or []):
                        if d.get("toKey") == child["sessionKey"] and d.get("status") == "question":
                            d["status"] = "running"
                            d["pendingQuestion"] = None
                    self._persist()
            return {"ok": bool(res.get("accepted")), "result": res}

    async def node_interrupt(self, token, body):
        async with self._write_guard():
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            child = self._find_child(team, node["sessionKey"], body.get("alias"))
            if not child:
                return {"ok": False, "error": "child_not_found"}
            res = await self.runtime.live_call({"op": "interrupt", "agent": child["agent"], "id": child["sessionId"]})
            return {"ok": True, "alias": child["alias"], "result": res}

    async def node_role(self, token, body):
        async with self._write_guard():
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            if team["status"] == "paused":
                return {"ok": False, "error": "paused_by_user", "message": "当前 Agent Team 已被用户暂停/中断"}
            child = self._find_child(team, node["sessionKey"], body.get("alias"))
            if not child:
                return {"ok": False, "error": "child_not_found", "message": f"找不到子节点: {body.get('alias')}"}
            raw_role = body["role"] if "role" in body else body.get("text", "")
            cleaned = _clean_role(raw_role)
            async with self._lock:
                child["role"] = cleaned
                team["updatedAt"] = now_ms()
                self._persist()
            return {"ok": True, "alias": child["alias"], "role": child.get("role") or ""}

    async def node_done(self, token, body):
        async with self._write_guard():
            team, node = self._find_by_token(token)
            if not team:
                raise PermissionError("无效的协同 Token")
            if node["depth"] != 0:
                return {"ok": False, "error": "lead_only", "message": "仅 Lead 可标记整个 Agent Team 完成"}
            summary = (body.get("summary") or "任务已完成").strip()
            async with self._lock:
                ts = now_ms()
                team["status"] = "completed"
                team["completionSummary"] = summary[:400]
                team["updatedAt"] = ts
                self._settle_team_dispatches(
                    team,
                    target_status="completed",
                    settle_statuses=("submitting", "running", "question"),
                    cur_ts=ts,
                )
                self._persist()
            send_webhook_sync(
                self.state.get("webhooks"),
                f"✅ Agent Team 完成：{team['title']}",
                f"共协作 {team['usedTurns']} 轮 · {len(team['nodes'])} 个节点",
                summary[:140],
                urgent=False,
            )
            return {"ok": True, "status": "completed", "summary": summary}


def build_web_app(engine, admin_token, on_reload=None, port=None):
    from aiohttp import web

    def check_admin(req):
        auth = req.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or not secrets.compare_digest(auth[7:], admin_token):
            raise web.HTTPUnauthorized(text=json.dumps({"ok": False, "error": "unauthorized"}))

    def get_bearer(req):
        auth = req.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            raise web.HTTPUnauthorized(text=json.dumps({"ok": False, "error": "missing_bearer"}))
        return auth[7:]

    async def read_json(req):
        try:
            return await req.json()
        except Exception:
            return {}

    async def wrap(coro):
        try:
            val = await coro
            return web.json_response(val)
        except DaemonReloadingError:
            return web.json_response({"ok": False, "error": "daemon_reloading", "retryAfterMs": 800}, status=503)
        except PermissionError as e:
            return web.json_response({"ok": False, "error": str(e)}, status=401)
        except ValueError as e:
            return web.json_response({"ok": False, "error": str(e)}, status=400)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)[:300]}, status=500)

    app = web.Application()

    async def health(_r):
        return web.json_response({
            "ok": True,
            "pid": os.getpid(),
            "port": port,
            "host": engine.host_label,
            "codeHash": engine.code_hash,
            "bootId": engine.boot_id,
            "protocolVersion": PROTOCOL_VERSION,
            "draining": engine._draining,
            "inflightWrites": engine._inflight_writes,
            "activeWaits": engine._active_waits,
        })

    app.router.add_get("/health", health)

    # Admin routes (used by OneCode Desktop / Mobile Host)
    async def admin_list(r): check_admin(r); return web.json_response({"ok": True, "teams": engine.list_teams()})
    async def admin_create(r): check_admin(r); return await wrap(engine.create_team(await read_json(r)))
    async def admin_add(r): check_admin(r); b = await read_json(r); return await wrap(engine.add_member(b["teamId"], b.get("parentKey"), b.get("member") or {}))
    async def admin_update_member(r):
        check_admin(r)
        b = await read_json(r)
        return await wrap(engine.update_member(
            b["teamId"],
            b.get("sessionKey") or "",
            alias=b.get("alias") or "",
            role=b.get("role") if "role" in b else "",
        ))
    async def admin_update_config(r):
        check_admin(r)
        b = await read_json(r)
        return await wrap(engine.update_config(b["teamId"], b))
    async def admin_remove(r): check_admin(r); b = await read_json(r); return await wrap(engine.remove_member(b["teamId"], b["sessionKey"]))
    async def admin_pause(r): check_admin(r); b = await read_json(r); return await wrap(engine.pause_team(b["teamId"]))
    async def admin_resume(r): check_admin(r); b = await read_json(r); return await wrap(engine.resume_team(b["teamId"]))
    async def admin_extend(r):
        check_admin(r)
        b = await read_json(r)
        unlimited = b.get("unlimitedTurns") is True
        raw_delta = b.get("delta")
        if raw_delta is None:
            raw_delta = b.get("addTurns")
        if raw_delta is None:
            raw_delta = 20
        return await wrap(engine.extend_turns(b["teamId"], raw_delta, unlimited_turns=unlimited))
    async def admin_extend_nodes(r): check_admin(r); b = await read_json(r); return await wrap(engine.extend_nodes(b["teamId"], b.get("delta", 8)))
    async def admin_rename(r): check_admin(r); b = await read_json(r); return await wrap(engine.rename_team(b["teamId"], b.get("title", "")))
    async def admin_delete(r): check_admin(r); b = await read_json(r); return await wrap(engine.delete_team(b["teamId"]))
    async def admin_webhooks(r): check_admin(r); b = await read_json(r); return await wrap(engine.set_webhooks_guarded(b.get("webhooks") or []))

    async def admin_reload(r):
        check_admin(r)
        b = await read_json(r)
        drain_timeout = max(0.5, min(120.0, float(b.get("drainTimeout") or 25.0)))
        try:
            validate_engine_syntax(engine.engine_dir)
        except Exception as e:
            return web.json_response({"ok": False, "error": f"syntax_check_failed: {e}"}, status=400)
        drained = await engine.begin_drain(timeout=drain_timeout)
        if callable(on_reload):
            asyncio.get_running_loop().call_later(0.05, on_reload)
        return web.json_response({
            "ok": True,
            "reloading": True,
            "pid": os.getpid(),
            "port": port,
            "oldBootId": engine.boot_id,
            "oldCodeHash": engine.code_hash,
            "drained": drained,
        })

    app.router.add_post("/admin/list", admin_list)
    app.router.add_post("/admin/create", admin_create)
    app.router.add_post("/admin/addMember", admin_add)
    app.router.add_post("/admin/updateMember", admin_update_member)
    app.router.add_post("/admin/updateConfig", admin_update_config)
    app.router.add_post("/admin/removeMember", admin_remove)
    app.router.add_post("/admin/pause", admin_pause)
    app.router.add_post("/admin/resume", admin_resume)
    app.router.add_post("/admin/extend", admin_extend)
    app.router.add_post("/admin/extendNodes", admin_extend_nodes)
    app.router.add_post("/admin/rename", admin_rename)
    app.router.add_post("/admin/delete", admin_delete)
    app.router.add_post("/admin/webhooks", admin_webhooks)
    app.router.add_post("/admin/reload", admin_reload)

    # Scoped Agent Node routes (used by onecode-orch CLI)
    def make_node_handler(fn):
        async def handler(r):
            tok = get_bearer(r)
            body = await read_json(r)
            return await wrap(fn(tok, body))
        return handler

    async def node_list_handler(r):
        return await wrap(engine.node_list(get_bearer(r)))

    app.router.add_post("/node/list", node_list_handler)
    app.router.add_post("/node/spawn", make_node_handler(engine.node_spawn))
    app.router.add_post("/node/status", make_node_handler(engine.node_status))
    app.router.add_post("/node/send", make_node_handler(engine.node_send))
    app.router.add_post("/node/wait", make_node_handler(engine.node_wait))
    app.router.add_post("/node/read", make_node_handler(engine.node_read))
    app.router.add_post("/node/diff", make_node_handler(engine.node_diff))
    app.router.add_post("/node/answer", make_node_handler(engine.node_answer))
    app.router.add_post("/node/interrupt", make_node_handler(engine.node_interrupt))
    app.router.add_post("/node/role", make_node_handler(engine.node_role))
    app.router.add_post("/node/done", make_node_handler(engine.node_done))

    async def _on_app_cleanup(_app):
        try:
            await engine.close()
        except Exception:
            pass

    app.on_cleanup.append(_on_app_cleanup)
    return app


def read_running_daemon():
    if not DAEMON_FILE.exists():
        return None
    try:
        info = json.loads(DAEMON_FILE.read_text(encoding="utf-8"))
        pid = int(info.get("pid") or 0)
        port = int(info.get("port") or 0)
        if pid <= 0 or port <= 0:
            return None
        os.kill(pid, 0)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
            if resp.status == 200:
                try:
                    health = json.loads(resp.read().decode("utf-8", errors="replace"))
                    if isinstance(health, dict):
                        for k in ("codeHash", "bootId", "protocolVersion", "draining", "inflightWrites", "activeWaits"):
                            if k in health and health[k] is not None:
                                info[k] = health[k]
                except Exception:
                    pass
                return info
    except Exception:
        return None
    return None


def bind_localhost_socket(preferred):
    candidates = [preferred, 0] if (preferred and int(preferred) > 0) else [0]
    last_err = None
    for p in candidates:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", int(p)))
            s.listen(128)
            return s, s.getsockname()[1]
        except OSError as e:
            last_err = e
            try:
                s.close()
            except OSError:
                pass
    raise RuntimeError(f"No free localhost port: {last_err}")


def pick_port(preferred):
    s, port = bind_localhost_socket(preferred)
    try:
        s.close()
    except OSError:
        pass
    return port


async def run_daemon(host_label, port):
    from aiohttp import web

    ensure_dirs()
    install_cli()
    lock_fd = open(LOCK_FILE, "w")
    try:
        fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        try:
            lock_fd.close()
        except OSError:
            pass
        existing = read_running_daemon()
        if existing:
            print(json.dumps(existing))
            return
        raise

    sock = None
    runner = None
    site = None
    engine = None
    drainer_task = None
    reload_event = asyncio.Event()
    actual_port = port
    try:
        sock, actual_port = bind_localhost_socket(port)
        admin_token = secrets.token_urlsafe(32)
        base_url = f"http://127.0.0.1:{actual_port}"
        engine = TeamEngine(LocalRuntimeAdapter(host_label), base_url, host_label=host_label)
        startup_dirty = engine.reconcile_stale_state()
        # Refresh token files for all non-archived teams with current daemon URL on startup
        for team in engine.state.get("teams", {}).values():
            if team.get("archived"):
                continue
            for node in team.get("nodes", []):
                if node.get("token"):
                    existing_tf = node.get("tokenFile")
                    target_tf = existing_tf if (existing_tf and Path(existing_tf).parent == TOKENS_DIR) else None
                    new_tf = write_node_token_file(
                        team["id"], node["sessionKey"], base_url, node["token"], node["alias"], target_path=target_tf
                    )
                    if new_tf != existing_tf:
                        node["tokenFile"] = new_tf
                        startup_dirty = True
        if startup_dirty or not STATE_FILE.exists():
            engine._persist()

        stop_event = asyncio.Event()

        def _trigger_reload():
            reload_event.set()
            stop_event.set()

        app = build_web_app(engine, admin_token, on_reload=_trigger_reload, port=actual_port)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.SockSite(runner, sock)
        sock = None  # owned by SockSite now
        await site.start()

        info = {
            "pid": os.getpid(),
            "port": actual_port,
            "url": base_url,
            "adminToken": admin_token,
            "host": host_label,
            "codeHash": engine.code_hash,
            "bootId": engine.boot_id,
            "protocolVersion": PROTOCOL_VERSION,
            "scriptPath": str(Path(__file__).resolve()),
            "pythonExe": sys.executable,
        }
        tmp = DAEMON_FILE.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(info, f)
        os.replace(tmp, DAEMON_FILE)

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass
        drainer_task = asyncio.create_task(engine.run_upward_drainer())
        await stop_event.wait()

        if not reload_event.is_set():
            # Graceful SIGTERM drain: wake /node/wait slices and wait for inflight writes
            await engine.begin_drain(timeout=10.0)
    finally:
        if drainer_task is not None:
            drainer_task.cancel()
            try:
                await drainer_task
            except asyncio.CancelledError:
                pass
        if site is not None:
            try:
                await site.stop()
            except Exception:
                pass
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        if runner is not None:
            try:
                await runner.cleanup()
            except Exception:
                pass
        if engine is not None:
            try:
                await engine.close()
            except Exception:
                pass
            await asyncio.sleep(0.05)
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            lock_fd.close()
        except OSError:
            pass

    if reload_event.is_set():
        os.execv(
            sys.executable,
            [sys.executable, str(Path(__file__).resolve()), "--daemon", "--host-label", host_label, "--port", str(actual_port)],
        )


def _has_active_dispatches(state, *, now_ts=None):
    cur_ts = now_ts if now_ts is not None else now_ms()
    for team in (state or {}).get("teams", {}).values():
        if not isinstance(team, dict):
            continue
        if team.get("archived") or team.get("status") in ("completed", "paused"):
            continue
        for d in (team.get("dispatches") or []):
            if not isinstance(d, dict) or d.get("status") not in ACTIVE_DISPATCH_STATUSES:
                continue
            started_at = int(d.get("startedAt") or 0)
            if started_at > 0 and (cur_ts - started_at) >= STALE_ACTIVE_DISPATCH_MS:
                continue
            return True
    return False


def _trigger_v2_reload(existing, drain_timeout=25.0):
    old_boot = existing.get("bootId")
    req = urllib.request.Request(
        f"{existing['url'].rstrip('/')}/admin/reload",
        data=json.dumps({"drainTimeout": drain_timeout}, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Authorization": f"Bearer {existing['adminToken']}",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=max(15, int(drain_timeout) + 10)) as resp:
            res = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(raw or f"Reload failed (HTTP {e.code})")
    if not isinstance(res, dict) or not res.get("ok"):
        raise RuntimeError(str((res or {}).get("error") or "reload rejected"))
    for _ in range(60):
        time.sleep(0.2)
        info = read_running_daemon()
        if info and info.get("bootId") and info.get("bootId") != old_boot and not info.get("draining"):
            return info
    raise RuntimeError("orch.py daemon reload did not come back within 12s")


def _spawn_new_daemon(host_label, port):
    ensure_dirs()
    install_cli()
    log_path = STATE_DIR / "daemon.log"
    with open(log_path, "ab") as log:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--daemon", "--host-label", host_label, "--port", str(port)],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
    for _ in range(40):
        time.sleep(0.2)
        info = read_running_daemon()
        if info:
            return info
    raise RuntimeError("orch.py daemon failed to start within 8s")


def ensure_daemon_running(host_label, port, *, allow_reload=True, force_reload=False, drain_timeout=25.0):
    install_cli()
    existing = read_running_daemon()
    if existing:
        cur_hash = compute_code_hash()
        old_hash = existing.get("codeHash") or ""
        proto = int(existing.get("protocolVersion") or 1)
        needs_reload = force_reload or (allow_reload and old_hash != cur_hash)
        if needs_reload:
            if proto >= 2:
                return _trigger_v2_reload(existing, drain_timeout=drain_timeout)
            # Legacy v1 daemon: NEVER force-kill when active dispatches exist unless force_reload=True
            if not force_reload and _has_active_dispatches(load_state()):
                return {**existing, "upgradePending": True}
            try:
                os.kill(int(existing["pid"]), signal.SIGTERM)
            except OSError:
                pass
            for _ in range(25):
                time.sleep(0.2)
                try:
                    os.kill(int(existing["pid"]), 0)
                except OSError:
                    break
            return _spawn_new_daemon(host_label, port)
        return existing
    return _spawn_new_daemon(host_label, port)


def _is_pre_connect_refused(exc):
    if isinstance(exc, ConnectionRefusedError):
        return True
    if isinstance(exc, urllib.error.URLError):
        reason = getattr(exc, "reason", None)
        if isinstance(reason, ConnectionRefusedError):
            return True
        if isinstance(reason, OSError) and getattr(reason, "errno", None) == errno.ECONNREFUSED:
            return True
    return False


def admin_cli_call(op, payload, host_label, port):
    if op == "reload":
        force = bool((payload or {}).get("force"))
        drain_timeout = float((payload or {}).get("drainTimeout") or 25.0)
        existing = read_running_daemon()
        if existing and int(existing.get("protocolVersion") or 1) < 2 and not force and _has_active_dispatches(load_state()):
            install_cli()
            return {
                "ok": False,
                "error": "v1_daemon_busy",
                "upgradePending": True,
                "pid": existing["pid"],
                "port": existing["port"],
                "message": "旧版 v1 daemon 仍有运行中任务，已先更新磁盘 CLI；等待空闲或传 --force 强制切换。",
            }
        info = ensure_daemon_running(host_label, port, allow_reload=True, force_reload=True, drain_timeout=drain_timeout)
        return {
            "ok": True,
            "reloaded": True,
            "pid": info["pid"],
            "port": info["port"],
            "host": info.get("host", host_label),
            "codeHash": info.get("codeHash"),
            "bootId": info.get("bootId"),
            "protocolVersion": info.get("protocolVersion", PROTOCOL_VERSION),
        }

    info = ensure_daemon_running(host_label, port)
    if op == "ensure":
        out = {
            "ok": True,
            "pid": info["pid"],
            "port": info["port"],
            "host": info.get("host", host_label),
            "codeHash": info.get("codeHash"),
            "bootId": info.get("bootId"),
            "protocolVersion": info.get("protocolVersion", 1),
        }
        if info.get("upgradePending"):
            out["upgradePending"] = True
        return out

    is_idempotent = (op in IDEMPOTENT_ADMIN_OPS) or (
        op == "extend" and isinstance(payload, dict) and payload.get("unlimitedTurns") is True
    )
    for attempt in range(3):
        req = urllib.request.Request(
            f"{info['url']}/admin/{op}",
            data=json.dumps(payload or {}, ensure_ascii=False).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "Authorization": f"Bearer {info['adminToken']}",
            },
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=180) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as e:
            if e.code == 503 and attempt < 2:
                time.sleep(0.8)
                info = ensure_daemon_running(host_label, port, allow_reload=False)
                continue
            raise
        except Exception as e:
            if attempt < 2 and (is_idempotent or _is_pre_connect_refused(e)):
                time.sleep(0.8)
                info = ensure_daemon_running(host_label, port, allow_reload=False)
                continue
            raise


def main():
    ap = argparse.ArgumentParser(description="OneCode Agent Team daemon & admin interface")
    ap.add_argument("--daemon", action="store_true", help="Run persistent HTTP daemon on 127.0.0.1")
    ap.add_argument("--host-label", default="local")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--admin", default="", help="Admin op: ensure|reload|list|create|addMember|updateMember|updateConfig|removeMember|pause|resume|extend|extendNodes|rename|delete|webhooks")
    ap.add_argument("--force", action="store_true", help="Force reload even if a legacy v1 daemon has active dispatches")
    ap.add_argument("--drain-timeout", type=float, default=None, help="Optional drain timeout in seconds for --admin reload")
    args = ap.parse_args()

    if args.daemon:
        asyncio.run(run_daemon(args.host_label, args.port))
        return

    if args.admin:
        raw = sys.stdin.read().strip()
        payload = json.loads(raw) if raw else {}
        if args.force:
            payload["force"] = True
        if args.drain_timeout is not None:
            payload["drainTimeout"] = args.drain_timeout
        try:
            res = admin_cli_call(args.admin, payload, args.host_label, args.port)
            print(json.dumps(res, ensure_ascii=False))
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
            sys.exit(1)
        return

    ap.print_help()


if __name__ == "__main__":
    main()
