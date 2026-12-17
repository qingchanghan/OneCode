#!/usr/bin/env python3
"""Host-resident OneCode Agent Team daemon (`Lead` -> `Worker` -> `Sub-agent`).

Runs persistently on localhost (127.0.0.1) on both local Mac and remote hosts (e.g. H20),
so same-host Agent Teams keep running autonomously even if Mac sleeps or disconnects.
"""
import argparse
import asyncio
import fcntl
import glob
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import urllib.request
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

CLI_SCRIPT = r'''#!/usr/bin/env python3
"""Scoped CLI used by Lead / Worker agents to coordinate OneCode Agent Teams."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def load_creds(token_file):
    url = os.getenv("ONECODE_ORCH_URL", "").strip()
    token = os.getenv("ONECODE_ORCH_TOKEN", "").strip()
    if token_file and os.path.isfile(token_file):
        try:
            d = json.load(open(token_file, "r", encoding="utf-8"))
            url = d.get("url") or url
            token = d.get("token") or token
        except Exception as e:
            print(json.dumps({"ok": False, "error": f"Failed to read token file: {e}"}, ensure_ascii=False))
            sys.exit(1)
    if not url or not token:
        print(json.dumps({"ok": False, "error": "Missing --token-file or ONECODE_ORCH_URL/ONECODE_ORCH_TOKEN"}, ensure_ascii=False))
        sys.exit(1)
    return url.rstrip("/"), token


def call(url, token, path, payload=None, timeout=1900):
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
            print(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        print(raw or json.dumps({"ok": False, "error": f"HTTP {e.code}"}, ensure_ascii=False))
        sys.exit(1)
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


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

    sn = sub.add_parser("send", help="Send an instruction to a child node")
    sn.add_argument("alias")
    sn.add_argument("--text", default=None, help="Message text (mutually exclusive with --text-file)")
    sn.add_argument("--text-file", dest="text_file", default=None, help="Read message text from file path or '-' for stdin (mutually exclusive with --text)")
    sn.add_argument("--mode", choices=["send", "steer"], default="send")
    sn.add_argument("--wait", action="store_true", help="Block until child finishes turn or asks a question")
    sn.add_argument("--timeout", type=int, default=1800)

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
    url, token = load_creds(args.token_file)

    if args.cmd == "list":
        call(url, token, "/node/list")
    elif args.cmd == "spawn":
        brief = read_text_arg(args.brief, args.brief_file, "--brief", "--brief-file", required=False)
        payload = {
            "alias": args.alias,
            "agent": args.agent,
            "project": args.project,
            "model": args.model,
            "effort": args.effort,
            "brief": brief,
            "wait": args.wait,
            "timeout": args.timeout,
        }
        if args.service_tier:
            payload["serviceTier"] = args.service_tier
        if args.permission:
            payload["permission"] = args.permission
        call(url, token, "/node/spawn", payload, timeout=max(60, args.timeout + 30))
    elif args.cmd == "status":
        call(url, token, "/node/status", {"alias": args.alias})
    elif args.cmd == "send":
        text = read_text_arg(args.text, args.text_file, "--text", "--text-file", required=True)
        call(url, token, "/node/send", {
            "alias": args.alias,
            "text": text,
            "mode": args.mode,
            "wait": args.wait,
            "timeout": args.timeout,
        }, timeout=max(60, args.timeout + 30))
    elif args.cmd == "read":
        call(url, token, "/node/read", {"alias": args.alias, "last": args.last})
    elif args.cmd == "diff":
        call(url, token, "/node/diff", {"alias": args.alias, "scope": args.scope})
    elif args.cmd == "answer":
        call(url, token, "/node/answer", {"alias": args.alias, "callId": args.call_id, "answer": args.answer})
    elif args.cmd == "interrupt":
        call(url, token, "/node/interrupt", {"alias": args.alias})
    elif args.cmd == "done":
        call(url, token, "/node/done", {"summary": args.summary})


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
    tmp = tf.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"url": url, "token": token, "teamId": team_id, "alias": alias}, f, ensure_ascii=False)
    os.replace(tmp, tf)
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


def save_state(state):
    ensure_dirs()
    tmp = STATE_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2, ensure_ascii=False)
    os.replace(tmp, STATE_FILE)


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
            urllib.request.urlopen(req, timeout=8).read()
        except Exception:
            pass


def _max_subagent_turns(team):
    max_turns = team.get("maxTurns")
    if max_turns is None:
        return None
    return max(20, int(max_turns) * 2)


def _pick_example_agent(team, node):
    allowed = list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
    node_agent = (node.get("agent") or "").strip()
    if node_agent and node_agent in allowed:
        return node_agent
    if allowed:
        return allowed[0]
    return "Codex"


def build_worker_contract(can_spawn=False):
    lines = [
        "[Worker 协作约定]",
        "1. 专注完成 Lead 分配给你的单一明确职责与文件边界，交付高信噪比结果；不越界改动无关文件，不执行破坏同目录其他成员改动的 git 操作（如 reset / checkout / clean）。",
        "2. 完成本轮任务后，回复须简洁包含：① 实际改动的文件清单（只读审查任务列明核查的文件与行号）；② 运行过的验证命令与真实结果；③ 发现的风险、假设或未覆盖项。",
        "3. 遇到环境冲突、共享机器/GPU 占用、需求歧义或高风险不可逆操作时，立即暂停并说明原因，等待 Lead 指示，不要盲猜硬跑。",
    ]
    if can_spawn:
        lines.extend([
            "4. Sub-agent 派生决策矩阵（你的 Sub-agent 轮数独立计数，不消耗 Lead 主轮数）：",
            "   - 推荐并行派生 Sub-agent：当任务包含 >=2 个互不依赖的只读调研/多日志/多 coredump/跨模块代码审计分支，或包含互不重叠文件的并行子任务、且节点余量充足时，主动并行 `spawn` 临时 Sub-agent 扇出后由你汇总验收；优先使用 `onecode-orch spawn`（而非 Agent 内部私自子代理工具），保证协作树可见、支持跨异构 Agent 且可统一管理。",
            "   - 保持自行完成（不要套娃）：单文件/小范围改动、强串行共享资源（如单套 GPU 复现、真机安装）、或节点余量紧张时，直接自行高质量完成。",
        ])
    return "\n".join(lines)


def build_worker_subspawn_reminder(team, node, cli_path, token_file):
    depth = node["depth"]
    max_depth = team["maxDepth"]
    nodes = team.get("nodes") or []
    max_nodes = team["maxNodes"]
    remaining_nodes = max(0, max_nodes - len(nodes))
    if remaining_nodes <= 0:
        return ""
    example_agent = _pick_example_agent(team, node)
    cmd = f"{cli_path} --token-file {token_file}"
    return (
        f"[协作提醒: depth={depth}/{max_depth}, remainingNodes={remaining_nodes}/{max_nodes}，"
        f"遇 >=2 个独立分支可并行派生 Sub-agent（不扣 Lead 主轮数）: "
        f"`{cmd} spawn --alias <角色> --agent \"{example_agent}\" --brief-file <任务文件或-> --wait`]"
    )


def build_agent_briefing(team, node, cli_path, token_file, user_task=""):
    depth = node["depth"]
    max_depth = team["maxDepth"]
    can_spawn = bool(node.get("allowSubspawn", True)) and depth < max_depth
    nodes = team.get("nodes") or []
    node_count = len(nodes)
    max_nodes = team["maxNodes"]
    remaining_nodes = max(0, max_nodes - node_count)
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

    depth_extra = f"可再派生 {max_depth - depth} 层" if can_spawn else "不可再派生"
    lines = [
        f"[OneCode Agent Team · 角色: {role_title} ({node['alias']})]",
        f"团队名称: {team['title']}",
        f"当前层级: depth={depth}/{max_depth}（{depth_extra}，maxDepth={max_depth}） | 当前节点余量: remainingNodes={remaining_nodes}/{max_nodes}（nodeCount={node_count}, maxNodes={max_nodes}）",
        f"主轮数预算: {main_budget_desc}",
    ]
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
        "- 查看节点状态 / 最近回复 / Git Diff / 打断:",
        f"  `{cmd} status <别名>` | `{cmd} read <别名> --last 4` | `{cmd} diff <别名>` | `{cmd} interrupt <别名>`",
    ])
    if team.get("questionPolicy") == "parent_first":
        lines.append(f"- 若子节点返回 `status: \"question\"`，你有权直接代答（不确定再向用户确认）: `{cmd} answer <别名> --call-id <callId> --answer \"你的回答\"`")
    if can_spawn:
        allowed = ", ".join(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
        default_proj = team.get("defaultProject") or node.get("project") or ""
        next_role = "Worker" if depth == 0 else "Sub-agent"
        lines.append(
            f"- 按需动态派生新的 {next_role}（可用 Agent: {allowed}；默认目录: {default_proj or '当前目录'}；可选 `--model` / `--effort` / `--service-tier`；多行/长任务推荐 `--brief-file <文件或->` 免引号转义；所有派生节点默认自动具备完全访问权限，做只读调研/Review 时只需在 `--brief` / `--brief-file` 中要求不改文件即可，切勿降级权限导致节点卡在审批弹窗；请务必用此命令而不是在终端裸跑 claude/codex/agy CLI，这样所有 {next_role} 才会出现在用户的 OneCode 协作树与分屏面板中）:\n"
            f"  `{cmd} spawn --alias <英文或中文角色名> --agent \"{example_agent}\" --project \"{default_proj}\" [--model <模型>] [--effort <强度>] [--service-tier <档位>] --brief \"自包含的首轮任务\" [--wait]`\n"
            f"  或从文件/stdin 读取任务: `{cmd} spawn --alias <英文或中文角色名> --agent \"{example_agent}\" --project \"{default_proj}\" --brief-file <任务文件或-> [--wait]`"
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
        lines.extend(["", build_worker_contract(can_spawn=can_spawn)])

    custom_rules = (team.get("customRules") or "").strip()
    if custom_rules:
        lines.extend(["", "## 补充协作约定", custom_rules])

    if direct_children:
        lines.append("")
        lines.append("当前已挂载在你名下的初始节点：")
        for c in direct_children:
            lines.append(f"- 别名 `{c['alias']}` · {c['agent']} · 主机 {c['host']} · 目录 {c.get('project') or '默认'}")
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

    async def live_call(self, req):
        live = self._get_live()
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
        out, err = await asyncio.wait_for(proc.communicate(), timeout=25)
        if proc.returncode != 0:
            raise RuntimeError((err or out).decode("utf-8", errors="replace").strip() or "host.mjs failed")
        return json.loads(out.decode("utf-8", errors="replace"))


class TeamEngine:
    """Core state machine for Agent Teams (pure async, easily unit-testable with mock runtime)."""

    def __init__(self, runtime, base_url, host_label="local", state=None):
        self.runtime = runtime
        self.base_url = base_url.rstrip("/")
        self.host_label = host_label
        self.state = state if state is not None else load_state()
        self._lock = asyncio.Lock()

    def _persist(self):
        save_state(self.state)

    def _public_team(self, team):
        # Strip secret node tokens before returning team metadata to UI/admin callers
        nodes = [{k: v for k, v in n.items() if k != "token"} for n in team.get("nodes", [])]
        return {**team, "subagentTurns": int(team.get("subagentTurns") or 0), "nodes": nodes}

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
        for t in self.state.get("teams", {}).values():
            if t.get("status") == "active" and self._sync_dsh_subagents(t):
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

    def _add_node(self, team, *, host, agent, session_id, alias, parent_key, depth, project="", allow_subspawn=True, default_options=None, new_session=False):
        sk = session_key(host, agent, session_id)
        if any(n["sessionKey"] == sk for n in team["nodes"]):
            raise ValueError(f"会话 {session_id} 已经在该 Agent Team 中")
        if parent_key and self._has_ancestor(team, parent_key, sk):
            raise ValueError("不能将祖先节点绑定为子节点（禁止成环）")
        if len(team["nodes"]) >= team["maxNodes"]:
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
        max_nodes = max(2, min(64, int(cfg.get("maxNodes", 16))))
        allow_subspawn = cfg.get("allowSubspawn", True)
        worker_mode = cfg.get("workerMode") or "auto"
        allowed_agents = list(cfg.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
        worker_model_defaults = cfg.get("workerModelDefaults") or {}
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
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            parent = next((n for n in team["nodes"] if n["sessionKey"] == parent_key), None)
            if not parent:
                parent = next((n for n in team["nodes"] if n["sessionKey"] == team["rootKey"]), None)
            depth = parent["depth"] + 1
            defaults = dict((team.get("workerModelDefaults") or {}).get(w.get("agent") or "Codex") or {})
        w_host = w.get("host") or team["host"]
        w_agent = w.get("agent") or "Codex"
        w_proj = w.get("project") or team.get("defaultProject") or ""
        w_alias = w.get("alias") or w_agent
        w_sid = w.get("sessionId")
        w_opts = {**defaults, **(w.get("options") or {})}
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
            )
            self._persist()
            return self._public_team(team)

    async def remove_member(self, team_id, member_key):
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
            team["updatedAt"] = now_ms()
            self._persist()
            return self._public_team(team)

    async def pause_team(self, team_id):
        """Hard-interrupt pause: freeze tokens immediately AND interrupt every node in the tree."""
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            team["status"] = "paused"
            team["updatedAt"] = now_ms()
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
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            team["status"] = "active"
            team["updatedAt"] = now_ms()
            self._persist()
            return self._public_team(team)

    async def extend_turns(self, team_id, delta=20):
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            if team["maxTurns"] is not None:
                team["maxTurns"] += int(delta)
            if team["status"] in ("paused", "completed"):
                team["status"] = "active"
            team["updatedAt"] = now_ms()
            self._persist()
            return self._public_team(team)

    async def extend_nodes(self, team_id, delta=8):
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            cur = int(team.get("maxNodes") or 16)
            team["maxNodes"] = max(len(team.get("nodes") or []) + 1, min(64, cur + int(delta)))
            team["updatedAt"] = now_ms()
            self._persist()
            return self._public_team(team)

    async def rename_team(self, team_id, title):
        clean = (title or "").strip()
        if not clean:
            raise ValueError("名称不能为空")
        async with self._lock:
            team = self.state["teams"].get(team_id)
            if not team:
                raise ValueError("协作树不存在")
            team["title"] = clean[:80]
            team["updatedAt"] = now_ms()
            self._persist()
            return self._public_team(team)

    async def delete_team(self, team_id):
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

    def _record_dispatch(self, team, parent_node, child, raw_text, turn_num, is_subagent_turn):
        dispatch_id = "d-" + secrets.token_hex(5)
        dispatch_rec = {
            "id": dispatch_id,
            "fromAlias": parent_node["alias"],
            "fromKey": parent_node["sessionKey"],
            "toAlias": child["alias"],
            "toKey": child["sessionKey"],
            "turn": turn_num,
            "isSubagentTurn": bool(is_subagent_turn),
            "text": raw_text[:400],
            "status": "running",
            "startedAt": now_ms(),
        }
        team["dispatches"] = (team.get("dispatches") or [])[-39:] + [dispatch_rec]
        return dispatch_rec

    def _compose_turn_text(self, team, parent_node, child, raw_text, turn_num, is_subagent_turn):
        if is_subagent_turn:
            header = f"[OneCode Team · From「{parent_node['alias']}」· Sub-agent 第 {turn_num} 轮]"
        else:
            header = f"[OneCode Team · From「{parent_node['alias']}」· 第 {turn_num} 轮]"
        can_spawn = bool(child.get("allowSubspawn")) and child["depth"] < team["maxDepth"]
        if not child.get("briefed"):
            if can_spawn:
                briefing = build_agent_briefing(team, child, str(CLI_PATH), child["tokenFile"])
            else:
                briefing = build_worker_contract(can_spawn=False)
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
        max_nodes = team["maxNodes"]
        remaining_nodes = max(0, max_nodes - node_count)
        subagent_turns = int(team.get("subagentTurns") or 0)
        rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
        return {
            "ok": True,
            "teamTitle": team["title"],
            "teamStatus": team["status"],
            "yourAlias": node["alias"],
            "yourDepth": node["depth"],
            "maxDepth": team["maxDepth"],
            "canSpawn": bool(node.get("allowSubspawn")) and node["depth"] < team["maxDepth"] and node_count < max_nodes,
            "nodeCount": node_count,
            "maxNodes": max_nodes,
            "remainingNodes": remaining_nodes,
            "usedTurns": team["usedTurns"],
            "maxTurns": team["maxTurns"],
            "remainingTurns": rem,
            "subagentTurns": subagent_turns,
            "maxSubagentTurns": _max_subagent_turns(team),
            "children": out,
        }

    async def node_spawn(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        if team["status"] == "paused":
            return {"ok": False, "error": "paused_by_user", "message": "用户已暂停或中断当前 Agent Team"}
        if team["status"] == "completed":
            # Finishing a milestone via `done` should never hard-lock follow-up tasks from the user
            async with self._lock:
                team["status"] = "active"
                team["updatedAt"] = now_ms()
                self._persist()
        if not node.get("allowSubspawn") or node["depth"] >= team["maxDepth"]:
            return {"ok": False, "error": "depth_limit", "message": f"当前节点无权派生下一级（最大深度 {team['maxDepth']}）"}
        if len(team["nodes"]) >= team["maxNodes"]:
            return {"ok": False, "error": "node_limit", "message": f"已达整树节点上限（{team['maxNodes']}）"}

        alias = (body.get("alias") or "").strip()
        if not alias:
            return {"ok": False, "error": "missing_alias", "message": "请提供 --alias 角色别名"}
        allowed = list(team.get("allowedAgents") or DEFAULT_ALLOWED_AGENTS)
        agent = (body.get("agent") or allowed[0]).strip()
        if agent not in allowed:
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

        brief = (body.get("brief") or "").strip()
        child_depth = node["depth"] + 1
        is_subagent_turn = child_depth >= 2
        needs_initial_text = agent == "Claude Code"

        if brief and not needs_initial_text:
            budget_err = self._check_turn_budget(team, child_depth)
            if budget_err:
                return budget_err

        init_text = ""
        pending_child = None
        pending_sk = None
        dispatch_rec = None
        turn_num = None
        if needs_initial_text:
            if brief:
                async with self._lock:
                    if team["status"] == "paused":
                        return {"ok": False, "error": "paused_by_user", "message": "用户已暂停或中断当前 Agent Team"}
                    if len(team["nodes"]) >= team["maxNodes"]:
                        return {"ok": False, "error": "node_limit", "message": f"已达整树节点上限（{team['maxNodes']}）"}
                    budget_err = self._check_turn_budget(team, child_depth)
                    if budget_err:
                        return budget_err
                    pending_sid = "pending-" + secrets.token_hex(8)
                    pending_child = self._add_node(
                        team,
                        host=team["host"],
                        agent=agent,
                        session_id=pending_sid,
                        alias=alias,
                        parent_key=node["sessionKey"],
                        depth=child_depth,
                        project=project,
                        allow_subspawn=team.get("allowSubspawn", True),
                        default_options=opts,
                        new_session=True,
                    )
                    pending_sk = pending_child["sessionKey"]
                    turn_num = self._consume_turn_budget(team, child_depth)
                    dispatch_rec = self._record_dispatch(team, node, pending_child, brief, turn_num, is_subagent_turn)
                    init_text = self._compose_turn_text(team, node, pending_child, brief, turn_num, is_subagent_turn)
                    team["updatedAt"] = now_ms()
                    self._persist()
            else:
                child_role = "Worker" if child_depth == 1 else "Sub-agent"
                init_text = f"[OneCode Team · From「{node['alias']}」]\n你已作为 {child_role}「{alias}」加入 Agent Team「{team['title']}」，请简要回复 READY 待命。"

        try:
            created = await self.runtime.live_call({
                "op": "create",
                "agent": agent,
                "project": project,
                "text": init_text,
                "options": create_opts,
                "localDesktop": team["host"] == "local",
            })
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
                    team["updatedAt"] = now_ms()
                    self._persist()
            raise

        sid = created["id"]
        proj = created.get("project") or project

        async with self._lock:
            if pending_child is not None:
                real_sk = session_key(team["host"], agent, sid)
                pending_child["sessionKey"] = real_sk
                pending_child["sessionId"] = sid
                pending_child["project"] = proj
                for n in team["nodes"]:
                    if n.get("parentKey") == pending_sk:
                        n["parentKey"] = real_sk
                for d in (team.get("dispatches") or []):
                    if d.get("fromKey") == pending_sk:
                        d["fromKey"] = real_sk
                    if d.get("toKey") == pending_sk:
                        d["toKey"] = real_sk
                if dispatch_rec is not None:
                    dispatch_rec["toKey"] = real_sk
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
                )
            self._persist()

        try:
            await self.runtime.live_call({"op": "rename", "agent": agent, "id": sid, "title": f"{child['alias']} · {team['title'][:24]}"})
        except Exception:
            pass

        initial_send = None
        if brief and not needs_initial_text:
            initial_send = await self.node_send(token, {
                "alias": child["alias"],
                "text": brief,
                "mode": "send",
                "wait": bool(body.get("wait")),
                "timeout": int(body.get("timeout") or 1800),
            })
        elif needs_initial_text and brief:
            reply, reply_err = await self._fetch_last_reply(child)
            if dispatch_rec is not None:
                async with self._lock:
                    dispatch_rec["replySummary"] = reply[:240]
                    if reply_err:
                        dispatch_rec["replyError"] = reply_err[:400]
                    self._persist()
            rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
            initial_send = {
                "ok": True,
                "status": "completed",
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
        max_nodes = team["maxNodes"]
        res = {
            "ok": True,
            "alias": child["alias"],
            "agent": child["agent"],
            "sessionId": child["sessionId"],
            "depth": child["depth"],
            "maxDepth": team["maxDepth"],
            "project": child["project"],
            "nodeCount": node_count,
            "maxNodes": max_nodes,
            "remainingNodes": max(0, max_nodes - node_count),
            "subagentTurns": int(team.get("subagentTurns") or 0),
            "maxSubagentTurns": _max_subagent_turns(team),
        }
        if initial_send is not None:
            res["initialSend"] = initial_send
        return res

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

    async def _fetch_last_reply(self, child):
        try:
            h = await self.runtime.host_query({"op": "history", "agent": child["agent"], "id": child["sessionId"], "limit": 24})
            items = h.get("items") or []
            for ev in reversed(items):
                if ev.get("kind") == "assistant" and not ev.get("activityType") and (ev.get("text") or "").strip():
                    return ev["text"].strip(), None
            for ev in reversed(items):
                if ev.get("kind") == "assistant" and (ev.get("text") or "").strip():
                    return ev["text"].strip(), None
            return "", None
        except Exception as e:
            err = f"{type(e).__name__}: {e}"
            sys.stderr.write(f"[onecode-orch] _fetch_last_reply failed for {child.get('alias')} ({child.get('sessionId')}): {err}\n")
            sys.stderr.flush()
            return "", err

    async def node_send(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        if team["status"] == "paused":
            return {"ok": False, "error": "paused_by_user", "message": "当前 Agent Team 已被用户暂停/中断"}
        child = self._find_child(team, node["sessionKey"], body.get("alias"))
        if not child:
            return {"ok": False, "error": "child_not_found", "message": f"找不到子节点: {body.get('alias')}"}
        raw_text = (body.get("text") or "").strip()
        if not raw_text:
            return {"ok": False, "error": "empty_text", "message": "消息内容不能为空"}

        is_subagent_turn = child["depth"] >= 2

        async with self._lock:
            if team["status"] == "completed":
                team["status"] = "active"
            budget_err = self._check_turn_budget(team, child["depth"])
            if budget_err:
                return budget_err
            turn_num = self._consume_turn_budget(team, child["depth"])
            dispatch_rec = self._record_dispatch(team, node, child, raw_text, turn_num, is_subagent_turn)
            dispatch_id = dispatch_rec["id"]
            full_text = self._compose_turn_text(team, node, child, raw_text, turn_num, is_subagent_turn)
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
        res = await self.runtime.live_call({
            "op": op,
            "agent": child["agent"],
            "id": child["sessionId"],
            "text": full_text,
            "options": turn_opts,
            "expectedTurnId": st0.get("turn") if op == "steer" else None,
        })
        if res.get("accepted") and turn_opts:
            child["optionsApplied"] = True
            self._persist()
        if not res.get("accepted"):
            return {"ok": False, "error": "not_accepted", "message": "目标节点未确认收到消息"}

        rem = None if team["maxTurns"] is None else max(0, team["maxTurns"] - team["usedTurns"])
        sub_turns = int(team.get("subagentTurns") or 0)
        max_sub_turns = _max_subagent_turns(team)
        if not body.get("wait"):
            return {
                "ok": True,
                "status": "sent",
                "dispatchId": dispatch_id,
                "turn": turn_num,
                "remainingTurns": rem,
                "subagentTurns": sub_turns,
                "maxSubagentTurns": max_sub_turns,
            }

        # Block quietly polling child status (0 parent tokens consumed) until done / question / paused / timeout
        timeout_s = max(10, min(7200, int(body.get("timeout") or 1800)))
        deadline = time.monotonic() + timeout_s
        saw_running = False
        await asyncio.sleep(1.2)
        while time.monotonic() < deadline:
            cur_team = self.state["teams"].get(team["id"])
            if not cur_team or cur_team["status"] != "active":
                dispatch_rec["status"] = "paused"
                dispatch_rec["finishedAt"] = now_ms()
                self._persist()
                return {"ok": False, "status": "paused_by_user", "error": "paused_by_user", "message": "用户中断了 Agent Team"}

            try:
                st = await asyncio.wait_for(
                    self.runtime.live_call({"op": "status", "agent": child["agent"], "id": child["sessionId"]}), 10
                )
            except Exception:
                await asyncio.sleep(2.5)
                continue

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
                dispatch_rec["status"] = "question"
                self._persist()
                return {
                    "ok": True,
                    "status": "question",
                    "alias": child["alias"],
                    "pendingQuestion": q0,
                    "remainingTurns": rem,
                    "subagentTurns": int(team.get("subagentTurns") or 0),
                    "maxSubagentTurns": max_sub_turns,
                }

            if st.get("running"):
                saw_running = True
            elif saw_running or (time.monotonic() > deadline - timeout_s + 4.0):
                reply, reply_err = await self._fetch_last_reply(child)
                dispatch_rec["status"] = "completed"
                dispatch_rec["replySummary"] = reply[:240]
                if reply_err:
                    dispatch_rec["replyError"] = reply_err[:400]
                dispatch_rec["finishedAt"] = now_ms()
                team["updatedAt"] = now_ms()
                self._persist()
                out = {
                    "ok": True,
                    "status": "completed",
                    "alias": child["alias"],
                    "turn": turn_num,
                    "replyText": reply[:12000],
                    "remainingTurns": rem,
                    "subagentTurns": int(team.get("subagentTurns") or 0),
                    "maxSubagentTurns": max_sub_turns,
                }
                if reply_err:
                    out["replyError"] = reply_err
                return out
            await asyncio.sleep(2.0)

        dispatch_rec["status"] = "timeout"
        self._persist()
        return {"ok": True, "status": "timeout", "alias": child["alias"], "message": f"等待 {timeout_s} 秒仍未完成，可用 status/read 继续跟进"}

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
        return {"ok": bool(res.get("accepted")), "result": res}

    async def node_interrupt(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        child = self._find_child(team, node["sessionKey"], body.get("alias"))
        if not child:
            return {"ok": False, "error": "child_not_found"}
        res = await self.runtime.live_call({"op": "interrupt", "agent": child["agent"], "id": child["sessionId"]})
        return {"ok": True, "alias": child["alias"], "result": res}

    async def node_done(self, token, body):
        team, node = self._find_by_token(token)
        if not team:
            raise PermissionError("无效的协同 Token")
        if node["depth"] != 0:
            return {"ok": False, "error": "lead_only", "message": "仅 Lead 可标记整个 Agent Team 完成"}
        summary = (body.get("summary") or "任务已完成").strip()
        async with self._lock:
            team["status"] = "completed"
            team["completionSummary"] = summary[:400]
            team["updatedAt"] = now_ms()
            self._persist()
        send_webhook_sync(
            self.state.get("webhooks"),
            f"✅ Agent Team 完成：{team['title']}",
            f"共协作 {team['usedTurns']} 轮 · {len(team['nodes'])} 个节点",
            summary[:140],
            urgent=False,
        )
        return {"ok": True, "status": "completed", "summary": summary}


def build_web_app(engine, admin_token):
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
        except PermissionError as e:
            return web.json_response({"ok": False, "error": str(e)}, status=401)
        except ValueError as e:
            return web.json_response({"ok": False, "error": str(e)}, status=400)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)[:300]}, status=500)

    app = web.Application()
    app.router.add_get("/health", lambda _r: web.json_response({"ok": True, "pid": os.getpid(), "host": engine.host_label}))

    # Admin routes (used by OneCode Desktop / Mobile Host)
    async def admin_list(r): check_admin(r); return web.json_response({"ok": True, "teams": engine.list_teams()})
    async def admin_create(r): check_admin(r); return await wrap(engine.create_team(await read_json(r)))
    async def admin_add(r): check_admin(r); b = await read_json(r); return await wrap(engine.add_member(b["teamId"], b.get("parentKey"), b.get("member") or {}))
    async def admin_remove(r): check_admin(r); b = await read_json(r); return await wrap(engine.remove_member(b["teamId"], b["sessionKey"]))
    async def admin_pause(r): check_admin(r); b = await read_json(r); return await wrap(engine.pause_team(b["teamId"]))
    async def admin_resume(r): check_admin(r); b = await read_json(r); return await wrap(engine.resume_team(b["teamId"]))
    async def admin_extend(r): check_admin(r); b = await read_json(r); return await wrap(engine.extend_turns(b["teamId"], b.get("delta", 20)))
    async def admin_extend_nodes(r): check_admin(r); b = await read_json(r); return await wrap(engine.extend_nodes(b["teamId"], b.get("delta", 8)))
    async def admin_rename(r): check_admin(r); b = await read_json(r); return await wrap(engine.rename_team(b["teamId"], b.get("title", "")))
    async def admin_delete(r): check_admin(r); b = await read_json(r); return await wrap(engine.delete_team(b["teamId"]))
    async def admin_webhooks(r): check_admin(r); b = await read_json(r); return web.json_response(engine.set_webhooks(b.get("webhooks") or []))

    app.router.add_post("/admin/list", admin_list)
    app.router.add_post("/admin/create", admin_create)
    app.router.add_post("/admin/addMember", admin_add)
    app.router.add_post("/admin/removeMember", admin_remove)
    app.router.add_post("/admin/pause", admin_pause)
    app.router.add_post("/admin/resume", admin_resume)
    app.router.add_post("/admin/extend", admin_extend)
    app.router.add_post("/admin/extendNodes", admin_extend_nodes)
    app.router.add_post("/admin/rename", admin_rename)
    app.router.add_post("/admin/delete", admin_delete)
    app.router.add_post("/admin/webhooks", admin_webhooks)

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
    app.router.add_post("/node/read", make_node_handler(engine.node_read))
    app.router.add_post("/node/diff", make_node_handler(engine.node_diff))
    app.router.add_post("/node/answer", make_node_handler(engine.node_answer))
    app.router.add_post("/node/interrupt", make_node_handler(engine.node_interrupt))
    app.router.add_post("/node/done", make_node_handler(engine.node_done))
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
                return info
    except Exception:
        return None
    return None


def pick_port(preferred):
    for p in (preferred, 0):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", p))
            port = s.getsockname()[1]
            s.close()
            return port
        except OSError:
            s.close()
    raise RuntimeError("No free localhost port")


async def run_daemon(host_label, port):
    from aiohttp import web

    ensure_dirs()
    install_cli()
    lock_fd = open(LOCK_FILE, "w")
    try:
        fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        existing = read_running_daemon()
        if existing:
            print(json.dumps(existing))
            return
        raise

    actual_port = pick_port(port)
    admin_token = secrets.token_urlsafe(32)
    base_url = f"http://127.0.0.1:{actual_port}"
    engine = TeamEngine(LocalRuntimeAdapter(host_label), base_url, host_label=host_label)
    # Refresh token files with current daemon URL on restart so existing Teams keep working across daemon restarts
    for team in engine.state.get("teams", {}).values():
        for node in team.get("nodes", []):
            if node.get("token"):
                existing_tf = node.get("tokenFile")
                target_tf = existing_tf if (existing_tf and Path(existing_tf).parent == TOKENS_DIR) else None
                node["tokenFile"] = write_node_token_file(
                    team["id"], node["sessionKey"], base_url, node["token"], node["alias"], target_path=target_tf
                )
    save_state(engine.state)

    app = build_web_app(engine, admin_token)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", actual_port)
    await site.start()

    info = {"pid": os.getpid(), "port": actual_port, "url": base_url, "adminToken": admin_token, "host": host_label}
    tmp = DAEMON_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(info, f)
    os.replace(tmp, DAEMON_FILE)

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass
    await stop.wait()
    await runner.cleanup()


def ensure_daemon_running(host_label, port):
    existing = read_running_daemon()
    if existing:
        install_cli()
        return existing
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


def admin_cli_call(op, payload, host_label, port):
    info = ensure_daemon_running(host_label, port)
    if op == "ensure":
        return {"ok": True, "pid": info["pid"], "port": info["port"], "host": info.get("host", host_label)}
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
    with opener.open(req, timeout=180) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def main():
    ap = argparse.ArgumentParser(description="OneCode Agent Team daemon & admin interface")
    ap.add_argument("--daemon", action="store_true", help="Run persistent HTTP daemon on 127.0.0.1")
    ap.add_argument("--host-label", default="local")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--admin", default="", help="Admin op: ensure|list|create|addMember|removeMember|pause|resume|extend|delete|webhooks")
    args = ap.parse_args()

    if args.daemon:
        asyncio.run(run_daemon(args.host_label, args.port))
        return

    if args.admin:
        raw = sys.stdin.read().strip()
        payload = json.loads(raw) if raw else {}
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
