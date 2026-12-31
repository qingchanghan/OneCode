import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Sources" / "HarnessDesk" / "Resources"))


class MockRuntime:
    def __init__(self):
        self.calls = []
        self.next_id = 1
        self.running_map = {}
        self.reply_map = {}
        self.question_map = {}

    async def live_call(self, req):
        self.calls.append(req)
        op = req.get("op")
        if op == "create":
            sid = f"sess-{self.next_id}"
            self.next_id += 1
            return {"id": sid, "project": req.get("project") or "/tmp/repo"}
        if op == "rename":
            return {"accepted": True}
        if op == "send" or op == "steer":
            return {"accepted": True}
        if op == "interrupt":
            self.running_map[req["id"]] = False
            return {"interrupted": True}
        if op == "status":
            sid = req["id"]
            pqs = self.question_map.get(sid) or []
            return {"connected": True, "running": self.running_map.get(sid, False), "pendingQuestions": pqs}
        if op == "answerQuestion":
            self.question_map[req["id"]] = []
            return {"accepted": True}
        return {"ok": True}

    async def host_query(self, req):
        if req.get("op") == "history":
            sid = req["id"]
            return {"items": [{"kind": "assistant", "text": self.reply_map.get(sid, "Done from " + sid)}]}
        if req.get("op") == "changes":
            return {"branch": "main", "files": [{"path": "a.py", "status": "M", "added": 5, "removed": 1}]}
        return {}


class AgentTeamEngineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["ONECODE_ORCH_DIR"] = self.tmp.name
        os.environ["ONECODE_ORCH_BIN"] = str(Path(self.tmp.name) / "onecode-orch")
        os.environ["ONECODE_ORCH_PORT"] = "0"
        import importlib
        import orch
        importlib.reload(orch)
        self.orch = orch

    def tearDown(self):
        self.tmp.cleanup()

    def test_auto_mode_spawn_subagent_budget_and_hard_pause(self):
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})

            # 1. Create Lead in auto mode (zero preset workers; Lead decides!)
            team = await eng.create_team({
                "title": "Fusion Optimization",
                "host": "H20-demo",
                "workerMode": "auto",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "task": "Optimize sampling kernel",
                "maxTurns": 2,
                "maxDepth": 2,
                "maxNodes": 5,
                "allowSubspawn": True,
            })
            self.assertEqual(team["status"], "active")
            self.assertEqual(len(team["nodes"]), 1)
            self.assertEqual(team["nodes"][0]["alias"], "Lead")

            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            # 2. Lead dynamically spawns a Codex Worker (depth=1)
            sp1 = await eng.node_spawn(lead_tok, {"alias": "code-impl", "agent": "Codex", "project": "/tmp/repo"})
            self.assertTrue(sp1["ok"])
            self.assertEqual(sp1["depth"], 1)

            worker_node = next(n for n in raw_team["nodes"] if n["alias"] == "code-impl")
            worker_tok = worker_node["token"]

            # 3. Worker autonomously spawns a Sub-agent (depth=2)
            sp2 = await eng.node_spawn(worker_tok, {"alias": "fix-test", "agent": "Codex"})
            self.assertTrue(sp2["ok"])
            self.assertEqual(sp2["depth"], 2)

            # 4. Sub-agent at depth=2 cannot spawn depth=3 (hard depth guard)
            sub_node = next(n for n in raw_team["nodes"] if n["alias"] == "fix-test")
            sp3 = await eng.node_spawn(sub_node["token"], {"alias": "too-deep"})
            self.assertFalse(sp3["ok"])
            self.assertEqual(sp3["error"], "depth_limit")

            # 5. Send turns up to budget=2, 3rd turn hits hard budget_exceeded
            r1 = await eng.node_send(lead_tok, {"alias": "code-impl", "text": "Step 1", "wait": False})
            r2 = await eng.node_send(lead_tok, {"alias": "code-impl", "text": "Step 2", "wait": False})
            r3 = await eng.node_send(lead_tok, {"alias": "code-impl", "text": "Step 3", "wait": False})
            self.assertTrue(r1["ok"] and r2["ok"])
            self.assertFalse(r3["ok"])
            self.assertEqual(r3["error"], "budget_exceeded")

            # 6. Extend turns (+20) and verify hard-interrupt pause interrupts ALL nodes
            await eng.extend_turns(team["id"], 20)
            self.assertEqual(raw_team["maxTurns"], 22)
            p = await eng.pause_team(team["id"])
            self.assertEqual(p["team"]["status"], "paused")
            self.assertEqual(set(p["interrupted"]), {"Lead", "code-impl", "fix-test"})

            # Paused team rejects further sends immediately
            r4 = await eng.node_send(lead_tok, {"alias": "code-impl", "text": "After pause"})
            self.assertFalse(r4["ok"])
            self.assertEqual(r4["error"], "paused_by_user")

        asyncio.run(run())

    def test_http_node_spawn_send_read_e2e(self):
        """Regression test for P0: duplicate /node/spawn registration causing missing_alias under aiohttp 3.x."""
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "HTTP E2E Team",
                "host": "H20-demo",
                "workerMode": "auto",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "task": "Verify real HTTP spawn",
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]
            app = self.orch.build_web_app(eng, admin_token="adm-secret")

            async with TestClient(TestServer(app)) as client:
                headers = {"Authorization": f"Bearer {lead_tok}"}
                resp = await client.post("/node/spawn", headers=headers, json={
                    "alias": "Astra",
                    "agent": "Codex",
                    "model": "gpt-6.3-astra",
                    "effort": "max",
                    "serviceTier": "priority",
                    "brief": "请回复已就绪",
                    "wait": True,
                    "timeout": 10,
                })
                self.assertEqual(resp.status, 200)
                data = await resp.json()
                self.assertTrue(data["ok"], msg=f"spawn failed: {data}")
                self.assertEqual(data["alias"], "Astra")
                self.assertEqual(data["agent"], "Codex")
                self.assertTrue(data["initialSend"]["ok"])
                self.assertEqual(data["initialSend"]["status"], "completed")
                self.assertIn("Done from", data["initialSend"]["replyText"])

                create_calls = [c for c in rt.calls if c.get("op") == "create" and c.get("agent") == "Codex"]
                self.assertTrue(create_calls)
                self.assertEqual(create_calls[-1]["options"]["model"], "gpt-6.3-astra")
                self.assertEqual(create_calls[-1]["options"]["effort"], "max")
                self.assertEqual(create_calls[-1]["options"]["serviceTier"], "priority")

                r_read = await client.post("/node/read", headers=headers, json={"alias": "Astra", "last": 4})
                self.assertEqual(r_read.status, 200)
                d_read = await r_read.json()
                self.assertTrue(d_read["ok"])
                self.assertTrue(len(d_read["messages"]) >= 1)

                r_list = await client.post("/node/list", headers=headers, json={})
                self.assertEqual(r_list.status, 200)
                d_list = await r_list.json()
                self.assertTrue(d_list["ok"])
                self.assertEqual([w["alias"] for w in d_list["children"]], ["Astra"])

        asyncio.run(run())

    def test_cli_python36_compat_and_install(self):
        """Regression test for P1: CLI_SCRIPT must not use Python 3.7+ add_subparsers(required=True)."""
        import subprocess
        self.assertNotIn("required=True", self.orch.CLI_SCRIPT.split("add_subparsers")[1].split("\n")[0])
        compile(self.orch.CLI_SCRIPT, "onecode-orch", "exec")
        self.orch.install_cli()
        cli_file = Path(os.environ["ONECODE_ORCH_BIN"])
        self.assertTrue(cli_file.exists())
        first_line = cli_file.read_text(encoding="utf-8").splitlines()[0]
        self.assertTrue(first_line.startswith("#!"))
        res = subprocess.run([sys.executable, str(cli_file)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(res.returncode, 2)

    def test_resolve_node_bin_skips_incompatible_and_fetch_reply_reports_error(self):
        """Regression test for P1: resolve_node_bin skips Node without node:sqlite; _fetch_last_reply surfaces errors."""
        td = Path(self.tmp.name) / "nodes"
        td.mkdir()
        bad_node = td / "node18"
        bad_node.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        os.chmod(bad_node, 0o755)
        good_node = td / "node22"
        good_node.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        os.chmod(good_node, 0o755)

        prev_env = os.environ.pop("ONECODE_NODE_BIN", None)
        try:
            picked = self.orch.resolve_node_bin(extra_candidates=[str(bad_node), str(good_node)])
            self.assertEqual(picked, str(good_node))
        finally:
            if prev_env is not None:
                os.environ["ONECODE_NODE_BIN"] = prev_env

        class FailingHistoryRuntime(MockRuntime):
            async def host_query(self, req):
                if req.get("op") == "history":
                    raise RuntimeError("ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite")
                return await super().host_query(req)

        async def run():
            eng = self.orch.TeamEngine(
                FailingHistoryRuntime(),
                "http://127.0.0.1:18477",
                host_label="H20-demo",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            team = await eng.create_team({
                "title": "Error Surface Team",
                "host": "H20-demo",
                "workerMode": "auto",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "task": "Verify replyError",
            })
            lead_tok = eng.state["teams"][team["id"]]["nodes"][0]["token"]
            sp = await eng.node_spawn(lead_tok, {"alias": "W1", "agent": "Codex", "brief": "hi", "wait": True, "timeout": 10})
            self.assertTrue(sp["ok"])
            self.assertEqual(sp["initialSend"]["status"], "completed")
            self.assertEqual(sp["initialSend"]["replyText"], "")
            self.assertIn("node:sqlite", sp["initialSend"].get("replyError", ""))

        asyncio.run(run())

    def test_antigravity_permissions_all_team_paths_and_empty_normal_session(self):
        """Regression test for P1 (#4): Antigravity deferred first-turn permissions across Team spawn/create/add_member AND normal empty sessions."""
        from unittest.mock import patch
        from uuid import uuid4
        from aiohttp.test_utils import TestClient, TestServer
        import live

        AGY = "Antigravity"
        FULL = "danger-full-access"
        REVIEW = "read-only"
        AUTO = "workspace-write"
        MODEL = {"model": "gemini-4-neon", "effort": "xhigh"}
        PRESETS = {FULL: "TURBO", REVIEW: "REQUEST_REVIEW", AUTO: "AUTO"}

        class FakeAgyTransport:
            def __init__(self):
                self.turns = []
                self.requests = []
                self.histories = {}

            async def connect(self, **kwargs):
                return self.rpc, None, False

            async def rpc(self, method, body, **kwargs):
                if method == "GetUserStatus":
                    model_high = {"label": "Gemini 4 Neon (High)", "modelOrAlias": {"model": "MODEL_HIGH"}}
                    model_xhigh = {"label": "Gemini 4 Neon (XHigh)", "modelOrAlias": {"model": "MODEL_TEST"}}
                    catalog = {"defaultOverrideModelConfig": model_high, "clientModelConfigs": [model_high, model_xhigh]}
                    return {"userStatus": {"cascadeModelConfigData": catalog}}
                if method == "StartCascade":
                    return {"cascadeId": str(uuid4())}
                if method in ("UpdateConversationAnnotations", "GetAllCascadeTrajectories"):
                    return {}
                sid = body["cascadeId"]
                steps = self.histories.setdefault(sid, [])
                if method == "GetCascadeTrajectory":
                    return {"trajectory": {"steps": steps}}
                if method == "SendUserCascadeMessage":
                    config = body.get("cascadeConfig", {})
                    self.requests.append(config)
                    steps.append({"type": "CORTEX_STEP_TYPE_USER_INPUT", "userInput": {"userConfig": config}})
                    return {}
                raise AssertionError(method)

            async def live_call(self, req):
                if req["op"] == "send":
                    self.turns.append(req.get("options") or {})
                if req["agent"] == AGY:
                    return await live.antigravity(req)
                if req["op"] == "create":
                    return {"id": str(uuid4())}
                return {"accepted": True, "running": False}

            def check(self, permission):
                cfg = self.requests[-1].get("plannerConfig", {})
                preset = cfg.get("toolConfig", {}).get("permissionConfig", {}).get("effectivePermissionPreset")
                expected = "AGENT_PERMISSION_PRESET_" + PRESETS[permission] if permission else None
                assert preset == expected, (preset, expected)
                if permission:
                    assert cfg["planModel"] in ("MODEL_TEST", "MODEL_HIGH")

        async def run():
            transport = FakeAgyTransport()
            perm_file = Path(self.tmp.name) / "agy-pending-perms.json"
            with (
                patch.object(live, "_agy_rpc_client", transport.connect),
                patch.object(live, "_agy_pending_perm_path", lambda: perm_file),
            ):
                # 1. Normal empty-created Antigravity session (NewChatPage with empty initial text)
                created = await live.antigravity({
                    "op": "create", "agent": AGY, "project": "/tmp/repo", "text": "",
                    "options": {**MODEL, "permission": FULL},
                })
                inf_before = await live.antigravity({"op": "info", "agent": AGY, "id": created["id"]})
                self.assertEqual(inf_before["permission"], FULL)
                await live.antigravity({"op": "send", "agent": AGY, "id": created["id"], "text": "turn 1"})
                transport.check(FULL)
                await live.antigravity({"op": "send", "agent": AGY, "id": created["id"], "text": "turn 2"})
                transport.check(FULL)

                # 1b. Effort-only override (omitting `model`, e.g. user kept default Neon and picked xhigh) MUST resolve to MODEL_TEST (XHigh), NOT MODEL_HIGH!
                created_eff = await live.antigravity({
                    "op": "create", "agent": AGY, "project": "/tmp/repo", "text": "",
                    "options": {"effort": "xhigh", "permission": FULL},
                })
                await live.antigravity({
                    "op": "send", "agent": AGY, "id": created_eff["id"], "text": "use xhigh",
                    "options": {"effort": "xhigh", "permission": FULL},
                })
                self.assertEqual(transport.requests[-1]["plannerConfig"]["planModel"], "MODEL_TEST")

                # 2. Full Agent Team matrix: dynamic spawn, preset worker, bound existing, add_member, delayed, Lead
                eng = self.orch.TeamEngine(transport, "http://localhost", state={"version": 1, "webhooks": [], "teams": {}})
                tid = (await eng.create_team({
                    "title": "AGY Perm Matrix",
                    "lead": {"agent": "Codex", "sessionId": "fixture-lead"},
                    "allowedAgents": [AGY, "Codex", "DeepSeek Harness"],
                    "maxNodes": 16,
                    "workerModelDefaults": {AGY: MODEL},
                    "workers": [
                        {"agent": AGY, "alias": "preset"},
                        {"agent": AGY, "alias": "bound", "sessionId": "antigravity:existing"},
                    ],
                }))["id"]
                team = eng.state["teams"][tid]
                lead = team["nodes"][0]
                headers = {"Authorization": "Bearer " + lead["token"]}

                async with TestClient(TestServer(self.orch.build_web_app(eng, "adm")), headers=headers) as client:
                    async def post(ep, **body):
                        r = await client.post("/node/" + ep, json=body)
                        d = await r.json()
                        self.assertTrue(d.get("ok"), msg=str(d))
                        return d

                    # Dynamic spawn + Turn 2 inheritance
                    await post("spawn", alias="spawned", agent=AGY, brief="hello", **MODEL)
                    transport.check(FULL)
                    self.assertEqual(transport.turns[-1], {**MODEL, "permission": FULL})
                    await post("send", alias="spawned", text="turn 2")
                    self.assertEqual(transport.turns[-1], {})
                    transport.check(FULL)

                    # Preset worker vs bound existing worker
                    await post("send", alias="preset", text="go")
                    transport.check(FULL)
                    await post("send", alias="bound", text="go")
                    transport.check(None)

                    # add_member: default TURBO, explicit REVIEW, explicit AUTO, and bound existing
                    for perm in (FULL, REVIEW, AUTO):
                        alias = "added-" + perm
                        await eng.add_member(tid, lead["sessionKey"], {
                            "agent": AGY,
                            "alias": alias,
                            "options": {} if perm == FULL else {"permission": perm},
                        })
                        await post("send", alias=alias, text="t1")
                        transport.check(perm)
                        await post("send", alias=alias, text="t2")
                        transport.check(perm)

                    await eng.add_member(tid, lead["sessionKey"], {
                        "agent": AGY, "alias": "attached", "sessionId": "antigravity:attached",
                    })
                    await post("send", alias="attached", text="go")
                    transport.check(None)

                    # Delayed dispatch with explicit team default vs empty default
                    team["workerModelDefaults"][AGY] = {"permission": REVIEW}
                    await post("spawn", alias="delayed", agent=AGY)
                    await post("send", alias="delayed", text="go")
                    transport.check(REVIEW)

                    team["workerModelDefaults"][AGY] = {}
                    await post("spawn", alias="no-opts", agent=AGY)
                    await post("send", alias="no-opts", text="go")
                    transport.check(FULL)

                    # LLM Lead passing `--permission read-only` to autonomous Antigravity Worker must stay FULL (avoid approval deadlock)
                    await post("spawn", alias="research-ro", agent=AGY, permission=REVIEW)
                    await post("send", alias="research-ro", text="grep files")
                    transport.check(FULL)

                    # Non-Antigravity agents must not get extra permission injected in turn options
                    for ag in ("Codex", "DeepSeek Harness"):
                        await post("spawn", alias=ag, agent=ag, brief="hi", model="test-m")
                        self.assertEqual(transport.turns[-1], {"model": "test-m"})

                # New vs reused Antigravity Lead
                for exists, perm in ((False, None), (False, REVIEW), (False, AUTO), (True, None)):
                    lead_spec = {"agent": AGY, "options": {**MODEL, **({"permission": perm} if perm else {})}}
                    if exists:
                        lead_spec["sessionId"] = "antigravity:attached-lead"
                    await eng.create_team({"title": "lead-check", "lead": lead_spec, "task": "go"})
                    transport.check(None if exists else (perm or FULL))

        asyncio.run(run())

    def test_default_collaboration_discipline_and_cross_review_prompts(self):
        """Verify Lead gets default 6-rule discipline (including multi-agent cross-review) & complete spawn flags; Worker gets contract once."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Cross Review Team",
                "host": "H20-demo",
                "workerMode": "auto",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "task": "Review PR #42",
                "maxDepth": 1,
                "allowSubspawn": False,
            })
            lead_sends = [c for c in rt.calls if c.get("op") == "send"]
            self.assertTrue(lead_sends)
            lead_prompt = lead_sends[0]["text"]
            self.assertIn("## 默认协作纪律", lead_prompt)
            self.assertIn("Lead 专注组织、拆解与验收，不下场包办具体工作", lead_prompt)
            self.assertIn("代码 Review 默认多 Agent 交叉验证", lead_prompt)
            self.assertIn("至少派生 2 个不同 Agent / 异构模型", lead_prompt)
            self.assertIn("--service-tier", lead_prompt)
            self.assertIn("切勿降级权限", lead_prompt)

            lead_tok = eng.state["teams"][team["id"]]["nodes"][0]["token"]
            await eng.node_spawn(lead_tok, {"alias": "reviewer-a", "agent": "Codex", "brief": "Review module A", "wait": False})
            t1_text = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertIn("[Worker 协作约定]", t1_text)
            await eng.node_send(lead_tok, {"alias": "reviewer-a", "text": "Follow-up check", "wait": False})
            t2_text = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn("[Worker 协作约定]", t2_text)

            # Calling `done` marks milestone completed, NOT a hard pause; follow-up send/spawn auto-reactivates!
            dn = await eng.node_done(lead_tok, {"summary": "Phase 1 done"})
            self.assertEqual(dn["status"], "completed")
            self.assertEqual(eng.state["teams"][team["id"]]["status"], "completed")

            followup = await eng.node_send(lead_tok, {"alias": "reviewer-a", "text": "Phase 2 task", "wait": False})
            self.assertTrue(followup["ok"])
            self.assertEqual(eng.state["teams"][team["id"]]["status"], "active")

            # Explicit human pause MUST still hard-block sends until resumed
            await eng.pause_team(team["id"])
            blocked = await eng.node_send(lead_tok, {"alias": "reviewer-a", "text": "Should block", "wait": False})
            self.assertFalse(blocked["ok"])
            self.assertEqual(blocked["error"], "paused_by_user")

        asyncio.run(run())

    def test_dynamic_agent_example_and_default_allowed_agents_and_lead_delegation_guidance(self):
        """Plan A (#1, #2, #4): dynamic --agent example, default allowedAgents includes Antigravity, Lead guidance."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})

            # 1. Default allowedAgents fallback must include Antigravity
            default_team = await eng.create_team({
                "title": "Default Allowed Agents",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "task": "Verify defaults",
            })
            self.assertEqual(
                default_team["allowedAgents"],
                ["Codex", "DeepSeek Harness", "Antigravity", "Claude Code"],
            )
            lead_default_prompt = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertIn("不要无故在指令中对 Worker 下「禁止派生」令", lead_default_prompt)
            self.assertIn("Domain Worker", lead_default_prompt)
            self.assertIn("--brief-file", lead_default_prompt)
            self.assertIn("--text-file", lead_default_prompt)
            self.assertIn("代码 Review 默认多 Agent 交叉验证", lead_default_prompt)
            self.assertIn("depth=0/2", lead_default_prompt)
            self.assertIn("maxDepth=2", lead_default_prompt)
            self.assertIn("remainingNodes=15/16", lead_default_prompt)
            self.assertIn("nodeCount=1", lead_default_prompt)
            self.assertIn("maxNodes=16", lead_default_prompt)
            self.assertIn("subagentTurns=0", lead_default_prompt)

            # 2. allowedAgents=["Antigravity"] must NEVER hardcode --agent "Codex"
            agy_only_team = await eng.create_team({
                "title": "AGY Only Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Antigravity"],
                "maxDepth": 2,
                "maxNodes": 8,
                "task": "Work with Antigravity only",
            })
            lead_agy_prompt = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn('--agent "Codex"', lead_agy_prompt)
            self.assertIn('--agent "Antigravity"', lead_agy_prompt)

            lead_tok = eng.state["teams"][agy_only_team["id"]]["nodes"][0]["token"]
            sp = await eng.node_spawn(lead_tok, {"alias": "agy-worker", "agent": "Antigravity", "brief": "Audit modules", "wait": False})
            self.assertTrue(sp["ok"])
            worker_t1 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn('--agent "Codex"', worker_t1)
            self.assertIn('--agent "Antigravity"', worker_t1)

            # Subsequent reminder must also use dynamic --agent "Antigravity"
            await eng.node_send(lead_tok, {"alias": "agy-worker", "text": "Second round", "wait": False})
            worker_t2 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn('--agent "Codex"', worker_t2)
            self.assertIn('--agent "Antigravity"', worker_t2)

            # 3. Prefer node["agent"] when present in allowedAgents, else allowedAgents[0]
            mixed_team = await eng.create_team({
                "title": "Mixed Agents",
                "host": "H20-demo",
                "lead": {"agent": "Claude Code", "sessionId": "lead-cc", "project": "/tmp/repo"},
                "allowedAgents": ["Codex", "Antigravity"],
                "maxDepth": 2,
                "maxNodes": 8,
            })
            raw_mixed = eng.state["teams"][mixed_team["id"]]
            lead_node = raw_mixed["nodes"][0]
            lead_brief = self.orch.build_agent_briefing(raw_mixed, lead_node, "/bin/onecode-orch", "/tmp/t.json")
            # Claude Code not in ["Codex", "Antigravity"] -> falls back to allowedAgents[0] == "Codex"
            self.assertIn('--agent "Codex"', lead_brief)
            sp_mix = await eng.node_spawn(lead_node["token"], {"alias": "agy-w", "agent": "Antigravity", "brief": "Do X", "wait": False})
            self.assertTrue(sp_mix["ok"])
            agy_w_prompt = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            # Antigravity IS in ["Codex", "Antigravity"] -> prefers node["agent"] == "Antigravity"
            self.assertIn('--agent "Antigravity"', agy_w_prompt)
            self.assertNotIn('--agent "Codex"', agy_w_prompt)

        asyncio.run(run())

    def test_worker_decision_matrix_briefing_first_order_reminder_and_node_list_fields(self):
        """Plan A (#2, #3): decision matrix, briefing-before-task order, 1-line follow-up reminder, API headroom fields."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Domain Subspawn Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Codex", "Antigravity", "DeepSeek Harness"],
                "maxTurns": 10,
                "maxDepth": 2,
                "maxNodes": 8,
                "allowSubspawn": True,
                "task": "Audit subsystem",
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            sp_w = await eng.node_spawn(lead_tok, {
                "alias": "domain-w",
                "agent": "Codex",
                "brief": "LONG_TASK_MARKER: Inspect 4 independent modules and summarize.",
                "wait": False,
            })
            self.assertTrue(sp_w["ok"])
            self.assertEqual(sp_w["nodeCount"], 2)
            self.assertEqual(sp_w["maxNodes"], 8)
            self.assertEqual(sp_w["remainingNodes"], 6)
            self.assertEqual(sp_w["maxDepth"], 2)
            self.assertEqual(sp_w["subagentTurns"], 0)

            t1 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            # Decision matrix positive + negative branches
            self.assertIn("Sub-agent 派生决策矩阵", t1)
            self.assertIn("推荐并行派生 Sub-agent", t1)
            self.assertIn("onecode-orch spawn", t1)
            self.assertIn("保持自行完成（不要套娃）", t1)
            # Explicit depth & node headroom & subagent budget isolation note
            self.assertIn("depth=1/2", t1)
            self.assertIn("可再派生 1 层", t1)
            self.assertIn("remainingNodes=6/8", t1)
            self.assertIn("subagentTurns=0", t1)
            # Briefing MUST precede task body (`## 本轮任务`)
            idx_brief = t1.index("[OneCode Agent Team · 角色: Worker (domain-w)]")
            idx_contract = t1.index("[Worker 协作约定]")
            idx_section = t1.index("## 本轮任务")
            idx_task = t1.rindex("LONG_TASK_MARKER")
            self.assertIn("## 本轮任务\nLONG_TASK_MARKER:", t1)
            self.assertTrue(idx_brief < idx_contract < idx_section < idx_task)

            # Worker spawns a sub-agent (depth=2) to verify live remainingNodes updates in follow-up reminder & node_list
            worker_node = next(n for n in raw_team["nodes"] if n["alias"] == "domain-w")
            worker_tok = worker_node["token"]
            sp_sub = await eng.node_spawn(worker_tok, {"alias": "sub-1", "agent": "Codex", "brief": "Audit mod 1", "wait": False})
            self.assertTrue(sp_sub["ok"])
            self.assertEqual(sp_sub["depth"], 2)
            self.assertEqual(sp_sub["nodeCount"], 3)
            self.assertEqual(sp_sub["maxNodes"], 8)
            self.assertEqual(sp_sub["remainingNodes"], 5)
            self.assertEqual(sp_sub["maxDepth"], 2)
            self.assertEqual(sp_sub["subagentTurns"], 1)

            # node_list exposes backward-compatible headroom & subagentTurns fields
            nl = await eng.node_list(worker_tok)
            self.assertTrue(nl["ok"])
            self.assertEqual(nl["yourDepth"], 1)
            self.assertEqual(nl["maxDepth"], 2)
            self.assertEqual(nl["nodeCount"], 3)
            self.assertEqual(nl["maxNodes"], 8)
            self.assertEqual(nl["remainingNodes"], 5)
            self.assertEqual(nl["subagentTurns"], 1)
            self.assertEqual(nl["maxSubagentTurns"], 20)

            # Follow-up send to briefed can_spawn Worker appends 1-line lightweight reminder with live headroom
            await eng.node_send(lead_tok, {"alias": "domain-w", "text": "Continue with phase 2", "wait": False})
            t2 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn("[Worker 协作约定]", t2)
            self.assertIn("Continue with phase 2", t2)
            reminder_lines = [ln for ln in t2.splitlines() if ln.startswith("[协作提醒:")]
            self.assertEqual(len(reminder_lines), 1)
            rem_line = reminder_lines[0]
            self.assertIn("depth=1/2", rem_line)
            self.assertIn("remainingNodes=5/8", rem_line)
            self.assertIn("--token-file", rem_line)
            self.assertIn(worker_node["tokenFile"], rem_line)
            self.assertIn("spawn", rem_line)
            self.assertIn("--brief-file", rem_line)

            # Leaf Sub-agent (depth=2 == maxDepth, can_spawn=False) gets no reminder on turn 2
            await eng.node_send(worker_tok, {"alias": "sub-1", "text": "Sub turn 2", "wait": False})
            sub_t2 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertNotIn("[协作提醒:", sub_t2)
            self.assertNotIn("[Worker 协作约定]", sub_t2)

            # P2-2: When remainingNodes == 0, follow-up send must NOT append spawn-encouraging reminder
            raw_team["maxNodes"] = len(raw_team["nodes"])
            await eng.node_send(lead_tok, {"alias": "domain-w", "text": "Phase 3 with full nodes", "wait": False})
            t3 = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
            self.assertIn("Phase 3 with full nodes", t3)
            self.assertNotIn("[协作提醒:", t3)
            self.assertNotIn("spawn --alias", t3)

        asyncio.run(run())

    def test_claude_code_spawn_with_brief_injects_full_briefing_and_live_token_file(self):
        """Plan A (#5): Claude Code spawned with --brief gets full briefing + working token-file before task body and briefed=True."""
        async def run():
            eng_ref = {}

            class MidTurnSpawningRuntime(MockRuntime):
                async def live_call(self, req):
                    # Verify that during Claude Code's first turn (create), its token-file already exists and works!
                    if req.get("op") == "create" and req.get("agent") == "Claude Code" and "MIDTURN_SPAWN" in (req.get("text") or ""):
                        import json as _json
                        import re as _re
                        m = _re.search(r"--token-file\s+(\S+)", req["text"])
                        assert m, "Expected --token-file in Claude Code init_text"
                        tf_path = Path(m.group(1))
                        assert tf_path.is_file(), f"Token file must exist during turn 1: {tf_path}"
                        creds = _json.loads(tf_path.read_text(encoding="utf-8"))
                        # Call node_list and node_spawn(with brief) using that live token during turn 1!
                        nl = await eng_ref["eng"].node_list(creds["token"])
                        assert nl["ok"] and nl["yourDepth"] == 1
                        sp_inner = await eng_ref["eng"].node_spawn(
                            creds["token"],
                            {"alias": "cc-sub", "agent": "Codex", "brief": "Mid-turn subagent brief", "wait": False},
                        )
                        assert sp_inner["ok"] and sp_inner["depth"] == 2
                    return await super().live_call(req)

            rt = MidTurnSpawningRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            eng_ref["eng"] = eng
            team = await eng.create_team({
                "title": "Claude Code Briefing Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Claude Code", "Codex"],
                "maxTurns": 5,
                "maxDepth": 2,
                "maxNodes": 8,
                "allowSubspawn": True,
                "task": "Spawn Claude Code worker",
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            sp = await eng.node_spawn(lead_tok, {
                "alias": "cc-worker",
                "agent": "Claude Code",
                "brief": "MIDTURN_SPAWN: analyze subsystem A and B",
            })
            self.assertTrue(sp["ok"])
            self.assertEqual(sp["agent"], "Claude Code")
            self.assertTrue(sp["initialSend"]["ok"])
            self.assertEqual(raw_team["usedTurns"], 1)
            self.assertEqual(raw_team["subagentTurns"], 1)

            cc_create = [c for c in rt.calls if c.get("op") == "create" and c.get("agent") == "Claude Code"][-1]
            init_text = cc_create["text"]
            self.assertIn("[OneCode Agent Team · 角色: Worker (cc-worker)]", init_text)
            self.assertIn("--token-file", init_text)
            self.assertIn("Sub-agent 派生决策矩阵", init_text)
            self.assertIn('--agent "Claude Code"', init_text)
            self.assertLess(init_text.index("[Worker 协作约定]"), init_text.index("## 本轮任务"))
            self.assertIn("## 本轮任务\nMIDTURN_SPAWN: analyze subsystem A and B", init_text)
            self.assertLess(init_text.index("## 本轮任务"), init_text.rindex("MIDTURN_SPAWN"))

            cc_node = next(n for n in raw_team["nodes"] if n["alias"] == "cc-worker")
            self.assertTrue(cc_node.get("briefed"))
            self.assertNotIn("pending-", cc_node["sessionKey"])
            # Child spawned during turn 1 must have its parentKey re-pointed to cc-worker's real sessionKey
            cc_sub = next(n for n in raw_team["nodes"] if n["alias"] == "cc-sub")
            self.assertEqual(cc_sub["parentKey"], cc_node["sessionKey"])
            # P1-1: ALL dispatches (including mid-turn sub-agent dispatch with pending_sk as fromKey) must be remapped with zero pending- residue
            self.assertTrue(raw_team["dispatches"])
            for d in raw_team["dispatches"]:
                self.assertNotIn("pending-", d.get("fromKey") or "")
                self.assertNotIn("pending-", d.get("toKey") or "")
            sub_dispatch = next(d for d in raw_team["dispatches"] if d.get("toAlias") == "cc-sub")
            self.assertEqual(sub_dispatch["fromKey"], cc_node["sessionKey"])
            worker_dispatch = next(d for d in raw_team["dispatches"] if d.get("toAlias") == "cc-worker")
            self.assertEqual(worker_dispatch["toKey"], cc_node["sessionKey"])
            self.assertEqual(worker_dispatch["status"], "completed")

            # Turn 2 to Claude Code Worker must NOT repeat full briefing, and MUST append 1-line reminder
            await eng.node_send(lead_tok, {"alias": "cc-worker", "text": "Second instruction", "wait": False})
            cc_t2 = [c for c in rt.calls if c.get("op") == "send" and c.get("agent") == "Claude Code"][-1]["text"]
            self.assertNotIn("[Worker 协作约定]", cc_t2)
            self.assertIn("[协作提醒:", cc_t2)
            self.assertIn(cc_node["tokenFile"], cc_t2)

            # Claude Code spawned at depth=2 (can_spawn=False) with --brief uses contract only & charges subagentTurns
            sp_cc_sub = await eng.node_spawn(cc_node["token"], {
                "alias": "cc-leaf",
                "agent": "Claude Code",
                "brief": "Leaf read-only check",
            })
            self.assertTrue(sp_cc_sub["ok"])
            self.assertEqual(sp_cc_sub["depth"], 2)
            self.assertEqual(raw_team["usedTurns"], 2)  # unchanged by depth=2 dispatch
            self.assertEqual(raw_team["subagentTurns"], 2)
            leaf_create = [c for c in rt.calls if c.get("op") == "create" and c.get("agent") == "Claude Code"][-1]
            self.assertIn("[Worker 协作约定]", leaf_create["text"])
            self.assertNotIn("Sub-agent 派生决策矩阵", leaf_create["text"])
            self.assertLess(leaf_create["text"].index("[Worker 协作约定]"), leaf_create["text"].index("## 本轮任务"))

            # Rollback verification: if Claude Code create raises, node & budget are cleanly rolled back
            class FailingCCRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "create" and req.get("agent") == "Claude Code":
                        raise RuntimeError("claude login failed")
                    return await super().live_call(req)

            eng2 = self.orch.TeamEngine(FailingCCRuntime(), "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            t2 = await eng2.create_team({
                "title": "Rollback Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Claude Code", "Codex"],
                "maxTurns": 5,
            })
            raw_t2 = eng2.state["teams"][t2["id"]]
            with self.assertRaises(RuntimeError):
                await eng2.node_spawn(raw_t2["nodes"][0]["token"], {"alias": "bad-cc", "agent": "Claude Code", "brief": "fail me"})
            self.assertEqual(len(raw_t2["nodes"]), 1)
            self.assertEqual(raw_t2["usedTurns"], 0)

            # Detached Claude Code create (`asyncStarted=True`): submit returns sent+dispatchId immediately, /node/wait polls to completion
            class DetachedCCRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "create" and req.get("agent") == "Claude Code":
                        self.calls.append(req)
                        sid = req.get("sessionId") or "cc-det-sid"
                        self.running_map[sid] = True
                        return {"id": sid, "project": req.get("project") or "/tmp/repo", "asyncStarted": True}
                    return await super().live_call(req)

            rt3 = DetachedCCRuntime()
            eng3 = self.orch.TeamEngine(rt3, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            t3 = await eng3.create_team({
                "title": "Detached CC Team",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Claude Code", "Codex"],
                "maxTurns": 5,
            })
            raw_t3 = eng3.state["teams"][t3["id"]]
            lead3_tok = raw_t3["nodes"][0]["token"]
            sp3 = await eng3.node_spawn(lead3_tok, {
                "alias": "cc-async",
                "agent": "Claude Code",
                "brief": "Run detached turn 1",
                "wait": False,
            })
            self.assertTrue(sp3["ok"])
            self.assertEqual(sp3["initialSend"]["status"], "sent")
            d3_id = sp3["initialSend"]["dispatchId"]
            self.assertTrue(d3_id)
            create_req3 = [c for c in rt3.calls if c.get("op") == "create" and c.get("agent") == "Claude Code"][-1]
            self.assertTrue(create_req3.get("detached"))
            self.assertEqual(create_req3.get("sessionId"), sp3["sessionId"])
            # Now mark detached process finished and verify /node/wait collects replyText
            rt3.reply_map[sp3["sessionId"]] = "DETACHED_CC_FIRST_TURN_REPLY"
            rt3.running_map[sp3["sessionId"]] = False
            w3 = await eng3.node_wait(lead3_tok, {"dispatchId": d3_id, "sliceTimeout": 5})
            self.assertTrue(w3["ok"])
            self.assertEqual(w3["status"], "completed")
            self.assertEqual(w3["replyText"], "DETACHED_CC_FIRST_TURN_REPLY")

        asyncio.run(run())

    def test_claude_code_spawn_cancelled_and_cascade_rollback(self):
        """P1-2: CancelledError or error during Claude Code --brief create rolls back pending node, descendants, tokenFiles, turns, and dispatches."""
        import json as _json
        import re as _re

        async def run():
            eng_ref = {}
            ready_to_cancel = asyncio.Event()
            captured_token_files = []

            class CancellableMidTurnRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "create" and req.get("agent") == "Claude Code" and "CANCEL_ME" in (req.get("text") or ""):
                        m = _re.search(r"--token-file\s+(\S+)", req["text"])
                        assert m
                        tf_cc = Path(m.group(1))
                        captured_token_files.append(tf_cc)
                        creds = _json.loads(tf_cc.read_text(encoding="utf-8"))
                        # Mid-turn spawn depth=2 child AND depth=3 grandchild with briefs
                        sp_sub = await eng_ref["eng"].node_spawn(
                            creds["token"],
                            {"alias": "orphan-sub", "agent": "Codex", "brief": "Orphan child task", "wait": False},
                        )
                        assert sp_sub["ok"]
                        raw_t = next(iter(eng_ref["eng"].state["teams"].values()))
                        sub_node = next(n for n in raw_t["nodes"] if n["alias"] == "orphan-sub")
                        captured_token_files.append(Path(sub_node["tokenFile"]))
                        sp_grand = await eng_ref["eng"].node_spawn(
                            sub_node["token"],
                            {"alias": "orphan-grand", "agent": "Codex", "brief": "Orphan grand task", "wait": False},
                        )
                        assert sp_grand["ok"]
                        grand_node = next(n for n in raw_t["nodes"] if n["alias"] == "orphan-grand")
                        captured_token_files.append(Path(grand_node["tokenFile"]))
                        ready_to_cancel.set()
                        await asyncio.sleep(30)
                    if req.get("op") == "create" and req.get("agent") == "Claude Code" and "FAIL_AFTER_SUB" in (req.get("text") or ""):
                        m = _re.search(r"--token-file\s+(\S+)", req["text"])
                        assert m
                        tf_cc = Path(m.group(1))
                        captured_token_files.append(tf_cc)
                        creds = _json.loads(tf_cc.read_text(encoding="utf-8"))
                        sp_sub = await eng_ref["eng"].node_spawn(
                            creds["token"],
                            {"alias": "fail-orphan", "agent": "Codex", "brief": "Orphan brief", "wait": False},
                        )
                        assert sp_sub["ok"]
                        raw_t = next(iter(eng_ref["eng"].state["teams"].values()))
                        sub_node = next(n for n in raw_t["nodes"] if n["alias"] == "fail-orphan")
                        captured_token_files.append(Path(sub_node["tokenFile"]))
                        raise RuntimeError("claude crashed mid-turn")
                    if req.get("op") == "create" and req.get("agent") == "Claude Code" and "CANCEL_SUB" in (req.get("text") or ""):
                        ready_to_cancel.set()
                        await asyncio.sleep(30)
                    return await super().live_call(req)

            rt = CancellableMidTurnRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            eng_ref["eng"] = eng
            team = await eng.create_team({
                "title": "Cancel Rollback Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "allowedAgents": ["Claude Code", "Codex"],
                "maxTurns": 5,
                "maxDepth": 3,
                "maxNodes": 8,
                "allowSubspawn": True,
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            # 1. asyncio.CancelledError mid-turn after spawning child + grandchild
            task = asyncio.create_task(eng.node_spawn(lead_tok, {
                "alias": "cc-cancel",
                "agent": "Claude Code",
                "brief": "CANCEL_ME: spawn children then hang",
            }))
            await ready_to_cancel.wait()
            self.assertEqual(len(raw_team["nodes"]), 4)  # Lead + pending cc-cancel + orphan-sub + orphan-grand
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

            self.assertEqual(len(raw_team["nodes"]), 1)
            self.assertEqual(raw_team["usedTurns"], 0)
            self.assertEqual(raw_team["dispatches"], [])
            self.assertEqual(len(captured_token_files), 3)
            for tf_path in captured_token_files:
                self.assertFalse(tf_path.exists(), msg=f"Token file leaked after cancel: {tf_path}")

            # 2. RuntimeError after spawning mid-turn child cascades rollback completely
            captured_token_files.clear()
            with self.assertRaises(RuntimeError):
                await eng.node_spawn(lead_tok, {
                    "alias": "cc-fail",
                    "agent": "Claude Code",
                    "brief": "FAIL_AFTER_SUB: spawn then crash",
                })
            self.assertEqual(len(raw_team["nodes"]), 1)
            self.assertEqual(raw_team["usedTurns"], 0)
            self.assertEqual(raw_team["dispatches"], [])
            self.assertEqual(len(captured_token_files), 2)
            for tf_path in captured_token_files:
                self.assertFalse(tf_path.exists(), msg=f"Token file leaked after failure: {tf_path}")

            # 3. CancelledError on depth=2 Claude Code Sub-agent rolls back subagentTurns & pending node
            sp_w = await eng.node_spawn(lead_tok, {"alias": "w-parent", "agent": "Codex"})
            self.assertTrue(sp_w["ok"])
            w_tok = next(n for n in raw_team["nodes"] if n["alias"] == "w-parent")["token"]
            sub_turns_before = raw_team["subagentTurns"]
            ready_to_cancel.clear()
            sub_task = asyncio.create_task(eng.node_spawn(w_tok, {
                "alias": "cc-sub-cancel",
                "agent": "Claude Code",
                "brief": "CANCEL_SUB: hang",
            }))
            await ready_to_cancel.wait()
            sub_task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await sub_task
            self.assertEqual(len(raw_team["nodes"]), 2)  # Lead + w-parent only
            self.assertEqual(raw_team["subagentTurns"], sub_turns_before)
            self.assertEqual(raw_team["dispatches"], [])

        asyncio.run(run())

    def test_subagent_turn_budget_isolation_and_guardrail(self):
        """Plan B (#6): depth>=2 dispatches increment subagentTurns without consuming Lead usedTurns, capped by maxSubagentTurns."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Budget Isolation Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": 2,  # maxSubagentTurns = max(20, 2*2) = 20
                "maxDepth": 2,
                "maxNodes": 16,
                "allowSubspawn": True,
                "task": "Test isolated budgets",
            })
            raw_team = eng.state["teams"][team["id"]]
            # Simulate legacy state.json lacking `subagentTurns` key
            raw_team.pop("subagentTurns", None)
            lead_tok = raw_team["nodes"][0]["token"]

            sp_w = await eng.node_spawn(lead_tok, {"alias": "w1", "agent": "Codex"})
            self.assertTrue(sp_w["ok"])
            self.assertEqual(sp_w["subagentTurns"], 0)
            self.assertEqual(sp_w["maxSubagentTurns"], 20)
            w_tok = next(n for n in raw_team["nodes"] if n["alias"] == "w1")["token"]

            # 1st subagent turn via node_spawn(brief=...)
            sp_s1 = await eng.node_spawn(w_tok, {"alias": "s1", "agent": "Codex", "brief": "Sub task 1", "wait": False})
            self.assertTrue(sp_s1["ok"])
            self.assertEqual(raw_team["usedTurns"], 0)
            self.assertEqual(raw_team["subagentTurns"], 1)
            self.assertEqual(sp_s1["subagentTurns"], 1)

            # 19 more subagent turns via node_send -> reaches 20 without touching Lead usedTurns
            for i in range(2, 21):
                r = await eng.node_send(w_tok, {"alias": "s1", "text": f"Sub task {i}", "wait": False})
                self.assertTrue(r["ok"], msg=f"Turn {i} failed: {r}")
                self.assertEqual(r["subagentTurns"], i)
            self.assertEqual(raw_team["usedTurns"], 0)
            self.assertEqual(raw_team["subagentTurns"], 20)

            # 21st subagent dispatch hits guardrail via BOTH node_send AND node_spawn(brief=...)
            blocked_send = await eng.node_send(w_tok, {"alias": "s1", "text": "Overflow send", "wait": False})
            self.assertFalse(blocked_send["ok"])
            self.assertEqual(blocked_send["error"], "subagent_turn_budget_exhausted")

            nodes_before = len(raw_team["nodes"])
            blocked_spawn = await eng.node_spawn(w_tok, {"alias": "s2", "agent": "Codex", "brief": "Overflow spawn", "wait": False})
            self.assertFalse(blocked_spawn["ok"])
            self.assertEqual(blocked_spawn["error"], "subagent_turn_budget_exhausted")
            self.assertEqual(len(raw_team["nodes"]), nodes_before)  # no leaked node

            # Lead main budget (maxTurns=2) is completely untouched and still works for 2 turns!
            l1 = await eng.node_send(lead_tok, {"alias": "w1", "text": "Lead turn 1", "wait": False})
            l2 = await eng.node_send(lead_tok, {"alias": "w1", "text": "Lead turn 2", "wait": False})
            l3 = await eng.node_send(lead_tok, {"alias": "w1", "text": "Lead turn 3", "wait": False})
            self.assertTrue(l1["ok"] and l2["ok"])
            self.assertFalse(l3["ok"])
            self.assertEqual(l3["error"], "budget_exceeded")
            self.assertEqual(raw_team["usedTurns"], 2)
            self.assertEqual(raw_team["subagentTurns"], 20)

            # Larger maxTurns (15) -> maxSubagentTurns = 30; unlimited maxTurns (None) -> maxSubagentTurns = None
            team_big = await eng.create_team({
                "title": "Big Budget",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": 15,
            })
            nl_big = await eng.node_list(eng.state["teams"][team_big["id"]]["nodes"][0]["token"])
            self.assertEqual(nl_big["maxSubagentTurns"], 30)

            team_unlim = await eng.create_team({
                "title": "Unlimited Budget",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": None,
            })
            nl_unlim = await eng.node_list(eng.state["teams"][team_unlim["id"]]["nodes"][0]["token"])
            self.assertIsNone(nl_unlim["maxSubagentTurns"])

        asyncio.run(run())

    def test_cli_brief_file_and_text_file_and_python36_compat(self):
        """Plan B (#7): CLI --brief-file and --text-file (file path and stdin '-') work end-to-end and stay Python 3.6 compatible."""
        import ast
        import json as _json
        import subprocess
        from aiohttp.test_utils import TestServer

        # 1. Static Python 3.6 compatibility checks on CLI_SCRIPT
        tree = ast.parse(self.orch.CLI_SCRIPT, filename="onecode-orch")
        self.assertNotIn("required=True", self.orch.CLI_SCRIPT.split("add_subparsers")[1].split("\n")[0])
        self.assertNotIn("from __future__ import annotations", self.orch.CLI_SCRIPT)
        for node in ast.walk(tree):
            # NamedExpr (walrus `:=`) was added in Python 3.8
            if hasattr(ast, "NamedExpr"):
                self.assertNotIsInstance(node, ast.NamedExpr)

        self.orch.install_cli()
        cli_file = Path(os.environ["ONECODE_ORCH_BIN"])

        # 2. E2E CLI execution against a live local TestServer
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="H20-demo", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "CLI File Flags Team",
                "host": "H20-demo",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxDepth": 2,
                "maxNodes": 8,
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]
            app = self.orch.build_web_app(eng, admin_token="adm-secret")

            async with TestServer(app) as server:
                base_url = str(server.make_url("")).rstrip("/")
                tf = Path(self.tmp.name) / "cli-token.json"
                tf.write_text(_json.dumps({"url": base_url, "token": lead_tok}), encoding="utf-8")

                loop = asyncio.get_running_loop()

                async def run_cli(cli_args, stdin_text=None, stdin_bytes=None, extra_env=None):
                    def _exec():
                        env = dict(os.environ)
                        if extra_env:
                            env.update(extra_env)
                        data = stdin_bytes if stdin_bytes is not None else (stdin_text.encode("utf-8") if stdin_text is not None else None)
                        return subprocess.run(
                            [sys.executable, str(cli_file), "--token-file", str(tf)] + cli_args,
                            input=data,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            env=env,
                            timeout=15,
                        )
                    return await loop.run_in_executor(None, _exec)

                # a) spawn --brief-file <file> with multiline quotes & backticks
                brief_path = Path(self.tmp.name) / "brief.md"
                brief_content = 'Line 1 with "double" and \'single\' quotes\nLine 2 with `backticks` & $VARS'
                brief_path.write_text(brief_content, encoding="utf-8")
                r_sp_file = await run_cli(["spawn", "--alias", "w-file", "--agent", "Codex", "--brief-file", str(brief_path)])
                self.assertEqual(r_sp_file.returncode, 0, msg=r_sp_file.stdout.decode() + r_sp_file.stderr.decode())
                d_sp_file = _json.loads(r_sp_file.stdout.decode("utf-8"))
                self.assertTrue(d_sp_file["ok"])
                sent_brief_file = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
                self.assertIn(brief_content, sent_brief_file)

                # b) spawn --brief-file - (stdin) with Chinese UTF-8 under LC_ALL=C (P2-1)
                stdin_brief = "中文多行任务：\n检查 `code` 与 \"引号\" 模块"
                r_sp_stdin = await run_cli(
                    ["spawn", "--alias", "w-stdin", "--agent", "Codex", "--brief-file", "-"],
                    stdin_text=stdin_brief,
                    extra_env={"LC_ALL": "C", "LANG": "C", "PYTHONIOENCODING": "utf-8"},
                )
                self.assertEqual(r_sp_stdin.returncode, 0, msg=r_sp_stdin.stdout.decode("utf-8", "replace") + r_sp_stdin.stderr.decode("utf-8", "replace"))
                d_sp_stdin = _json.loads(r_sp_stdin.stdout.decode("utf-8"))
                self.assertTrue(d_sp_stdin["ok"])
                sent_brief_stdin = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
                self.assertIn(stdin_brief, sent_brief_stdin)

                # c) send --text-file <file>
                text_path = Path(self.tmp.name) / "msg.md"
                text_content = "Follow-up from file\nwith 'quotes' and \"double quotes\""
                text_path.write_text(text_content, encoding="utf-8")
                r_sn_file = await run_cli(["send", "w-file", "--text-file", str(text_path)])
                self.assertEqual(r_sn_file.returncode, 0, msg=r_sn_file.stdout.decode() + r_sn_file.stderr.decode())
                sent_text_file = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
                self.assertIn(text_content, sent_text_file)

                # d) send --text-file - (stdin) with Chinese UTF-8 under LC_ALL=C (P2-1)
                stdin_text = "来自 stdin 的中文指令\n第二行 `bash`"
                r_sn_stdin = await run_cli(
                    ["send", "w-stdin", "--text-file", "-"],
                    stdin_text=stdin_text,
                    extra_env={"LC_ALL": "C", "LANG": "C", "PYTHONIOENCODING": "utf-8"},
                )
                self.assertEqual(r_sn_stdin.returncode, 0, msg=r_sn_stdin.stdout.decode("utf-8", "replace") + r_sn_stdin.stderr.decode("utf-8", "replace"))
                sent_text_stdin = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
                self.assertIn(stdin_text, sent_text_stdin)

                # e) P2-1: explicit empty --brief-file (file and stdin) and invalid UTF-8 stdin return clear JSON errors
                nodes_before_empty = len(raw_team["nodes"])
                empty_brief = Path(self.tmp.name) / "empty.md"
                empty_brief.write_text("   \n\t  ", encoding="utf-8")
                r_empty_bf = await run_cli(["spawn", "--alias", "empty-bf", "--agent", "Codex", "--brief-file", str(empty_brief)])
                self.assertEqual(r_empty_bf.returncode, 2)
                d_empty_bf = _json.loads(r_empty_bf.stdout.decode("utf-8"))
                self.assertFalse(d_empty_bf["ok"])
                self.assertIn("empty", d_empty_bf["error"])

                r_empty_stdin = await run_cli(["spawn", "--alias", "empty-stdin", "--agent", "Codex", "--brief-file", "-"], stdin_text=" \n ")
                self.assertEqual(r_empty_stdin.returncode, 2)
                self.assertFalse(_json.loads(r_empty_stdin.stdout.decode("utf-8"))["ok"])
                self.assertEqual(len(raw_team["nodes"]), nodes_before_empty)

                r_bad_utf8 = await run_cli(["spawn", "--alias", "bad-utf8", "--agent", "Codex", "--brief-file", "-"], stdin_bytes=b"\xff\xfe\xfd")
                self.assertEqual(r_bad_utf8.returncode, 1)
                self.assertFalse(_json.loads(r_bad_utf8.stdout.decode("utf-8"))["ok"])
                self.assertEqual(len(raw_team["nodes"]), nodes_before_empty)

                # f) Mutual exclusion & missing flag error handling
                r_both_brief = await run_cli(["spawn", "--alias", "bad", "--brief", "a", "--brief-file", str(brief_path)])
                self.assertEqual(r_both_brief.returncode, 2)
                self.assertFalse(_json.loads(r_both_brief.stdout.decode("utf-8"))["ok"])

                r_both_text = await run_cli(["send", "w-file", "--text", "a", "--text-file", str(text_path)])
                self.assertEqual(r_both_text.returncode, 2)
                self.assertFalse(_json.loads(r_both_text.stdout.decode("utf-8"))["ok"])

                r_no_text = await run_cli(["send", "w-file"])
                self.assertEqual(r_no_text.returncode, 2)
                self.assertFalse(_json.loads(r_no_text.stdout.decode("utf-8"))["ok"])

                r_missing_file = await run_cli(["send", "w-file", "--text-file", str(Path(self.tmp.name) / "nonexistent.txt")])
                self.assertEqual(r_missing_file.returncode, 1)
                self.assertFalse(_json.loads(r_missing_file.stdout.decode("utf-8"))["ok"])

        asyncio.run(run())

    def test_idempotent_client_request_id_send_spawn_crash_recovery_and_dispatch_retention(self):
        """P0: clientRequestId dedup (in_flight + committed + post-crash submitting recovery) and active dispatch retention."""
        async def run():
            send_started = asyncio.Event()
            allow_send = asyncio.Event()
            send_count = {"n": 0}
            create_count = {"n": 0}

            class ControlledRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "send":
                        send_count["n"] += 1
                        if "SLOW_DEDUP" in (req.get("text") or ""):
                            send_started.set()
                            await allow_send.wait()
                    elif req.get("op") == "create":
                        create_count["n"] += 1
                    return await super().live_call(req)

            rt = ControlledRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Dedup Team",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": 50,
                "maxDepth": 2,
                "maxNodes": 8,
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            # 1. Idempotent spawn with clientRequestId
            create_before = create_count["n"]
            send_before = send_count["n"]
            sp1 = await eng.node_spawn(lead_tok, {
                "alias": "w-dedup",
                "agent": "Codex",
                "brief": "Initial brief",
                "wait": False,
                "clientRequestId": "req-spawn-1",
            })
            sp2 = await eng.node_spawn(lead_tok, {
                "alias": "w-dedup",
                "agent": "Codex",
                "brief": "Initial brief",
                "wait": False,
                "clientRequestId": "req-spawn-1",
            })
            self.assertTrue(sp1["ok"] and sp2["ok"])
            self.assertEqual(sp1["sessionId"], sp2["sessionId"])
            self.assertEqual(sp1["initialSend"]["dispatchId"], sp2["initialSend"]["dispatchId"])
            self.assertEqual(create_count["n"] - create_before, 1)
            self.assertEqual(send_count["n"] - send_before, 1)
            self.assertEqual(raw_team["usedTurns"], 1)

            # 2. Concurrent in_flight send dedup -> retry_submit, then committed cache hit
            t_slow = asyncio.create_task(eng.node_send(lead_tok, {
                "alias": "w-dedup",
                "text": "SLOW_DEDUP task",
                "wait": False,
                "clientRequestId": "req-send-slow",
            }))
            await send_started.wait()
            mid_retry = await eng.node_send(lead_tok, {
                "alias": "w-dedup",
                "text": "SLOW_DEDUP task",
                "wait": False,
                "clientRequestId": "req-send-slow",
            })
            self.assertTrue(mid_retry["ok"])
            self.assertEqual(mid_retry["status"], "retry_submit")

            allow_send.set()
            r_first = await t_slow
            r_dup = await eng.node_send(lead_tok, {
                "alias": "w-dedup",
                "text": "SLOW_DEDUP task",
                "wait": False,
                "clientRequestId": "req-send-slow",
            })
            self.assertTrue(r_first["ok"] and r_dup["ok"])
            self.assertEqual(r_first["dispatchId"], r_dup["dispatchId"])
            self.assertEqual(raw_team["usedTurns"], 2)

            # 3. Simulated crash mid-live_call("send"): new engine boot sees submitting + changed historySig -> promotes without resending!
            w_node = next(n for n in raw_team["nodes"] if n["alias"] == "w-dedup")
            rt.reply_map[w_node["sessionId"]] = "ALREADY_DELIVERED_BEFORE_CRASH"
            crashed_dispatch = {
                "id": "d-crash-sub1",
                "clientRequestId": "req-crash-sub1",
                "fromAlias": "Lead",
                "fromKey": raw_team["rootKey"],
                "toAlias": "w-dedup",
                "toKey": w_node["sessionKey"],
                "turn": 3,
                "isSubagentTurn": False,
                "text": "crash test",
                "status": "submitting",
                "sawRunning": False,
                "baselineHistorySig": "1::oldbaseline000",
                "pendingQuestion": None,
                "replyText": "",
                "startedAt": self.orch.now_ms(),
            }
            raw_team["dispatches"].append(crashed_dispatch)
            raw_team["requestDedup"]["req-crash-sub1"] = {
                "op": "send",
                "status": "in_flight",
                "bootId": "b-old-dead-boot",
                "dispatchId": "d-crash-sub1",
                "createdAt": self.orch.now_ms(),
            }
            eng_new = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state=eng.state, boot_id="b-new-boot")
            send_before_rec = send_count["n"]
            r_rec = await eng_new.node_send(lead_tok, {
                "alias": "w-dedup",
                "text": "crash test",
                "wait": False,
                "clientRequestId": "req-crash-sub1",
            })
            self.assertTrue(r_rec["ok"])
            self.assertEqual(r_rec["dispatchId"], "d-crash-sub1")
            self.assertEqual(send_count["n"], send_before_rec)  # Zero duplicate live_call("send")!

            # 4. Active dispatch retention: adding 45 terminal dispatches must NEVER evict active running/question dispatches
            active_id = r_first["dispatchId"]
            for i in range(45):
                raw_team["dispatches"].append({
                    "id": f"d-term-{i}",
                    "fromAlias": "Lead",
                    "fromKey": raw_team["rootKey"],
                    "toAlias": "w-dedup",
                    "toKey": w_node["sessionKey"],
                    "turn": i + 10,
                    "status": "completed",
                    "replyText": f"full reply {i}",
                    "replySummary": f"summary {i}",
                    "startedAt": self.orch.now_ms(),
                    "finishedAt": self.orch.now_ms(),
                })
            eng_new._trim_dispatches(raw_team)
            kept_ids = {d["id"] for d in raw_team["dispatches"]}
            self.assertIn(active_id, kept_ids)
            term_kept = [d for d in raw_team["dispatches"] if d.get("status") == "completed"]
            self.assertEqual(len(term_kept), 40)
            # Older terminal records beyond latest 20 have replyText stripped while keeping replySummary
            self.assertNotIn("replyText", term_kept[0])
            self.assertTrue(term_kept[0].get("replySummary"))
            self.assertTrue(term_kept[-1].get("replyText"))

        asyncio.run(run())

    def test_crash_takeover_history_running_dispatch_and_fast_turn_and_auth_guard(self):
        """P0: New engine boot takes over historical running dispatch and detects fast-turn completion via baselineHistorySig."""
        import time as _time

        async def run():
            rt = MockRuntime()
            eng1 = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng1.create_team({
                "title": "Crash Takeover Team",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxDepth": 2,
                "maxNodes": 8,
            })
            raw_team = eng1.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]
            await eng1.node_spawn(lead_tok, {"alias": "w-fast", "agent": "Codex"})
            w_node = next(n for n in raw_team["nodes"] if n["alias"] == "w-fast")

            # Simulate historical running dispatch persisted before crash; worker already finished with new reply during restart
            rt.running_map[w_node["sessionId"]] = False
            rt.reply_map[w_node["sessionId"]] = "FAST_TURN_FINISHED_DURING_RESTART"
            raw_team["dispatches"].append({
                "id": "d-hist-fast",
                "fromAlias": "Lead",
                "fromKey": raw_team["rootKey"],
                "toAlias": "w-fast",
                "toKey": w_node["sessionKey"],
                "turn": 1,
                "isSubagentTurn": False,
                "text": "quick query",
                "status": "running",
                "sawRunning": False,
                "baselineHistorySig": "1::previous_reply_sig",
                "pendingQuestion": None,
                "replyText": "",
                "startedAt": self.orch.now_ms(),
            })

            # Brand new engine boot loads state and calls /node/wait
            eng2 = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state=eng1.state)

            # Scope isolation: worker token cannot wait on Lead's dispatchId
            with self.assertRaises(PermissionError):
                await eng2.node_wait(w_node["token"], {"dispatchId": "d-hist-fast", "sliceTimeout": 2})

            t0 = _time.monotonic()
            res = await eng2.node_wait(lead_tok, {"dispatchId": "d-hist-fast", "sliceTimeout": 5})
            elapsed = _time.monotonic() - t0
            self.assertTrue(res["ok"])
            self.assertEqual(res["status"], "completed")
            self.assertEqual(res["replyText"], "FAST_TURN_FINISHED_DURING_RESTART")
            self.assertLess(elapsed, 3.5)  # Detected via historySig without waiting full 4.5s fallback!

            # Repeated /node/wait on completed dispatch returns persisted cached replyText idempotently
            res2 = await eng2.node_wait(lead_tok, {"dispatchId": "d-hist-fast", "sliceTimeout": 2})
            self.assertEqual(res2["status"], "completed")
            self.assertEqual(res2["replyText"], "FAST_TURN_FINISHED_DURING_RESTART")

        asyncio.run(run())

    def test_admin_reload_write_guard_drain_503_and_syntax_check_rejection(self):
        """P0: /admin/reload rejects invalid syntax (400), drains inflight writes, rejects new writes with 503, wakes /node/wait."""
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            # 1. Invalid syntax in engine_dir must be rejected with HTTP 400 and NOT trigger drain
            bad_dir = Path(self.tmp.name) / "bad_engine"
            bad_dir.mkdir()
            (bad_dir / "orch.py").write_text("def broken(:\n    pass\n", encoding="utf-8")
            rt_bad = MockRuntime()
            eng_bad = self.orch.TeamEngine(
                rt_bad,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
                engine_dir=bad_dir,
            )
            reloaded_flag = {"called": False}
            app_bad = self.orch.build_web_app(eng_bad, "adm", on_reload=lambda: reloaded_flag.update(called=True))
            async with TestClient(TestServer(app_bad)) as c_bad:
                r = await c_bad.post("/admin/reload", headers={"Authorization": "Bearer adm"}, json={})
                self.assertEqual(r.status, 400)
                d = await r.json()
                self.assertFalse(d["ok"])
                self.assertIn("syntax_check_failed", d["error"])
                self.assertFalse(eng_bad._draining)
                self.assertFalse(reloaded_flag["called"])

            # 2. Inflight write draining + 503 rejection of new writes + instant /node/wait wake-up
            send_entered = asyncio.Event()
            release_send = asyncio.Event()

            class SlowWriteRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "send" and "SLOW_WRITE" in (req.get("text") or ""):
                        send_entered.set()
                        await release_send.wait()
                    return await super().live_call(req)

            rt = SlowWriteRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Drain Guard Team",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]
            await eng.node_spawn(lead_tok, {"alias": "w1", "agent": "Codex"})
            w1 = next(n for n in raw_team["nodes"] if n["alias"] == "w1")
            rt.running_map[w1["sessionId"]] = True
            r_pre = await eng.node_send(lead_tok, {"alias": "w1", "text": "running bg task", "wait": False})
            bg_dispatch_id = r_pre["dispatchId"]

            reload_cb_called = asyncio.Event()
            app = self.orch.build_web_app(eng, "adm", on_reload=reload_cb_called.set)
            async with TestClient(TestServer(app)) as client:
                n_hdr = {"Authorization": f"Bearer {lead_tok}"}
                a_hdr = {"Authorization": "Bearer adm"}

                # Start an active /node/wait slice AND an in-flight slow write
                wait_task = asyncio.create_task(client.post("/node/wait", headers=n_hdr, json={"dispatchId": bg_dispatch_id, "sliceTimeout": 20}))
                slow_task = asyncio.create_task(client.post("/node/send", headers=n_hdr, json={"alias": "w1", "text": "SLOW_WRITE", "wait": False}))
                await send_entered.wait()
                await asyncio.sleep(0.05)

                # Trigger /admin/reload while both are active
                reload_task = asyncio.create_task(client.post("/admin/reload", headers=a_hdr, json={"drainTimeout": 10}))
                # Active /node/wait must wake immediately with retry_wait!
                w_resp = await asyncio.wait_for(wait_task, timeout=2.0)
                w_data = await w_resp.json()
                self.assertTrue(w_data["ok"])
                self.assertEqual(w_data["status"], "retry_wait")
                self.assertEqual(w_data["reason"], "daemon_reloading")

                # New write during drain MUST be rejected with HTTP 503 daemon_reloading
                r_503 = await client.post("/node/send", headers=n_hdr, json={"alias": "w1", "text": "new write during drain", "wait": False})
                self.assertEqual(r_503.status, 503)
                d_503 = await r_503.json()
                self.assertEqual(d_503["error"], "daemon_reloading")

                # /admin/reload must still be waiting for the in-flight slow write
                self.assertFalse(reload_task.done())
                release_send.set()

                s_resp = await asyncio.wait_for(slow_task, timeout=3.0)
                self.assertEqual(s_resp.status, 200)
                self.assertTrue((await s_resp.json())["ok"])

                rl_resp = await asyncio.wait_for(reload_task, timeout=3.0)
                self.assertEqual(rl_resp.status, 200)
                rl_data = await rl_resp.json()
                self.assertTrue(rl_data["ok"] and rl_data["reloading"] and rl_data["drained"])
                await asyncio.wait_for(reload_cb_called.wait(), timeout=1.0)

        asyncio.run(run())

    def test_hot_reload_zero_downtime_cli_wait_port_change_and_v1_fallback_e2e(self):
        """P0 E2E: CLI `send --wait` survives daemon reload + port change seamlessly via /node/wait, plus standalone `wait` & v1 404 fallback."""
        import json as _json
        import subprocess
        from aiohttp import web

        self.orch.install_cli()
        cli_file = Path(os.environ["ONECODE_ORCH_BIN"])

        async def run():
            rt = MockRuntime()
            shared_state = {"version": 1, "webhooks": [], "teams": {}}
            # Start Server 1 on ephemeral port P1
            sock1, p1 = self.orch.bind_localhost_socket(0)
            url1 = f"http://127.0.0.1:{p1}"
            eng1 = self.orch.TeamEngine(rt, url1, host_label="test-host", state=shared_state, boot_id="b-boot-1")
            team = await eng1.create_team({
                "title": "Zero Downtime E2E",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
            })
            raw_team = eng1.state["teams"][team["id"]]
            lead_node = raw_team["nodes"][0]
            lead_tok = lead_node["token"]
            await eng1.node_spawn(lead_tok, {"alias": "w-e2e", "agent": "Codex"})
            w_node = next(n for n in raw_team["nodes"] if n["alias"] == "w-e2e")
            rt.running_map[w_node["sessionId"]] = True

            app1 = self.orch.build_web_app(eng1, "adm1", port=p1)
            runner1 = web.AppRunner(app1, access_log=None)
            await runner1.setup()
            site1 = web.SockSite(runner1, sock1)
            await site1.start()

            tf = Path(lead_node["tokenFile"])
            daemon_file = Path(self.tmp.name) / "daemon.json"
            daemon_file.write_text(_json.dumps({"pid": os.getpid(), "port": p1, "url": url1, "protocolVersion": 2}), encoding="utf-8")

            loop = asyncio.get_running_loop()

            def _run_cli_sync(args_list):
                return subprocess.run(
                    [sys.executable, str(cli_file), "--token-file", str(tf)] + args_list,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=30,
                )

            cli_fut = loop.run_in_executor(None, _run_cli_sync, ["send", "w-e2e", "--text", "Long job across reload", "--wait", "--timeout", "25"])

            # Wait until Server 1 receives the dispatch and CLI enters /node/wait
            for _ in range(60):
                if eng1._active_waits > 0 and raw_team["dispatches"]:
                    break
                await asyncio.sleep(0.05)
            self.assertTrue(raw_team["dispatches"])

            # Trigger drain on Server 1 and shut it down (simulating hot reload), then start Server 2 on a DIFFERENT port P2!
            await eng1.begin_drain(timeout=5.0)
            await asyncio.sleep(0.1)
            await site1.stop()
            await runner1.cleanup()

            sock2, p2 = self.orch.bind_localhost_socket(0)
            self.assertNotEqual(p1, p2)
            url2 = f"http://127.0.0.1:{p2}"
            eng2 = self.orch.TeamEngine(rt, url2, host_label="test-host", state=shared_state, boot_id="b-boot-2")
            # Refresh tokenFile & daemon.json with new port P2 (just like run_daemon does on startup)
            self.orch.write_node_token_file(team["id"], lead_node["sessionKey"], url2, lead_tok, lead_node["alias"], target_path=str(tf))
            daemon_file.write_text(_json.dumps({"pid": os.getpid(), "port": p2, "url": url2, "protocolVersion": 2}), encoding="utf-8")

            app2 = self.orch.build_web_app(eng2, "adm2", port=p2)
            runner2 = web.AppRunner(app2, access_log=None)
            await runner2.setup()
            site2 = web.SockSite(runner2, sock2)
            await site2.start()

            try:
                # Let worker complete on Server 2 after CLI reconnects
                await asyncio.sleep(0.4)
                rt.reply_map[w_node["sessionId"]] = "SEAMLESS_REPLY_FROM_SERVER_2"
                rt.running_map[w_node["sessionId"]] = False

                cli_res = await cli_fut
                self.assertEqual(cli_res.returncode, 0, msg=cli_res.stdout.decode() + cli_res.stderr.decode())
                cli_data = _json.loads(cli_res.stdout.decode("utf-8"))
                self.assertTrue(cli_data["ok"])
                self.assertEqual(cli_data["status"], "completed")
                self.assertEqual(cli_data["replyText"], "SEAMLESS_REPLY_FROM_SERVER_2")

                # Standalone `onecode-orch wait <dispatchId>` returns persisted result cleanly
                d_id = cli_data["dispatchId"]
                w_cmd = await loop.run_in_executor(None, _run_cli_sync, ["wait", d_id, "--timeout", "10"])
                self.assertEqual(w_cmd.returncode, 0, msg=w_cmd.stdout.decode() + w_cmd.stderr.decode())
                w_cmd_data = _json.loads(w_cmd.stdout.decode("utf-8"))
                self.assertEqual(w_cmd_data["status"], "completed")
                self.assertEqual(w_cmd_data["replyText"], "SEAMLESS_REPLY_FROM_SERVER_2")
            finally:
                await site2.stop()
                await runner2.cleanup()

            # v2 CLI graceful downgrade against a legacy v1 daemon (no /node/wait -> HTTP 404)
            v1_app = web.Application()
            v1_state = {"calls": 0}

            async def v1_send(_r):
                return web.json_response({"ok": True, "status": "sent", "dispatchId": "d-v1-1", "turn": 1})

            async def v1_status(_r):
                v1_state["calls"] += 1
                return web.json_response({"ok": True, "alias": "w-v1", "running": v1_state["calls"] == 1, "connected": True, "pendingQuestion": None})

            async def v1_read(_r):
                return web.json_response({"ok": True, "alias": "w-v1", "messages": [{"role": "assistant", "text": "V1_FALLBACK_REPLY"}]})

            v1_app.router.add_post("/node/send", v1_send)
            v1_app.router.add_post("/node/status", v1_status)
            v1_app.router.add_post("/node/read", v1_read)
            sock_v1, p_v1 = self.orch.bind_localhost_socket(0)
            runner_v1 = web.AppRunner(v1_app, access_log=None)
            await runner_v1.setup()
            site_v1 = web.SockSite(runner_v1, sock_v1)
            await site_v1.start()
            try:
                tf_v1 = Path(self.tmp.name) / "v1-token.json"
                tf_v1.write_text(_json.dumps({"url": f"http://127.0.0.1:{p_v1}", "token": "v1-tok"}), encoding="utf-8")

                def _run_v1_cli():
                    return subprocess.run(
                        [sys.executable, str(cli_file), "--token-file", str(tf_v1), "send", "w-v1", "--text", "hi v1", "--wait", "--timeout", "15"],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=20,
                    )

                r_v1 = await loop.run_in_executor(None, _run_v1_cli)
                self.assertEqual(r_v1.returncode, 0, msg=r_v1.stdout.decode() + r_v1.stderr.decode())
                d_v1 = _json.loads(r_v1.stdout.decode("utf-8"))
                self.assertTrue(d_v1["ok"])
                self.assertEqual(d_v1["status"], "completed")
                self.assertEqual(d_v1["replyText"], "V1_FALLBACK_REPLY")
            finally:
                await site_v1.stop()
                await runner_v1.cleanup()

        asyncio.run(run())

    def test_version_hash_v1_busy_guard_v2_auto_reload_and_isolated_execv_revive(self):
        """P1: v1 busy safety guard (no force-kill), v2 codeHash auto-reload, real isolated execv reload, and CLI dead-daemon revival."""
        import json as _json
        import signal as _signal
        import subprocess
        import time as _time
        from unittest.mock import patch

        # 1. Legacy v1 daemon with active dispatch MUST NOT be killed on ensure_daemon_running / non-forced reload
        busy_state = {
            "version": 1,
            "webhooks": [],
            "teams": {
                "t1": {
                    "id": "t1",
                    "dispatches": [{"id": "d1", "status": "running"}],
                }
            },
        }
        v1_info = {"pid": 999999, "port": 19999, "url": "http://127.0.0.1:19999", "adminToken": "t", "host": "test-host"}
        with (
            patch.object(self.orch, "read_running_daemon", return_value=v1_info),
            patch.object(self.orch, "load_state", return_value=busy_state),
            patch.object(self.orch.os, "kill") as mock_kill,
        ):
            ensured = self.orch.ensure_daemon_running("test-host", 0)
            self.assertTrue(ensured.get("upgradePending"))
            mock_kill.assert_not_called()

            rl_blocked = self.orch.admin_cli_call("reload", {"force": False}, "test-host", 0)
            self.assertFalse(rl_blocked["ok"])
            self.assertEqual(rl_blocked["error"], "v1_daemon_busy")
            self.assertTrue(rl_blocked.get("upgradePending"))
            mock_kill.assert_not_called()

        # 2. v2 daemon with stale codeHash triggers automatic zero-downtime _trigger_v2_reload
        stale_v2 = {
            "pid": 12345,
            "port": 19998,
            "url": "http://127.0.0.1:19998",
            "adminToken": "adm",
            "host": "test-host",
            "protocolVersion": 2,
            "codeHash": "0000000000000000",
            "bootId": "b-stale",
        }
        fresh_v2 = {**stale_v2, "codeHash": self.orch.compute_code_hash(), "bootId": "b-fresh"}
        with (
            patch.object(self.orch, "read_running_daemon", return_value=stale_v2),
            patch.object(self.orch, "_trigger_v2_reload", return_value=fresh_v2) as mock_reload,
        ):
            got = self.orch.ensure_daemon_running("test-host", 0)
            self.assertEqual(got["bootId"], "b-fresh")
            mock_reload.assert_called_once_with(stale_v2, drain_timeout=25.0)

        # 3. Isolated real orch.py daemon (port=0, temp ONECODE_ORCH_DIR): verify real os.execv reload + CLI dead-daemon revival
        # STRICT SAFETY: uses temp ONECODE_ORCH_DIR and port=0, never touches port 18477 or default ~/.onecode/orch
        daemon_pid = None
        try:
            info1 = self.orch.ensure_daemon_running("iso-test", 0)
            daemon_pid = info1["pid"]
            self.assertEqual(info1["protocolVersion"], 2)
            self.assertEqual(info1["codeHash"], self.orch.compute_code_hash())
            self.assertTrue(info1["bootId"])
            self.assertNotEqual(info1["port"], 18477)

            # Real os.execv reload keeps port via SO_REUSEADDR and rotates bootId
            rl = self.orch.admin_cli_call("reload", {}, "iso-test", info1["port"])
            self.assertTrue(rl["ok"] and rl["reloaded"])
            self.assertNotEqual(rl["bootId"], info1["bootId"])
            self.assertEqual(rl["port"], info1["port"])
            daemon_pid = rl["pid"]

            # Simulate hard crash/OOM (SIGKILL) of the isolated temp daemon, then verify state.json + CLI auto-revive
            os.kill(daemon_pid, _signal.SIGKILL)
            for _ in range(30):
                try:
                    os.kill(daemon_pid, 0)
                    _time.sleep(0.1)
                except OSError:
                    break
            daemon_pid = None

            # Seed persisted team state + token file (as if persisted prior to OOM crash)
            self.orch.install_cli()
            cli_file = Path(os.environ["ONECODE_ORCH_BIN"])
            st = self.orch.load_state()
            node_tok = "tok-iso-revive-test"
            sk = self.orch.session_key("iso-test", "Codex", "sess-iso-1")
            tf = self.orch.write_node_token_file("team-iso", sk, f"http://127.0.0.1:{rl['port']}", node_tok, "Lead")
            st["teams"]["team-iso"] = {
                "id": "team-iso",
                "title": "Iso Revive",
                "host": "iso-test",
                "rootKey": sk,
                "status": "active",
                "nodes": [{
                    "sessionKey": sk,
                    "host": "iso-test",
                    "agent": "Codex",
                    "sessionId": "sess-iso-1",
                    "alias": "Lead",
                    "parentKey": None,
                    "depth": 0,
                    "project": "/tmp",
                    "allowSubspawn": True,
                    "token": node_tok,
                    "tokenFile": tf,
                    "addedAt": self.orch.now_ms(),
                }],
                "dispatches": [],
                "maxTurns": 10,
                "usedTurns": 0,
                "subagentTurns": 0,
                "maxDepth": 2,
                "maxNodes": 8,
                "allowSubspawn": True,
                "questionPolicy": "parent_first",
                "createdAt": self.orch.now_ms(),
                "updatedAt": self.orch.now_ms(),
            }
            self.orch.save_state(st)

            # Run CLI list -> must auto-revive the dead isolated daemon and succeed!
            env = dict(os.environ)
            env["ONECODE_ORCH_DIR"] = self.tmp.name
            res_revive = subprocess.run(
                [sys.executable, str(cli_file), "--token-file", tf, "list"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                timeout=25,
            )
            self.assertEqual(res_revive.returncode, 0, msg=res_revive.stdout.decode() + res_revive.stderr.decode())
            d_list = _json.loads(res_revive.stdout.decode("utf-8"))
            self.assertTrue(d_list["ok"])
            self.assertEqual(d_list["teamTitle"], "Iso Revive")
            revived = self.orch.read_running_daemon()
            if revived:
                daemon_pid = revived["pid"]
        finally:
            if daemon_pid:
                try:
                    os.kill(daemon_pid, _signal.SIGTERM)
                except OSError:
                    pass
                for _ in range(20):
                    try:
                        os.kill(daemon_pid, 0)
                        _time.sleep(0.1)
                    except OSError:
                        break

    def test_audit_p1_1_concurrent_client_request_id_toctou_dedup(self):
        """P1-1: Concurrent send & spawn with same clientRequestId must charge 1 turn and invoke live_call once (zero TOCTOU)."""
        async def run():
            send_calls = {"n": 0}
            create_calls = {"n": 0}

            class SlowBaselineRuntime(MockRuntime):
                async def host_query(self, req):
                    if req.get("op") == "history":
                        await asyncio.sleep(0.08)  # Stretch the exact pre-send async window
                    return await super().host_query(req)

                async def live_call(self, req):
                    if req.get("op") == "send":
                        send_calls["n"] += 1
                        await asyncio.sleep(0.05)
                    elif req.get("op") == "create":
                        create_calls["n"] += 1
                        await asyncio.sleep(0.08)
                    return await super().live_call(req)

            rt = SlowBaselineRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "TOCTOU Team",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": 20,
                "maxNodes": 16,
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            # 1. 6 concurrent spawns with the exact same clientRequestId
            create_before = create_calls["n"]
            send_before = send_calls["n"]
            spawn_results = await asyncio.gather(*(
                eng.node_spawn(lead_tok, {
                    "alias": "w-race",
                    "agent": "Codex",
                    "brief": "Race brief",
                    "wait": False,
                    "clientRequestId": "toctou-spawn-1",
                })
                for _ in range(6)
            ))
            self.assertEqual(create_calls["n"] - create_before, 1)
            self.assertEqual(send_calls["n"] - send_before, 1)
            self.assertEqual(len(raw_team["nodes"]), 2)
            self.assertEqual(raw_team["usedTurns"], 1)
            ok_spawns = [r for r in spawn_results if r.get("alias") == "w-race"]
            retry_spawns = [r for r in spawn_results if r.get("status") == "retry_submit"]
            self.assertEqual(len(ok_spawns), 1)
            self.assertEqual(len(retry_spawns), 5)

            # 2. 8 concurrent sends with the exact same clientRequestId across delayed history query
            send_before2 = send_calls["n"]
            send_results = await asyncio.gather(*(
                eng.node_send(lead_tok, {
                    "alias": "w-race",
                    "text": "Race send body",
                    "wait": False,
                    "clientRequestId": "toctou-send-1",
                })
                for _ in range(8)
            ))
            self.assertEqual(send_calls["n"] - send_before2, 1)
            self.assertEqual(raw_team["usedTurns"], 2)
            sent_res = [r for r in send_results if r.get("status") == "sent"]
            retry_res = [r for r in send_results if r.get("status") == "retry_submit"]
            self.assertEqual(len(sent_res), 1)
            self.assertEqual(len(retry_res), 7)

        asyncio.run(run())

    def test_audit_p1_2_spawn_post_stage_cleanup_and_crash_recovery_preserves_brief(self):
        """P1-2 & P2-6: Post-create failure cleans in_flight; crash recovery sends missing brief or handles submitting dispatch; failed turn-1 send keeps briefed=False."""
        async def run():
            fail_send_once = {"fail": True}
            send_texts = []

            class FlakySendRuntime(MockRuntime):
                async def live_call(self, req):
                    if req.get("op") == "send":
                        if "FAIL_POST_SPAWN" in (req.get("text") or "") and fail_send_once["fail"]:
                            fail_send_once["fail"] = False
                            raise RuntimeError("transient downstream send error")
                        send_texts.append(req.get("text") or "")
                    return await super().live_call(req)

            rt = FlakySendRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Spawn Cleanup & Recovery",
                "host": "test-host",
                "lead": {"agent": "DeepSeek Harness", "project": "/tmp/repo"},
                "maxTurns": 20,
                "maxNodes": 16,
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_tok = raw_team["nodes"][0]["token"]

            # 1. Failure inside _node_send_submit during spawn must clean up spawn's in_flight claim AND keep child briefed=False (P2-6)
            with self.assertRaises(RuntimeError):
                await eng.node_spawn(lead_tok, {
                    "alias": "w-flaky",
                    "agent": "Codex",
                    "brief": "FAIL_POST_SPAWN",
                    "wait": False,
                    "clientRequestId": "req-flaky-spawn",
                })
            self.assertNotIn("req-flaky-spawn", raw_team.get("requestDedup") or {})
            flaky_child = next(n for n in raw_team["nodes"] if n["alias"] == "w-flaky")
            self.assertFalse(flaky_child.get("briefed"))

            # Subsequent send to w-flaky MUST still inject full first-turn briefing because turn 1 failed!
            r_ok = await eng.node_send(lead_tok, {"alias": "w-flaky", "text": "Retry first turn", "wait": False})
            self.assertTrue(r_ok["ok"])
            self.assertTrue(flaky_child.get("briefed"))
            self.assertIn("[OneCode Agent Team · 角色: Worker (w-flaky)]", send_texts[-1])

            # 2. Crash recovery Case A: previous boot persisted child with clientRequestId but crashed BEFORE sending brief (d_rec is None)
            sp_bare = await eng.node_spawn(lead_tok, {"alias": "w-recover-nobrief", "agent": "Codex"})
            rec_child = next(n for n in raw_team["nodes"] if n["alias"] == "w-recover-nobrief")
            rec_child["clientRequestId"] = "req-crash-missing-brief"
            raw_team["requestDedup"]["req-crash-missing-brief"] = {
                "op": "spawn",
                "status": "in_flight",
                "bootId": "b-crashed-boot",
                "createdAt": self.orch.now_ms(),
            }
            eng2 = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state=eng.state, boot_id="b-recovered-boot")
            nodes_before = len(raw_team["nodes"])
            r_rec = await eng2.node_spawn(lead_tok, {
                "alias": "w-recover-nobrief",
                "agent": "Codex",
                "brief": "MUST_NOT_DROP_THIS_BRIEF",
                "wait": False,
                "clientRequestId": "req-crash-missing-brief",
            })
            self.assertTrue(r_rec["ok"])
            self.assertEqual(len(raw_team["nodes"]), nodes_before)  # No duplicate node!
            self.assertIn("initialSend", r_rec)
            self.assertEqual(r_rec["initialSend"]["status"], "sent")
            self.assertTrue(r_rec["initialSend"].get("dispatchId"))
            self.assertIn("MUST_NOT_DROP_THIS_BRIEF", send_texts[-1])

            # 3. Crash recovery Case B: existing child has a 'submitting' dispatch that was NOT delivered -> re-delivers without double-charging budget
            await eng2.node_spawn(lead_tok, {"alias": "w-recover-sub", "agent": "Codex"})
            sub_child = next(n for n in raw_team["nodes"] if n["alias"] == "w-recover-sub")
            sub_child["clientRequestId"] = "req-crash-submitting"
            rt.running_map[sub_child["sessionId"]] = False
            _, cur_sig, _ = await eng2._fetch_reply_and_sig(sub_child, log_errors=False)
            raw_team["dispatches"].append({
                "id": "d-sub-crash",
                "clientRequestId": "req-crash-submitting:brief",
                "fromAlias": "Lead",
                "fromKey": raw_team["rootKey"],
                "toAlias": "w-recover-sub",
                "toKey": sub_child["sessionKey"],
                "turn": raw_team["usedTurns"],
                "isSubagentTurn": False,
                "text": "RESEND_SUBMITTING_BRIEF",
                "status": "submitting",
                "sawRunning": False,
                "baselineHistorySig": cur_sig,
                "pendingQuestion": None,
                "replyText": "",
                "startedAt": self.orch.now_ms() - 10000,  # > 4.5s old!
            })
            raw_team["requestDedup"]["req-crash-submitting"] = {
                "op": "spawn",
                "status": "in_flight",
                "bootId": "b-crashed-boot-2",
                "dispatchId": "d-sub-crash",
                "createdAt": self.orch.now_ms(),
            }
            # P2-6 check: _wait_dispatch_slice on a 'submitting' dispatch (>4.5s old, not running, same baseline sig) MUST NOT auto-complete!
            w_sub = await eng2.node_wait(lead_tok, {"dispatchId": "d-sub-crash", "sliceTimeout": 0.6})
            self.assertEqual(w_sub["status"], "running")

            turns_before = raw_team["usedTurns"]
            r_rec2 = await eng2.node_spawn(lead_tok, {
                "alias": "w-recover-sub",
                "agent": "Codex",
                "brief": "RESEND_SUBMITTING_BRIEF",
                "wait": False,
                "clientRequestId": "req-crash-submitting",
            })
            self.assertTrue(r_rec2["ok"])
            self.assertEqual(r_rec2["initialSend"]["dispatchId"], "d-sub-crash")
            self.assertEqual(r_rec2["initialSend"]["status"], "sent")
            self.assertEqual(raw_team["usedTurns"], turns_before)  # Reused dispatch, zero double-charge!
            self.assertIn("RESEND_SUBMITTING_BRIEF", send_texts[-1])

        asyncio.run(run())

    def test_audit_p1_3_admin_cli_call_non_idempotent_no_blind_retry_and_webhooks_guard(self):
        """P1-3 & P2-6: admin_cli_call never blind-retries non-idempotent writes on timeout; retries 503/ConnectionRefused/idempotent; /admin/webhooks honors _write_guard."""
        import socket as _socket
        import urllib.error
        from unittest.mock import patch
        from aiohttp.test_utils import TestClient, TestServer

        fake_info = {"pid": os.getpid(), "port": 19991, "url": "http://127.0.0.1:19991", "adminToken": "adm", "host": "test-host", "protocolVersion": 2, "codeHash": self.orch.compute_code_hash()}

        class FakeResp:
            def __init__(self, body):
                self._body = body
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def read(self):
                return self._body.encode("utf-8")

        # 1. Non-idempotent 'create' hitting post-connect socket.timeout MUST fail after 1 attempt (no duplicate creation!)
        for non_idem_op in ("create", "addMember", "extend", "extendNodes"):
            attempts = {"n": 0}
            class TimeoutOpener:
                def open(self, req, timeout=180):
                    attempts["n"] += 1
                    raise _socket.timeout("timed out after connect")
            with (
                patch.object(self.orch, "ensure_daemon_running", return_value=fake_info),
                patch.object(self.orch.urllib.request, "build_opener", return_value=TimeoutOpener()),
            ):
                with self.assertRaises(_socket.timeout):
                    self.orch.admin_cli_call(non_idem_op, {}, "test-host", 0)
            self.assertEqual(attempts["n"], 1, msg=f"{non_idem_op} should not blind-retry on post-connect timeout")

        # 2. Non-idempotent 'create' hitting pre-connect ConnectionRefusedError or HTTP 503 DOES retry safely
        for err_factory in (
            lambda: urllib.error.URLError(ConnectionRefusedError(61, "Connection refused")),
            lambda: urllib.error.HTTPError("http://127.0.0.1:19991/admin/create", 503, "Reloading", {}, None),
        ):
            attempts = {"n": 0}
            class RecoverableOpener:
                def open(self, req, timeout=180):
                    attempts["n"] += 1
                    if attempts["n"] == 1:
                        raise err_factory()
                    return FakeResp('{"ok": true, "id": "team-1"}')
            with (
                patch.object(self.orch, "ensure_daemon_running", return_value=fake_info),
                patch.object(self.orch.urllib.request, "build_opener", return_value=RecoverableOpener()),
                patch.object(self.orch.time, "sleep"),
            ):
                out = self.orch.admin_cli_call("create", {}, "test-host", 0)
                self.assertTrue(out["ok"])
            self.assertEqual(attempts["n"], 2)

        # 3. Idempotent 'list' DOES retry on timeout
        attempts = {"n": 0}
        class IdemOpener:
            def open(self, req, timeout=180):
                attempts["n"] += 1
                if attempts["n"] == 1:
                    raise _socket.timeout("transient read timeout")
                return FakeResp('{"ok": true, "teams": []}')
        with (
            patch.object(self.orch, "ensure_daemon_running", return_value=fake_info),
            patch.object(self.orch.urllib.request, "build_opener", return_value=IdemOpener()),
            patch.object(self.orch.time, "sleep"),
        ):
            out = self.orch.admin_cli_call("list", {}, "test-host", 0)
            self.assertTrue(out["ok"])
        self.assertEqual(attempts["n"], 2)

        # 4. P2-6: /admin/webhooks must return 503 daemon_reloading while draining
        async def check_webhooks_503():
            eng = self.orch.TeamEngine(MockRuntime(), "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            eng._draining = True
            app = self.orch.build_web_app(eng, "adm")
            async with TestClient(TestServer(app)) as client:
                r = await client.post("/admin/webhooks", headers={"Authorization": "Bearer adm"}, json={"webhooks": ["https://example.com"]})
                self.assertEqual(r.status, 503)
                self.assertEqual((await r.json())["error"], "daemon_reloading")

        asyncio.run(check_webhooks_503())

    def test_audit_p1_4_cli_revive_rate_limit_cooldown_and_uid0_trust(self):
        """P1-4: try_revive_dead_daemon enforces max attempts + cooldown (no fork storm) and allows uid=0 non-world-writable paths."""
        import json as _json
        import types
        from unittest.mock import patch

        ns = {}
        exec(compile(self.orch.CLI_SCRIPT, "onecode-orch", "exec"), ns)

        td = Path(self.tmp.name) / "revive_test"
        tokens_dir = td / "tokens"
        tokens_dir.mkdir(parents=True)
        tf = tokens_dir / "node.json"
        tf.write_text(_json.dumps({"url": "http://127.0.0.1:19992", "token": "t"}), encoding="utf-8")

        fake_orch = td / "orch.py"
        fake_orch.write_text("#!/usr/bin/env python3\n", encoding="utf-8")
        os.chmod(fake_orch, 0o644)
        fake_py = td / "python3"
        fake_py.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        os.chmod(fake_py, 0o755)

        djson = td / "daemon.json"
        djson.write_text(_json.dumps({
            "pid": 999998,
            "port": 19992,
            "url": "http://127.0.0.1:19992",
            "host": "test-host",
            "scriptPath": str(fake_orch),
            "pythonExe": str(fake_py),
        }), encoding="utf-8")

        spawn_count = {"n": 0}
        class DeadProc:
            def poll(self):
                return 1

        def fake_popen(*args, **kwargs):
            spawn_count["n"] += 1
            return DeadProc()

        # 1. Rate limit + cooldown: max 2 attempts, cooldown blocks immediate retry
        with (
            patch.object(ns["subprocess"], "Popen", side_effect=fake_popen),
            patch.object(ns["os"], "kill", side_effect=ProcessLookupError),
            patch.object(ns["time"], "sleep"),
        ):
            ns["_REVIVE_STATE"]["attempts"] = 0
            ns["_REVIVE_STATE"]["last_at"] = 0.0
            # Attempt 1 -> spawns once
            ns["try_revive_dead_daemon"](str(tf))
            self.assertEqual(spawn_count["n"], 1)
            # Immediate retry within cooldown -> blocked
            self.assertFalse(ns["try_revive_dead_daemon"](str(tf)))
            self.assertEqual(spawn_count["n"], 1)
            # Simulate cooldown elapsed -> Attempt 2 spawns once
            ns["_REVIVE_STATE"]["last_at"] -= 15.0
            ns["try_revive_dead_daemon"](str(tf))
            self.assertEqual(spawn_count["n"], 2)
            # Simulate cooldown elapsed again -> Attempt 3 blocked by MAX_REVIVE_ATTEMPTS=2
            ns["_REVIVE_STATE"]["last_at"] -= 15.0
            self.assertFalse(ns["try_revive_dead_daemon"](str(tf)))
            self.assertEqual(spawn_count["n"], 2)

        # 2. Trust checks: uid=0 non-world-writable allowed; world-writable or untrusted uid rejected
        my_uid = os.getuid()
        real_stat = os.stat

        def fake_stat_uid0(path):
            st = real_stat(path)
            if str(path) in (str(fake_orch), str(fake_py)):
                return types.SimpleNamespace(st_mode=st.st_mode & ~0o002, st_uid=0)
            return st

        with patch.object(ns["os"], "stat", side_effect=fake_stat_uid0):
            self.assertTrue(ns["_is_trusted_path"](str(fake_orch), my_uid, require_exec=False))
            self.assertTrue(ns["_is_trusted_path"](str(fake_py), my_uid, require_exec=True))

        def fake_stat_world_writable(path):
            st = real_stat(path)
            return types.SimpleNamespace(st_mode=st.st_mode | 0o002, st_uid=0)

        with patch.object(ns["os"], "stat", side_effect=fake_stat_world_writable):
            self.assertFalse(ns["_is_trusted_path"](str(fake_orch), my_uid, require_exec=False))

        def fake_stat_other_uid(path):
            st = real_stat(path)
            return types.SimpleNamespace(st_mode=st.st_mode & ~0o002, st_uid=my_uid + 12345)

        with patch.object(ns["os"], "stat", side_effect=fake_stat_other_uid):
            self.assertFalse(ns["_is_trusted_path"](str(fake_orch), my_uid, require_exec=False))

    def test_upward_idle_direct_delivery_and_busy_queue_coalesced_drain(self):
        """Worker -> Lead: idle wakes immediately; busy queues persistently and coalesces on idle without consuming Lead usedTurns."""
        async def run():
            rt = MockRuntime()
            orig_live_call = rt.live_call

            async def strict_live_call(req):
                # Simulate Codex / Claude Code rejecting direct `send` while target is running
                if req.get("op") == "send" and rt.running_map.get(req.get("id")):
                    raise RuntimeError("当前轮正在运行，无法直接 send")
                return await orig_live_call(req)

            rt.live_call = strict_live_call
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            eng._upward_poll_interval = 0.05
            team = await eng.create_team({
                "title": "Upward Delivery Team",
                "host": "test-host",
                "workerMode": "manual",
                "maxTurns": 20,
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [
                    {"alias": "worker-a", "agent": "Codex", "project": "/tmp/repo"},
                    {"alias": "worker-b", "agent": "Antigravity", "project": "/tmp/repo"},
                ],
            })
            raw_team = eng.state["teams"][team["id"]]
            lead_node = raw_team["nodes"][0]
            wa_node = next(n for n in raw_team["nodes"] if n["alias"] == "worker-a")
            wb_node = next(n for n in raw_team["nodes"] if n["alias"] == "worker-b")
            wa_tok, wb_tok = wa_node["token"], wb_node["token"]

            # 1. Lead is IDLE -> immediate direct delivery, usedTurns unchanged
            rt.running_map[lead_node["sessionId"]] = False
            turns_before = raw_team["usedTurns"]
            r1 = await eng.node_send(wa_tok, {"alias": "Lead", "text": "里程碑 1 已完成", "clientRequestId": "up-idem-1"})
            self.assertTrue(r1["ok"])
            self.assertEqual(r1["status"], "delivered")
            self.assertEqual(r1["direction"], "upward")
            self.assertEqual(raw_team["usedTurns"], turns_before)
            self.assertEqual(raw_team["upwardMessages"], 1)
            lead_sends = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == lead_node["sessionId"]]
            self.assertIn("[OneCode Team · From「worker-a」· 成员上报]", lead_sends[-1]["text"])
            self.assertIn("里程碑 1 已完成", lead_sends[-1]["text"])

            # Idempotent retry with same clientRequestId returns cached result without resending or double-counting
            send_count_before = len(lead_sends)
            r1_dup = await eng.node_send(wa_tok, {"alias": "Lead", "text": "里程碑 1 已完成", "clientRequestId": "up-idem-1"})
            self.assertEqual(r1_dup["dispatchId"], r1["dispatchId"])
            self.assertEqual(r1_dup["status"], "delivered")
            self.assertEqual(raw_team["upwardMessages"], 1)
            self.assertEqual(len([c for c in rt.calls if c.get("op") == "send" and c.get("id") == lead_node["sessionId"]]), send_count_before)

            # 2. Lead is BUSY -> both workers enqueue into persistent upwardQueue (zero error on Codex/Claude Code!)
            rt.running_map[lead_node["sessionId"]] = True
            r2 = await eng.node_send(wa_tok, {"alias": "Lead", "text": "发现接口冲突需协调"})
            r3 = await eng.node_send(wb_tok, {"alias": "lead", "text": "压测基准已出炉"})
            self.assertTrue(r2["ok"] and r3["ok"])
            self.assertEqual(r2["status"], "queued")
            self.assertEqual(r3["status"], "queued")
            self.assertEqual(r2["direction"], "upward")
            self.assertEqual(len(raw_team["upwardQueue"]), 2)

            # _trim_dispatches must NEVER evict 'queued' upward dispatches even with 50 terminal records
            for i in range(50):
                raw_team["dispatches"].append({
                    "id": f"d-old-{i}",
                    "direction": "downward",
                    "status": "completed",
                    "turn": i + 1,
                    "startedAt": i,
                })
            eng._trim_dispatches(raw_team)
            kept_ids = {d["id"] for d in raw_team["dispatches"]}
            self.assertIn(r2["dispatchId"], kept_ids)
            self.assertIn(r3["dispatchId"], kept_ids)

            # 3. Start background drainer: while Lead stays busy, queue stays intact
            drainer = asyncio.create_task(eng.run_upward_drainer())
            try:
                await asyncio.sleep(0.15)
                self.assertEqual(len(raw_team["upwardQueue"]), 2)

                # Lead becomes IDLE -> drainer coalesces both items into ONE single send!
                sends_before_drain = len([c for c in rt.calls if c.get("op") == "send" and c.get("id") == lead_node["sessionId"]])
                rt.running_map[lead_node["sessionId"]] = False
                for _ in range(40):
                    if not raw_team["upwardQueue"]:
                        break
                    await asyncio.sleep(0.05)
                self.assertEqual(len(raw_team["upwardQueue"]), 0)
                lead_sends_after = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == lead_node["sessionId"]]
                self.assertEqual(len(lead_sends_after), sends_before_drain + 1)
                digest = lead_sends_after[-1]["text"]
                self.assertIn("[OneCode Team · 成员上报汇总（2 条）]", digest)
                self.assertIn("From「worker-a」", digest)
                self.assertIn("发现接口冲突需协调", digest)
                self.assertIn("From「worker-b」", digest)
                self.assertIn("压测基准已出炉", digest)

                # Both dispatches marked delivered with finishedAt
                by_id = {d["id"]: d for d in raw_team["dispatches"]}
                self.assertEqual(by_id[r2["dispatchId"]]["status"], "delivered")
                self.assertEqual(by_id[r3["dispatchId"]]["status"], "delivered")
                self.assertTrue(by_id[r2["dispatchId"]].get("finishedAt"))
            finally:
                eng._drain_event.set()
                drainer.cancel()
                try:
                    await drainer
                except asyncio.CancelledError:
                    pass

        asyncio.run(run())

    def test_upward_steer_fallback_urgent_head_restart_persistence_and_retry_failure(self):
        """--mode steer works on steer-capable busy Lead, falls back to urgent queue head on Claude Code / reverse-wait, survives restart, and caps retries."""
        async def run():
            # Case A: Busy Codex Lead supports steer (when no active reverse downward dispatch)
            rt_codex = MockRuntime()
            eng_c = self.orch.TeamEngine(rt_codex, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            t_c = await eng_c.create_team({
                "title": "Steer Codex Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w1", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw_c = eng_c.state["teams"][t_c["id"]]
            lead_c = raw_c["nodes"][0]
            w1_c = raw_c["nodes"][1]
            rt_codex.running_map[lead_c["sessionId"]] = True

            r_steer = await eng_c.node_send(w1_c["token"], {"alias": "Lead", "text": "紧急发现 P0 漏洞", "mode": "steer"})
            self.assertTrue(r_steer["ok"])
            self.assertEqual(r_steer["status"], "delivered")
            steer_calls = [c for c in rt_codex.calls if c.get("op") == "steer" and c.get("id") == lead_c["sessionId"]]
            self.assertEqual(len(steer_calls), 1)
            self.assertIn("紧急成员上报", steer_calls[0]["text"])

            # If Lead has an active downward dispatch targeting w1, --mode steer MUST NOT interrupt/steer; falls back to urgent queue
            raw_c["dispatches"].append({
                "id": "d-rev-active",
                "direction": "downward",
                "fromKey": lead_c["sessionKey"],
                "toKey": w1_c["sessionKey"],
                "status": "running",
                "turn": 1,
                "startedAt": self.orch.now_ms(),
            })
            r_rev_fb = await eng_c.node_send(w1_c["token"], {"alias": "Lead", "text": "反向活跃期间紧急上报", "mode": "steer"})
            self.assertTrue(r_rev_fb["ok"])
            self.assertEqual(r_rev_fb["status"], "queued_fallback")
            self.assertEqual(len(steer_calls), len([c for c in rt_codex.calls if c.get("op") == "steer" and c.get("id") == lead_c["sessionId"]]))

            # Case B: Busy Claude Code Lead -> --mode steer falls back to urgent head ahead of normal queued item + survives daemon restart!
            rt_cc = MockRuntime()
            eng_cc = self.orch.TeamEngine(rt_cc, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            t_cc = await eng_cc.create_team({
                "title": "Claude Lead Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Claude Code", "project": "/tmp/repo", "sessionId": "cc-lead-1"},
                "workers": [
                    {"alias": "w-norm", "agent": "Codex", "project": "/tmp/repo"},
                    {"alias": "w-urg", "agent": "Codex", "project": "/tmp/repo"},
                ],
            })
            raw_cc = eng_cc.state["teams"][t_cc["id"]]
            lead_cc = raw_cc["nodes"][0]
            w_norm = next(n for n in raw_cc["nodes"] if n["alias"] == "w-norm")
            w_urg = next(n for n in raw_cc["nodes"] if n["alias"] == "w-urg")
            rt_cc.running_map[lead_cc["sessionId"]] = True

            rn = await eng_cc.node_send(w_norm["token"], {"alias": "Lead", "text": "普通进度更新"})
            ru = await eng_cc.node_send(w_urg["token"], {"alias": "Lead", "text": "P0 紧急阻断", "mode": "steer"})
            self.assertEqual(rn["status"], "queued")
            self.assertEqual(ru["status"], "queued_fallback")
            # Claude Code never receives steer RPC
            self.assertEqual([c for c in rt_cc.calls if c.get("op") == "steer"], [])
            # Urgent item is placed BEFORE normal item in persisted upwardQueue
            self.assertEqual(raw_cc["upwardQueue"][0]["text"], "P0 紧急阻断")
            self.assertEqual(raw_cc["upwardQueue"][1]["text"], "普通进度更新")

            # Simulate daemon restart: load state.json into a brand-new TeamEngine instance!
            reloaded_state = self.orch.load_state()
            eng_cc2 = self.orch.TeamEngine(rt_cc, "http://127.0.0.1:18477", host_label="test-host", state=reloaded_state)
            self.assertTrue(eng_cc2._upward_drain_event.is_set())
            rt_cc.running_map[lead_cc["sessionId"]] = False
            delivered = await eng_cc2.drain_upward_once()
            self.assertEqual(delivered, 1)
            reloaded_team = eng_cc2.state["teams"][t_cc["id"]]
            self.assertEqual(len(reloaded_team["upwardQueue"]), 0)
            cc_send = [c for c in rt_cc.calls if c.get("op") == "send" and c.get("id") == lead_cc["sessionId"]][-1]["text"]
            self.assertLess(cc_send.index("P0 紧急阻断"), cc_send.index("普通进度更新"))

            # Case C: Retry exhaustion after UPWARD_MAX_RETRIES marks dispatch failed and removes from queue
            rt_fail = MockRuntime()
            orig_fail_call = rt_fail.live_call

            async def failing_send(req):
                if req.get("op") == "send" and req.get("id") == "lead-fail-1":
                    return {"accepted": False}
                return await orig_fail_call(req)

            rt_fail.live_call = failing_send
            eng_f = self.orch.TeamEngine(rt_fail, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            t_f = await eng_f.create_team({
                "title": "Retry Fail Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Codex", "project": "/tmp/repo", "sessionId": "lead-fail-1"},
                "workers": [{"alias": "wf", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw_f = eng_f.state["teams"][t_f["id"]]
            wf_tok = raw_f["nodes"][1]["token"]
            rt_fail.running_map["lead-fail-1"] = True
            rf = await eng_f.node_send(wf_tok, {"alias": "Lead", "text": "将重试失败的消息"})
            self.assertEqual(rf["status"], "queued")
            rt_fail.running_map["lead-fail-1"] = False
            for _ in range(self.orch.UPWARD_MAX_RETRIES):
                for q in raw_f["upwardQueue"]:
                    q["nextRetryAt"] = 0
                await eng_f.drain_upward_once()
            self.assertEqual(len(raw_f["upwardQueue"]), 0)
            failed_d = next(d for d in raw_f["dispatches"] if d["id"] == rf["dispatchId"])
            self.assertEqual(failed_d["status"], "failed")

        asyncio.run(run())

    def test_upward_l2_addressing_least_privilege_and_anti_deadlock_cli(self):
        """L2 -> parent / Lead addressing, node_list metadata, strict isolation (no sibling/cross-team/Lead interrupt/read), and upward --wait rejection."""
        import json as _json
        import subprocess
        from aiohttp.test_utils import TestServer

        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            t1 = await eng.create_team({
                "title": "Team One",
                "host": "test-host",
                "workerMode": "manual",
                "maxDepth": 2,
                "lead": {"agent": "Antigravity", "project": "/tmp/repo"},
                "workers": [
                    {"alias": "domain-w", "agent": "Codex", "project": "/tmp/repo"},
                    {"alias": "sibling-w", "agent": "Codex", "project": "/tmp/repo"},
                ],
            })
            t2 = await eng.create_team({
                "title": "Team Two",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Antigravity", "project": "/tmp/repo"},
                "workers": [{"alias": "other-w", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw1 = eng.state["teams"][t1["id"]]
            lead1 = raw1["nodes"][0]
            dw = next(n for n in raw1["nodes"] if n["alias"] == "domain-w")
            sw = next(n for n in raw1["nodes"] if n["alias"] == "sibling-w")

            # Spawn L2 Sub-agent under domain-w
            sp = await eng.node_spawn(dw["token"], {"alias": "sub-audit", "agent": "Codex", "brief": "Audit X", "wait": False})
            self.assertTrue(sp["ok"])
            sub = next(n for n in raw1["nodes"] if n["alias"] == "sub-audit")

            # 1. node_list exposes parent & lead for depth >= 1 (and NOT for Lead)
            l0_list = await eng.node_list(lead1["token"])
            self.assertNotIn("parent", l0_list)
            self.assertNotIn("lead", l0_list)
            l1_list = await eng.node_list(dw["token"])
            self.assertEqual(l1_list["parent"], {"alias": "Lead", "depth": 0})
            self.assertEqual(l1_list["lead"], {"alias": "Lead"})
            l2_list = await eng.node_list(sub["token"])
            self.assertEqual(l2_list["parent"], {"alias": "domain-w", "depth": 1})
            self.assertEqual(l2_list["lead"], {"alias": "Lead"})

            # 2. L2 can message direct parent (`parent` / `domain-w`) AND escalate directly to `Lead`
            rt.running_map[dw["sessionId"]] = False
            rt.running_map[lead1["sessionId"]] = False
            r_p = await eng.node_send(sub["token"], {"alias": "parent", "text": "L2 向直属父 Worker 汇报"})
            self.assertTrue(r_p["ok"])
            self.assertEqual(r_p["status"], "delivered")
            self.assertEqual(r_p["alias"], "domain-w")
            r_p_alias = await eng.node_send(sub["token"], {"alias": "domain-w", "text": "按父别名二次汇报"})
            self.assertTrue(r_p_alias["ok"])
            self.assertEqual(r_p_alias["alias"], "domain-w")
            r_l = await eng.node_send(sub["token"], {"alias": "Lead", "text": "L2 紧急直达 Lead"})
            self.assertTrue(r_l["ok"])
            self.assertEqual(r_l["alias"], "Lead")

            # 3. Strict least-privilege isolation:
            # - No sibling messaging
            r_sib = await eng.node_send(dw["token"], {"alias": "sibling-w", "text": "illegal peer send"})
            self.assertFalse(r_sib["ok"])
            self.assertEqual(r_sib["error"], "child_not_found")
            # - No cross-team messaging
            r_xteam = await eng.node_send(dw["token"], {"alias": "other-w", "text": "cross team"})
            self.assertFalse(r_xteam["ok"])
            self.assertEqual(r_xteam["error"], "child_not_found")
            # - Lead cannot send directly to L2 grandchild
            r_grand = await eng.node_send(lead1["token"], {"alias": "sub-audit", "text": "skip layer"})
            self.assertFalse(r_grand["ok"])
            self.assertEqual(r_grand["error"], "child_not_found")
            # - Worker CANNOT interrupt / read / diff / status / answer Lead!
            for fn in (eng.node_interrupt, eng.node_read, eng.node_diff, eng.node_status, eng.node_answer):
                bad = await fn(dw["token"], {"alias": "Lead", "callId": "c1", "answer": "no"})
                self.assertFalse(bad["ok"], msg=f"{fn.__name__} must reject Lead from Worker")
                self.assertEqual(bad["error"], "child_not_found")

            # 4. Anti-deadlock: upward --wait / wantWait / node_wait all rejected with upward_wait_not_supported
            up_before = raw1["upwardMessages"]
            r_wait = await eng.node_send(dw["token"], {"alias": "Lead", "text": "should reject wait", "wait": True})
            self.assertFalse(r_wait["ok"])
            self.assertEqual(r_wait["error"], "upward_wait_not_supported")
            r_want = await eng.node_send(dw["token"], {"alias": "Lead", "text": "should reject wantWait", "wantWait": True})
            self.assertFalse(r_want["ok"])
            self.assertEqual(r_want["error"], "upward_wait_not_supported")
            self.assertEqual(raw1["upwardMessages"], up_before)
            self.assertEqual(len(raw1["upwardQueue"]), 0)

            r_nw = await eng.node_wait(sub["token"], {"dispatchId": r_l["dispatchId"], "sliceTimeout": 1})
            self.assertFalse(r_nw["ok"])
            self.assertEqual(r_nw["error"], "upward_wait_not_supported")

            # 5. CLI E2E: `onecode-orch send Lead --text "..." --wait` rejected cleanly, without --wait succeeds
            app = self.orch.build_web_app(eng, "adm")
            async with TestServer(app) as server:
                base_url = str(server.make_url("")).rstrip("/")
                tf = Path(self.tmp.name) / "dw-cli.json"
                tf.write_text(_json.dumps({"url": base_url, "token": dw["token"]}), encoding="utf-8")
                self.orch.install_cli()
                loop = asyncio.get_running_loop()

                def run_cli(extra_args):
                    return subprocess.run(
                        [sys.executable, str(self.orch.CLI_PATH), "--token-file", str(tf)] + extra_args,
                        capture_output=True, text=True, timeout=15,
                    )

                p_bad = await loop.run_in_executor(None, run_cli, ["send", "Lead", "--text", "bad wait", "--wait"])
                out_bad = _json.loads(p_bad.stdout)
                self.assertFalse(out_bad["ok"])
                self.assertEqual(out_bad["error"], "upward_wait_not_supported")

                p_ok = await loop.run_in_executor(None, run_cli, ["send", "Lead", "--text", "CLI 异步上报"])
                self.assertEqual(p_ok.returncode, 0, p_ok.stdout + p_ok.stderr)
                out_ok = _json.loads(p_ok.stdout)
                self.assertTrue(out_ok["ok"])
                self.assertEqual(out_ok["status"], "delivered")
                self.assertEqual(out_ok["direction"], "upward")

        asyncio.run(run())

    def test_upward_guardrails_pause_resume_rate_limits_and_can_spawn_false_prompt(self):
        """Guardrails: paused blocks & resume drains, completed reactivates, 10s dup dedup, 3-msg consecutive cap + reset, team caps, and can_spawn=False prompt."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            # 1. Team with allowSubspawn=False and finite maxTurns=10 (maxUpward=20)
            team = await eng.create_team({
                "title": "Guardrail Team",
                "host": "test-host",
                "workerMode": "manual",
                "allowSubspawn": False,
                "maxTurns": 10,
                "lead": {"agent": "Antigravity", "project": "/tmp/repo"},
                "workers": [{"alias": "leaf-w", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw = eng.state["teams"][team["id"]]
            lead = raw["nodes"][0]
            lw = raw["nodes"][1]

            # Turn 1 prompt for can_spawn=False Worker MUST still include token-file + send Lead + anti-duplication contract
            await eng.node_send(lead["token"], {"alias": "leaf-w", "text": "完成叶子任务", "wait": False})
            t1_text = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == lw["sessionId"]][-1]["text"]
            self.assertIn("--token-file", t1_text)
            self.assertIn("send Lead", t1_text)
            self.assertIn("严禁重复回报", t1_text)
            self.assertIn("直接结束本轮回复即可", t1_text)
            # Turn 2 does NOT repeat contract
            await eng.node_send(lead["token"], {"alias": "leaf-w", "text": "第二轮指令", "wait": False})
            t2_text = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == lw["sessionId"]][-1]["text"]
            self.assertNotIn("[Worker 协作约定]", t2_text)

            # 2. 10s duplicate text suppression + 3 consecutive cap + reset on downward send
            rt.running_map[lead["sessionId"]] = False
            m1 = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 A"})
            self.assertTrue(m1["ok"])
            m1_dup = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 A"})
            self.assertFalse(m1_dup["ok"])
            self.assertEqual(m1_dup["error"], "upward_duplicate_suppressed")

            m2 = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 B"})
            m3 = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 C"})
            self.assertTrue(m2["ok"] and m3["ok"])
            m4 = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 D"})
            self.assertFalse(m4["ok"])
            self.assertEqual(m4["error"], "upward_rate_limited")

            # New downward dispatch from Lead resets consecutive upward counter
            await eng.node_send(lead["token"], {"alias": "leaf-w", "text": "收到，继续下一步", "wait": False})
            m4_ok = await eng.node_send(lw["token"], {"alias": "Lead", "text": "进度 D"})
            self.assertTrue(m4_ok["ok"])

            # 3. Completed team auto-reactivates on upward report
            await eng.node_done(lead["token"], {"summary": "Phase 1 done"})
            self.assertEqual(raw["status"], "completed")
            m5 = await eng.node_send(lw["token"], {"alias": "Lead", "text": "后台压测出新结果"})
            self.assertTrue(m5["ok"])
            self.assertEqual(raw["status"], "active")

            # 4. Paused team blocks new upward send AND freezes draining of queued items until resumed
            rt.running_map[lead["sessionId"]] = True
            mq = await eng.node_send(lw["token"], {"alias": "Lead", "text": "暂停前已入队的消息"})
            self.assertEqual(mq["status"], "queued")
            await eng.pause_team(team["id"])
            m_paused = await eng.node_send(lw["token"], {"alias": "Lead", "text": "暂停期间禁止发送"})
            self.assertFalse(m_paused["ok"])
            self.assertEqual(m_paused["error"], "paused_by_user")

            rt.running_map[lead["sessionId"]] = False
            self.assertEqual(await eng.drain_upward_once(), 0)
            self.assertEqual(len(raw["upwardQueue"]), 1)

            # Resume wakes drainer event and delivers cleanly
            eng._upward_drain_event.clear()
            await eng.resume_team(team["id"])
            self.assertTrue(eng._upward_drain_event.is_set())
            self.assertEqual(await eng.drain_upward_once(), 1)
            self.assertEqual(len(raw["upwardQueue"]), 0)

            # 5. Team-level finite cap (`max(20, maxTurns * 2)`)
            raw["upwardMessages"] = 20
            raw["upwardRate"][lw["sessionKey"]]["consecutive"] = 0
            m_cap = await eng.node_send(lw["token"], {"alias": "Lead", "text": "超过团队上限"})
            self.assertFalse(m_cap["ok"])
            self.assertEqual(m_cap["error"], "upward_budget_exhausted")

            # 6. Unlimited team 5-minute 30-message sliding window cap
            raw["maxTurns"] = None
            now_ts = self.orch.now_ms()
            raw["upwardTimestamps"] = [now_ts - 1000] * self.orch.UPWARD_UNLIMITED_WINDOW_MAX
            m_win = await eng.node_send(lw["token"], {"alias": "Lead", "text": "超过 5 分钟滑窗"})
            self.assertFalse(m_win["ok"])
            self.assertEqual(m_win["error"], "upward_window_rate_limited")

        asyncio.run(run())

    def test_node_role_persistence_inference_update_apis_cli_and_isolation(self):
        """Worker/Lead role: _clean_role, _infer_role_from_brief, spawn --role, /admin/updateMember, /node/role, CLI role, node_list, prompts, and isolation."""
        import json as _json
        import subprocess
        from unittest.mock import patch
        from aiohttp.test_utils import TestClient, TestServer

        # 1. Pure helper checks
        self.assertEqual(self.orch._clean_role("  后端编排\n  与单测  "), "后端编排 与单测")
        self.assertEqual(self.orch._clean_role("   \n\t "), "")
        self.assertEqual(len(self.orch._clean_role("A" * 200)), 120)
        self.assertEqual(
            self.orch._infer_role_from_brief("### **负责 orch.py 向上消息与单测**。\n更多细节如下..."),
            "负责 orch.py 向上消息与单测",
        )
        long_brief = "- 负责非常长的一段模块职责描述，需要自动截断到四十个字符以内以免撑爆拓扑图卡片显示区域"
        inferred_long = self.orch._infer_role_from_brief(long_brief)
        self.assertLessEqual(len(inferred_long), 40)
        self.assertTrue(inferred_long.endswith("…"))

        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            # 2. create_team & add_member passthrough role (Lead + Workers)
            team = await eng.create_team({
                "title": "Role Team",
                "host": "test-host",
                "workerMode": "manual",
                "maxDepth": 2,
                "lead": {"agent": "Antigravity", "project": "/tmp/repo", "role": "统筹全局拆解与验收"},
                "workers": [
                    {"alias": "init-w", "agent": "Codex", "project": "/tmp/repo", "role": "负责前端拓扑图与状态筛选"},
                ],
                "task": "实现职责持久化",
            })
            raw = eng.state["teams"][team["id"]]
            lead = raw["nodes"][0]
            init_w = raw["nodes"][1]
            self.assertEqual(lead.get("role"), "统筹全局拆解与验收")
            self.assertEqual(init_w.get("role"), "负责前端拓扑图与状态筛选")

            lead_brief_txt = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == lead["sessionId"]][0]["text"]
            self.assertIn("你的职责: 统筹全局拆解与验收", lead_brief_txt)
            self.assertIn("职责: 负责前端拓扑图与状态筛选", lead_brief_txt)
            self.assertIn("--role \"负责模块/职责\"", lead_brief_txt)

            # add_member with role
            await eng.add_member(team["id"], lead["sessionKey"], {
                "alias": "added-w",
                "agent": "Codex",
                "project": "/tmp/repo",
                "role": "负责持久化与单测",
            })
            added_w = next(n for n in raw["nodes"] if n["alias"] == "added-w")
            self.assertEqual(added_w.get("role"), "负责持久化与单测")

            # 3. node_spawn explicit role (takes precedence over brief) vs auto-inferred role from brief
            sp_explicit = await eng.node_spawn(lead["token"], {
                "alias": "explicit-w",
                "agent": "Codex",
                "role": "后端编排开发\n与回归单测",
                "brief": "## 这是很长的一段任务背景\n请修改 orch.py",
                "wait": False,
            })
            self.assertTrue(sp_explicit["ok"])
            self.assertEqual(sp_explicit["role"], "后端编排开发 与回归单测")
            explicit_w = next(n for n in raw["nodes"] if n["alias"] == "explicit-w")
            self.assertEqual(explicit_w.get("role"), "后端编排开发 与回归单测")
            exp_send_txt = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == explicit_w["sessionId"]][-1]["text"]
            self.assertIn("你的职责: 后端编排开发 与回归单测", exp_send_txt)

            sp_inferred = await eng.node_spawn(lead["token"], {
                "alias": "inferred-w",
                "agent": "Codex",
                "brief": "```md\n```\n## **独立只读代码 Review**。\n重点核查边界条件与并发锁。",
                "wait": False,
            })
            self.assertTrue(sp_inferred["ok"])
            self.assertEqual(sp_inferred["role"], "独立只读代码 Review")

            # Spawn L2 Sub-agent (can_spawn=False at depth==maxDepth) -> Turn-1 contract also displays `你的职责`
            sp_sub = await eng.node_spawn(explicit_w["token"], {
                "alias": "sub-leaf",
                "agent": "Codex",
                "role": "日志审计子代理",
                "brief": "核查历史日志",
                "wait": False,
            })
            self.assertTrue(sp_sub["ok"])
            self.assertEqual(sp_sub["role"], "日志审计子代理")
            sub_node = next(n for n in raw["nodes"] if n["alias"] == "sub-leaf")
            sub_send_txt = [c for c in rt.calls if c.get("op") == "send" and c.get("id") == sub_node["sessionId"]][-1]["text"]
            self.assertIn("你的职责: 日志审计子代理", sub_send_txt)

            # node_list returns role for every direct child + yourRole
            lst = await eng.node_list(lead["token"])
            self.assertEqual(lst["yourRole"], "统筹全局拆解与验收")
            roles_by_alias = {c["alias"]: c["role"] for c in lst["children"]}
            self.assertEqual(roles_by_alias["init-w"], "负责前端拓扑图与状态筛选")
            self.assertEqual(roles_by_alias["explicit-w"], "后端编排开发 与回归单测")
            self.assertEqual(roles_by_alias["inferred-w"], "独立只读代码 Review")

            # 4. POST /admin/updateMember (by sessionKey & by alias, update & clear) + POST /node/role + isolation + CLI E2E
            app = self.orch.build_web_app(eng, "adm")
            async with TestClient(TestServer(app)) as client:
                # Admin update by sessionKey
                r_adm1 = await client.post(
                    "/admin/updateMember",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "sessionKey": init_w["sessionKey"], "role": "前端 UI 与职责编辑"},
                )
                self.assertEqual(r_adm1.status, 200)
                j_adm1 = await r_adm1.json()
                self.assertTrue(j_adm1["ok"])
                self.assertEqual(j_adm1["node"]["role"], "前端 UI 与职责编辑")
                self.assertNotIn("token", j_adm1["node"])

                # Admin clear role by alias (explicit "" preserved to distinguish from legacy unset)
                r_adm2 = await client.post(
                    "/admin/updateMember",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "alias": "init-w", "role": "   "},
                )
                self.assertEqual(r_adm2.status, 200)
                j_adm2 = await r_adm2.json()
                self.assertTrue(j_adm2["ok"])
                self.assertEqual(j_adm2["node"].get("role"), "")
                self.assertIn("role", init_w)
                self.assertEqual(init_w["role"], "")

                # Verify persisted to state.json on disk
                reloaded = self.orch.load_state()["teams"][team["id"]]
                reloaded_explicit = next(n for n in reloaded["nodes"] if n["alias"] == "explicit-w")
                self.assertEqual(reloaded_explicit["role"], "后端编排开发 与回归单测")

                # /node/role authorization isolation:
                # - Worker cannot update Lead's role
                r_bad1 = await client.post(
                    "/node/role",
                    headers={"Authorization": f"Bearer {explicit_w['token']}"},
                    json={"alias": "Lead", "role": "hijack"},
                )
                self.assertEqual((await r_bad1.json())["error"], "child_not_found")
                # - Worker cannot update sibling's role
                r_bad2 = await client.post(
                    "/node/role",
                    headers={"Authorization": f"Bearer {explicit_w['token']}"},
                    json={"alias": "inferred-w", "role": "hijack"},
                )
                self.assertEqual((await r_bad2.json())["error"], "child_not_found")
                # - Lead cannot update L2 grandchild directly
                r_bad3 = await client.post(
                    "/node/role",
                    headers={"Authorization": f"Bearer {lead['token']}"},
                    json={"alias": "sub-leaf", "role": "skip-layer"},
                )
                self.assertEqual((await r_bad3.json())["error"], "child_not_found")

                # CLI E2E: `onecode-orch spawn --role` and `onecode-orch role <alias> --text`
                base_url = str(client.make_url("")).rstrip("/")
                tf = Path(self.tmp.name) / "lead-role-cli.json"
                tf.write_text(_json.dumps({"url": base_url, "token": lead["token"]}), encoding="utf-8")
                self.orch.install_cli()
                loop = asyncio.get_running_loop()

                def run_cli(extra_args):
                    return subprocess.run(
                        [sys.executable, str(self.orch.CLI_PATH), "--token-file", str(tf)] + extra_args,
                        capture_output=True, text=True, timeout=15,
                    )

                p_sp = await loop.run_in_executor(
                    None, run_cli, ["spawn", "--alias", "cli-role-w", "--agent", "Codex", "--role", "CLI 派生职责"]
                )
                self.assertEqual(p_sp.returncode, 0, p_sp.stdout + p_sp.stderr)
                out_sp = _json.loads(p_sp.stdout)
                self.assertEqual(out_sp["role"], "CLI 派生职责")

                p_rl = await loop.run_in_executor(
                    None, run_cli, ["role", "cli-role-w", "--text", "CLI 更新后的新职责"]
                )
                self.assertEqual(p_rl.returncode, 0, p_rl.stdout + p_rl.stderr)
                out_rl = _json.loads(p_rl.stdout)
                self.assertTrue(out_rl["ok"])
                self.assertEqual(out_rl["role"], "CLI 更新后的新职责")

                # Clear via CLI `role --text ""`
                p_clr = await loop.run_in_executor(
                    None, run_cli, ["role", "cli-role-w", "--text", ""]
                )
                self.assertEqual(p_clr.returncode, 0, p_clr.stdout + p_clr.stderr)
                self.assertEqual(_json.loads(p_clr.stdout)["role"], "")

                # Verify admin_cli_call("updateMember", ...) works and is in IDEMPOTENT_ADMIN_OPS
                self.assertIn("updateMember", self.orch.IDEMPOTENT_ADMIN_OPS)
                fake_info = {"pid": os.getpid(), "port": 1, "url": base_url, "adminToken": "adm", "host": "test-host"}
                with patch.object(self.orch, "ensure_daemon_running", return_value=fake_info):
                    adm_res = await loop.run_in_executor(
                        None,
                        self.orch.admin_cli_call,
                        "updateMember",
                        {"teamId": team["id"], "alias": "cli-role-w", "role": "通过 admin CLI 更新"},
                        "test-host",
                        0,
                    )
                self.assertTrue(adm_res["ok"])
                self.assertEqual(adm_res["node"]["role"], "通过 admin CLI 更新")

        asyncio.run(run())

    def test_upward_cancelled_mid_live_call_does_not_poison_dedup_or_counters(self):
        """P1-2: CancelledError/crash during lock-free live_call window must NOT persist sender_rate/upwardMessages/submitting dispatch, so immediate retry succeeds."""
        async def run():
            rt = MockRuntime()
            orig_live_call = rt.live_call
            cancel_once = {"armed": True}
            in_status = asyncio.Event()

            async def cancelling_live_call(req):
                if cancel_once["armed"] and req.get("op") == "status":
                    cancel_once["armed"] = False
                    in_status.set()
                    await asyncio.sleep(5)
                return await orig_live_call(req)

            rt.live_call = cancelling_live_call
            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state={"version": 1, "webhooks": [], "teams": {}})
            team = await eng.create_team({
                "title": "Cancel Safety Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w-cancel", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw = eng.state["teams"][team["id"]]
            lead = raw["nodes"][0]
            wc = raw["nodes"][1]
            rt.running_map[lead["sessionId"]] = False

            # Trigger upward send and cancel it right inside the lock-free live_call("status") window!
            task = asyncio.create_task(eng.node_send(wc["token"], {
                "alias": "Lead",
                "text": "重要汇报不能因取消误去重丢失",
                "clientRequestId": "req-up-cancel-1",
            }))
            await asyncio.wait_for(in_status.wait(), timeout=2.0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

            # Verify zero poisoned rate state, zero upwardMessages increment, zero leaked submitting dispatch, zero stuck in_flight
            self.assertEqual(raw["upwardMessages"], 0)
            self.assertEqual(len(raw["upwardQueue"]), 0)
            self.assertEqual([d for d in raw["dispatches"] if d.get("direction") == "upward"], [])
            self.assertNotIn("req-up-cancel-1", raw.get("requestDedup") or {})
            s_rate = (raw.get("upwardRate") or {}).get(wc["sessionKey"]) or {}
            self.assertEqual(int(s_rate.get("consecutive") or 0), 0)
            self.assertEqual(s_rate.get("lastTextHash") or "", "")

            # Immediate retry (<10s) with the EXACT same text & clientRequestId MUST succeed cleanly!
            retry_res = await eng.node_send(wc["token"], {
                "alias": "Lead",
                "text": "重要汇报不能因取消误去重丢失",
                "clientRequestId": "req-up-cancel-1",
            })
            self.assertTrue(retry_res["ok"], retry_res)
            self.assertEqual(retry_res["status"], "delivered")
            self.assertEqual(raw["upwardMessages"], 1)

        asyncio.run(run())

    def test_legacy_team_role_auto_inference_and_explicit_clear_preservation(self):
        """Legacy nodes without 'role' infer role from earliest usable downward dispatch in admin/list & node_list; explicit '' clear prevents re-inference."""
        from aiohttp.test_utils import TestClient, TestServer

        # 1. Enhanced _infer_role_from_brief prefix/wrapper/fence stripping checks
        self.assertEqual(
            self.orch._infer_role_from_brief("[OneCode Team · From「Lead」· 第 1 轮]\n你的职责: 请负责排查音频断连根因。\n详情见日志"),
            "排查音频断连根因",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("## 任务目标\n请你编写核心单测；覆盖并发边界。"),
            "编写核心单测",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("```python\nignored_code = 1\n```\n任务目标：重构调度重连逻辑。"),
            "重构调度重连逻辑",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("你是后端编排 Worker，负责优化队列吞吐。"),
            "优化队列吞吐",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("请求超时重试优化。"),
            "请求超时重试优化",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief(
                "[OneCode Agent Team · 角色: Worker (w1)]\n团队名称: Demo\n\n## 本轮任务\n请直接验证远端接口兼容性。"
            ),
            "验证远端接口兼容性",
        )
        # Generic section heading lines (Chinese & English single/combined) must be skipped
        self.assertEqual(
            self.orch._infer_role_from_brief("## 角色与目标\n负责排查解码性能瓶颈与内存泄漏。"),
            "负责排查解码性能瓶颈与内存泄漏",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief(
                "# 角色与目标\n你是 **链路诊断专家 (`link-diag`)**。背景说明如下。",
                alias="link-diag",
            ),
            "链路诊断专家",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("### **背景与目标**：\n【职责与范围】\n你负责梳理队列调度瓶颈。"),
            "梳理队列调度瓶颈",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("## Role & Goal\nInspect daemon reload lifecycle. More details follow."),
            "Inspect daemon reload lifecycle",
        )
        en_long = self.orch._infer_role_from_brief(
            "### 1. Background / Context and Responsibilities:\nAudit concurrency locks, state persistence, and recovery paths."
        )
        self.assertTrue(en_long.startswith("Audit concurrency locks"))
        self.assertLessEqual(len(en_long), 36)
        self.assertTrue(en_long.endswith("…"))
        self.assertEqual(
            self.orch._infer_role_from_brief("## 角色与目标：修复跨端状态同步。"),
            "修复跨端状态同步",
        )
        # Substantive lines starting with heading words (without colon) or version numbers must NOT be mangled
        self.assertEqual(
            self.orch._infer_role_from_brief("任务调度器锁粒度重构。"),
            "任务调度器锁粒度重构",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("Scope validation for admin routes."),
            "Scope validation for admin routes",
        )
        self.assertEqual(
            self.orch._infer_role_from_brief("2.0 版本升级兼容性检查。"),
            "2.0 版本升级兼容性检查",
        )
        # Underscores inside code/filenames remain readable
        self.assertEqual(
            self.orch._infer_role_from_brief("审查 `orch_test.py` 并发锁边界。"),
            "审查 orch_test.py 并发锁边界",
        )

        async def run():
            rt = MockRuntime()
            lead_sk = self.orch.session_key("test-host", "Antigravity", "legacy-lead")
            w1_sk = self.orch.session_key("test-host", "Codex", "legacy-w1")
            w2_sk = self.orch.session_key("test-host", "Codex", "legacy-w2")
            w3_sk = self.orch.session_key("test-host", "Codex", "legacy-w3")
            l2_sk = self.orch.session_key("test-host", "Codex", "legacy-l2")

            legacy_state = {
                "version": 1,
                "webhooks": [],
                "teams": {
                    "team-legacy": {
                        "id": "team-legacy",
                        "title": "Legacy Team",
                        "host": "test-host",
                        "status": "active",
                        "workerMode": "auto",
                        "rootKey": lead_sk,
                        "maxDepth": 2,
                        "maxNodes": 16,
                        "maxTurns": 20,
                        "usedTurns": 3,
                        "createdAt": 1000,
                        "updatedAt": 2000,
                        "nodes": [
                            {
                                "sessionKey": lead_sk,
                                "host": "test-host",
                                "agent": "Antigravity",
                                "sessionId": "legacy-lead",
                                "alias": "Lead",
                                "parentKey": None,
                                "depth": 0,
                                "project": "/tmp/repo",
                                "allowSubspawn": True,
                                "token": "tok-legacy-lead",
                                "addedAt": 1000,
                            },
                            {
                                # Missing "role" key entirely (typical legacy state.json)
                                "sessionKey": w1_sk,
                                "host": "test-host",
                                "agent": "Codex",
                                "sessionId": "legacy-w1",
                                "alias": "legacy-w1",
                                "parentKey": lead_sk,
                                "depth": 1,
                                "project": "/tmp/repo",
                                "allowSubspawn": True,
                                "token": "tok-legacy-w1",
                                "addedAt": 1001,
                            },
                            {
                                # Explicit role: None (also treated as unset legacy)
                                "sessionKey": w2_sk,
                                "host": "test-host",
                                "agent": "Codex",
                                "sessionId": "legacy-w2",
                                "alias": "legacy-w2",
                                "role": None,
                                "parentKey": lead_sk,
                                "depth": 1,
                                "project": "/tmp/repo",
                                "allowSubspawn": False,
                                "token": "tok-legacy-w2",
                                "addedAt": 1002,
                            },
                            {
                                # No downward dispatches left (trimmed) -> should remain None/omitted for UI title fallback
                                "sessionKey": w3_sk,
                                "host": "test-host",
                                "agent": "Codex",
                                "sessionId": "legacy-w3",
                                "alias": "legacy-w3",
                                "parentKey": lead_sk,
                                "depth": 1,
                                "project": "/tmp/repo",
                                "allowSubspawn": False,
                                "token": "tok-legacy-w3",
                                "addedAt": 1003,
                            },
                        ],
                        "dispatches": [
                            # Upward dispatch targeting w1 from an L2 sub-agent MUST be ignored
                            {
                                "id": "d-up",
                                "direction": "upward",
                                "fromAlias": "sub",
                                "fromKey": l2_sk,
                                "toAlias": "legacy-w1",
                                "toKey": w1_sk,
                                "turn": 1,
                                "text": "子代理上报进度，不应覆盖上级职责",
                                "status": "delivered",
                                "startedAt": 1050,
                            },
                            # Later downward dispatch for w1 (inserted first to verify chronological sort!)
                            {
                                "id": "d-w1-late",
                                "direction": "downward",
                                "fromAlias": "Lead",
                                "fromKey": lead_sk,
                                "toAlias": "legacy-w1",
                                "toKey": w1_sk,
                                "turn": 2,
                                "text": "请顺手更新变更日志",
                                "status": "completed",
                                "startedAt": 2000,
                            },
                            # Earlier downward dispatch for w1 -> MUST win!
                            {
                                "id": "d-w1-early",
                                "fromAlias": "Lead",
                                "fromKey": lead_sk,
                                "toAlias": "legacy-w1",
                                "toKey": w1_sk,
                                "turn": 1,
                                "text": "[OneCode Team · From「Lead」· 第 1 轮]\n你的职责: 请负责排查音频断连根因。\n补充上下文",
                                "status": "completed",
                                "startedAt": 1100,
                            },
                            # Unusable first dispatch for w2 (only code fence), followed by usable dispatch
                            {
                                "id": "d-w2-empty",
                                "fromAlias": "Lead",
                                "fromKey": lead_sk,
                                "toAlias": "legacy-w2",
                                "toKey": w2_sk,
                                "turn": 1,
                                "text": "```\njust code\n```",
                                "status": "completed",
                                "startedAt": 1200,
                            },
                            {
                                "id": "d-w2-usable",
                                "fromAlias": "Lead",
                                "fromKey": lead_sk,
                                "toAlias": "legacy-w2",
                                "toKey": w2_sk,
                                "turn": 2,
                                "text": "## 任务目标\n请你编写核心单测；覆盖并发边界。",
                                "status": "completed",
                                "startedAt": 1300,
                            },
                        ],
                    }
                },
            }

            eng = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state=legacy_state)
            raw_team = eng.state["teams"]["team-legacy"]
            raw_w1 = next(n for n in raw_team["nodes"] if n["alias"] == "legacy-w1")
            raw_w2 = next(n for n in raw_team["nodes"] if n["alias"] == "legacy-w2")

            app = self.orch.build_web_app(eng, "adm")
            async with TestClient(TestServer(app)) as client:
                # 2. POST /admin/list returns inferred roles without mutating raw state.json nodes
                r_list = await client.post("/admin/list", headers={"Authorization": "Bearer adm"}, json={})
                self.assertEqual(r_list.status, 200)
                teams_pub = (await r_list.json())["teams"]
                pub_nodes = {n["alias"]: n for n in teams_pub[0]["nodes"]}
                self.assertNotIn("role", pub_nodes["Lead"])
                self.assertEqual(pub_nodes["legacy-w1"]["role"], "排查音频断连根因")
                self.assertEqual(pub_nodes["legacy-w2"]["role"], "编写核心单测")
                self.assertNotIn("role", pub_nodes["legacy-w3"])
                self.assertIsNone(pub_nodes["legacy-w3"].get("role"))
                # Raw state was not mutated by read-only sanitization
                self.assertNotIn("role", raw_w1)
                self.assertIsNone(raw_w2.get("role"))

                # 3. node_list (Lead & Worker) returns inferred roles
                lead_nl = await eng.node_list("tok-legacy-lead")
                nl_roles = {c["alias"]: c["role"] for c in lead_nl["children"]}
                self.assertEqual(nl_roles["legacy-w1"], "排查音频断连根因")
                self.assertEqual(nl_roles["legacy-w2"], "编写核心单测")
                self.assertEqual(nl_roles["legacy-w3"], "")
                w1_nl = await eng.node_list("tok-legacy-w1")
                self.assertEqual(w1_nl["yourRole"], "排查音频断连根因")

                # 4. Explicit clear via /admin/updateMember sets role="" and prevents re-inference
                r_clr1 = await client.post(
                    "/admin/updateMember",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": "team-legacy", "sessionKey": w1_sk, "role": ""},
                )
                self.assertEqual(r_clr1.status, 200)
                j_clr1 = await r_clr1.json()
                self.assertTrue(j_clr1["ok"])
                self.assertEqual(j_clr1["node"]["role"], "")
                self.assertEqual(raw_w1["role"], "")

                # 5. Explicit clear via /node/role sets role="" and prevents re-inference
                r_clr2 = await client.post(
                    "/node/role",
                    headers={"Authorization": "Bearer tok-legacy-lead"},
                    json={"alias": "legacy-w2", "role": "   "},
                )
                self.assertEqual(r_clr2.status, 200)
                j_clr2 = await r_clr2.json()
                self.assertTrue(j_clr2["ok"])
                self.assertEqual(j_clr2["role"], "")
                self.assertEqual(raw_w2["role"], "")

                # Verify subsequent /admin/list and node_list respect explicit "" and do NOT re-infer
                r_list2 = await client.post("/admin/list", headers={"Authorization": "Bearer adm"}, json={})
                pub_nodes2 = {n["alias"]: n for n in (await r_list2.json())["teams"][0]["nodes"]}
                self.assertIn("role", pub_nodes2["legacy-w1"])
                self.assertEqual(pub_nodes2["legacy-w1"]["role"], "")
                self.assertIn("role", pub_nodes2["legacy-w2"])
                self.assertEqual(pub_nodes2["legacy-w2"]["role"], "")
                self.assertNotIn("role", pub_nodes2["legacy-w3"])

                lead_nl2 = await eng.node_list("tok-legacy-lead")
                nl_roles2 = {c["alias"]: c["role"] for c in lead_nl2["children"]}
                self.assertEqual(nl_roles2["legacy-w1"], "")
                self.assertEqual(nl_roles2["legacy-w2"], "")

                # Verify persisted to disk and survives engine reload
                reloaded_eng = self.orch.TeamEngine(
                    rt, "http://127.0.0.1:18477", host_label="test-host", state=self.orch.load_state()
                )
                reloaded_nodes = {n["alias"]: n for n in reloaded_eng.list_teams()[0]["nodes"]}
                self.assertEqual(reloaded_nodes["legacy-w1"]["role"], "")
                self.assertEqual(reloaded_nodes["legacy-w2"]["role"], "")
                self.assertNotIn("role", reloaded_nodes["legacy-w3"])

        asyncio.run(run())

    def test_extend_turns_unlimited_active_exhausted_idempotent_and_compat(self):
        """/admin/extend with unlimitedTurns=True converts finite/exhausted teams to unlimited (maxTurns=None), is idempotent, and preserves delta/extendNodes compat."""
        from unittest.mock import patch
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(
                rt,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            # Team 1: active finite-turns team -> switch to unlimitedTurns=True (without delta)
            t_active = await eng.create_team({
                "title": "Active Finite Team",
                "host": "test-host",
                "workerMode": "manual",
                "maxTurns": 2,
                "maxDepth": 2,
                "maxNodes": 8,
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w1", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw_active = eng.state["teams"][t_active["id"]]
            lead_tok1 = raw_active["nodes"][0]["token"]
            w1_tok = raw_active["nodes"][1]["token"]
            # Spawn L2 sub-agent to verify maxSubagentTurns also transitions to None
            sp_sub = await eng.node_spawn(w1_tok, {"alias": "sub1", "agent": "Codex", "wait": False})
            self.assertTrue(sp_sub["ok"])
            self.assertEqual(sp_sub["maxSubagentTurns"], 20)

            # Team 2: exhausted finite-turns team (usedTurns == maxTurns, subagentTurns == maxSubagentTurns, status="exhausted")
            t_exh = await eng.create_team({
                "title": "Exhausted Finite Team",
                "host": "test-host",
                "workerMode": "manual",
                "maxTurns": 1,
                "maxDepth": 2,
                "maxNodes": 8,
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w2", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw_exh = eng.state["teams"][t_exh["id"]]
            lead_tok2 = raw_exh["nodes"][0]["token"]
            w2_tok = raw_exh["nodes"][1]["token"]
            sp_sub2 = await eng.node_spawn(w2_tok, {"alias": "sub2", "agent": "Codex", "wait": False})
            self.assertTrue(sp_sub2["ok"])

            # Exhaust Team 2 Lead turn budget
            r_ok = await eng.node_send(lead_tok2, {"alias": "w2", "text": "turn 1", "wait": False})
            self.assertTrue(r_ok["ok"])
            r_blocked = await eng.node_send(lead_tok2, {"alias": "w2", "text": "turn 2 blocked", "wait": False})
            self.assertFalse(r_blocked["ok"])
            self.assertEqual(r_blocked["error"], "budget_exceeded")
            # Exhaust Team 2 Sub-agent turn budget too and mark status="exhausted" with stale markers
            raw_exh["subagentTurns"] = 20
            sub_blocked = await eng.node_send(w2_tok, {"alias": "sub2", "text": "sub blocked", "wait": False})
            self.assertFalse(sub_blocked["ok"])
            self.assertEqual(sub_blocked["error"], "subagent_turn_budget_exhausted")
            raw_exh["status"] = "exhausted"
            raw_exh["exhaustedReason"] = "budget_exceeded"
            raw_exh["budgetExceeded"] = True
            raw_exh["upwardQueue"].append({
                "id": "uq-exh-1",
                "dispatchId": "d-exh-1",
                "fromKey": raw_exh["nodes"][1]["sessionKey"],
                "fromAlias": "w2",
                "toKey": raw_exh["nodes"][0]["sessionKey"],
                "toAlias": "Lead",
                "text": "queued while exhausted",
                "priority": "normal",
                "retries": 0,
                "nextRetryAt": 0,
                "createdAt": self.orch.now_ms(),
            })

            # Team 3: compatibility checks (normal delta/+20, addTurns alias, delta<=0 rejection, extendNodes)
            t_compat = await eng.create_team({
                "title": "Compat Finite Team",
                "host": "test-host",
                "workerMode": "manual",
                "maxTurns": 5,
                "maxDepth": 2,
                "maxNodes": 8,
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w3", "agent": "Codex", "project": "/tmp/repo"}],
            })

            app = self.orch.build_web_app(eng, "adm")
            async with TestClient(TestServer(app)) as client:
                # 1. Active finite team -> unlimitedTurns: True (alone, no delta required)
                r1 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_active["id"], "unlimitedTurns": True},
                )
                self.assertEqual(r1.status, 200)
                j1 = await r1.json()
                self.assertIsNone(j1["maxTurns"])
                self.assertEqual(j1["status"], "active")
                self.assertIsNone(self.orch.load_state()["teams"][t_active["id"]]["maxTurns"])

                nl1 = await eng.node_list(lead_tok1)
                self.assertIsNone(nl1["maxTurns"])
                self.assertIsNone(nl1["remainingTurns"])
                self.assertIsNone(nl1["maxSubagentTurns"])

                # Dispatch beyond old limit (2 turns) succeeds cleanly
                for i in range(4):
                    s_res = await eng.node_send(lead_tok1, {"alias": "w1", "text": f"unlim turn {i}", "wait": False})
                    self.assertTrue(s_res["ok"], s_res)
                    self.assertIsNone(s_res["remainingTurns"])
                self.assertEqual(raw_active["usedTurns"], 4)

                # 2. Exhausted team -> unlimitedTurns: True (even with delta also passed, unlimitedTurns wins)
                eng._upward_drain_event.clear()
                r2 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_exh["id"], "unlimitedTurns": True, "delta": 20, "addTurns": 10},
                )
                self.assertEqual(r2.status, 200)
                j2 = await r2.json()
                self.assertIsNone(j2["maxTurns"])
                self.assertEqual(j2["status"], "active")
                self.assertNotIn("exhaustedReason", raw_exh)
                self.assertNotIn("budgetExceeded", raw_exh)
                self.assertTrue(eng._upward_drain_event.is_set())
                self.assertIsNone(self.orch.load_state()["teams"][t_exh["id"]]["maxTurns"])
                self.assertEqual(self.orch.load_state()["teams"][t_exh["id"]]["status"], "active")

                # Both Lead and Sub-agent dispatches are immediately unblocked
                lead_after = await eng.node_send(lead_tok2, {"alias": "w2", "text": "after unlim", "wait": False})
                self.assertTrue(lead_after["ok"], lead_after)
                self.assertIsNone(lead_after["remainingTurns"])
                sub_after = await eng.node_send(w2_tok, {"alias": "sub2", "text": "sub after unlim", "wait": False})
                self.assertTrue(sub_after["ok"], sub_after)
                self.assertIsNone(sub_after["maxSubagentTurns"])

                # 3. Idempotent call on already-unlimited team (via HTTP and via admin_cli_call)
                r3 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_exh["id"], "unlimitedTurns": True},
                )
                self.assertEqual(r3.status, 200)
                j3 = await r3.json()
                self.assertIsNone(j3["maxTurns"])
                self.assertEqual(j3["status"], "active")

                base_url = str(client.make_url("")).rstrip("/")
                fake_info = {"pid": os.getpid(), "port": 1, "url": base_url, "adminToken": "adm", "host": "test-host"}
                loop = asyncio.get_running_loop()
                with patch.object(self.orch, "ensure_daemon_running", return_value=fake_info):
                    cli_res = await loop.run_in_executor(
                        None,
                        self.orch.admin_cli_call,
                        "extend",
                        {"teamId": t_exh["id"], "unlimitedTurns": True},
                        "test-host",
                        0,
                    )
                self.assertIsNone(cli_res["maxTurns"])
                self.assertEqual(cli_res["status"], "active")

                # 4. Backwards compatibility: delta / addTurns / default +20 / delta<=0 validation / extendNodes
                r_c1 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_compat["id"], "delta": 10},
                )
                self.assertEqual(r_c1.status, 200)
                self.assertEqual((await r_c1.json())["maxTurns"], 15)

                r_c2 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_compat["id"], "addTurns": 5},
                )
                self.assertEqual(r_c2.status, 200)
                self.assertEqual((await r_c2.json())["maxTurns"], 20)

                r_c3 = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_compat["id"]},
                )
                self.assertEqual(r_c3.status, 200)
                self.assertEqual((await r_c3.json())["maxTurns"], 40)

                r_bad = await client.post(
                    "/admin/extend",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_compat["id"], "delta": 0},
                )
                self.assertEqual(r_bad.status, 400)

                r_nodes = await client.post(
                    "/admin/extendNodes",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_compat["id"], "delta": 4},
                )
                self.assertEqual(r_nodes.status, 200)
                self.assertEqual((await r_nodes.json())["maxNodes"], 12)

        asyncio.run(run())

    def test_update_config_allowed_agents_unlimited_nodes_strict_spawn_and_add_member_precheck(self):
        """/admin/updateConfig updates allowedAgents/workerModelDefaults/maxNodes(None|2..256)/maxDepth; spawn rejects disallowed agents; unlimited nodes & add_member precheck work cleanly."""
        from unittest.mock import patch
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(
                rt,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            team = await eng.create_team({
                "title": "Dynamic Config Team",
                "host": "test-host",
                "workerMode": "auto",
                "allowedAgents": ["Antigravity"],
                "maxTurns": 20,
                "maxDepth": 2,
                "maxNodes": 3,
                "lead": {"agent": "Antigravity", "project": "/tmp/repo"},
                "task": "Initial task",
            })
            raw = eng.state["teams"][team["id"]]
            lead = raw["nodes"][0]
            lead_tok = lead["token"]

            # 1. Explicit disallowed agent MUST return agent_not_allowed (NO silent fallback, NO orphan create)
            creates_before = len([c for c in rt.calls if c.get("op") == "create"])
            sp_disallowed = await eng.node_spawn(lead_tok, {
                "alias": "bad-codex",
                "agent": "Codex",
                "wait": False,
            })
            self.assertFalse(sp_disallowed["ok"])
            self.assertEqual(sp_disallowed["error"], "agent_not_allowed")
            self.assertEqual(sp_disallowed["allowedAgents"], ["Antigravity"])
            self.assertEqual(len([c for c in rt.calls if c.get("op") == "create"]), creates_before)

            # Omitting agent still defaults to allowed[0] ("Antigravity")
            sp_default = await eng.node_spawn(lead_tok, {
                "alias": "agy-w1",
                "brief": "Initial Antigravity work",
                "wait": False,
            })
            self.assertTrue(sp_default["ok"], sp_default)
            self.assertEqual(sp_default["agent"], "Antigravity")

            app = self.orch.build_web_app(eng, "adm")
            async with TestClient(TestServer(app)) as client:
                # 2. updateConfig adds Codex + DeepSeek Harness (with dedup) & sets workerModelDefaults
                r_cfg1 = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={
                        "teamId": team["id"],
                        "allowedAgents": ["Antigravity", "Codex", "DeepSeek Harness", "Codex"],
                        "workerModelDefaults": {
                            "Codex": {"model": "gpt-5.4", "effort": "high", "serviceTier": "   "},
                            "DeepSeek Harness": {"model": "ds-r1"},
                        },
                    },
                )
                self.assertEqual(r_cfg1.status, 200)
                j_cfg1 = await r_cfg1.json()
                self.assertEqual(j_cfg1["allowedAgents"], ["Antigravity", "Codex", "DeepSeek Harness"])
                self.assertEqual(
                    j_cfg1["workerModelDefaults"],
                    {
                        "Codex": {"model": "gpt-5.4", "effort": "high"},
                        "DeepSeek Harness": {"model": "ds-r1"},
                    },
                )
                self.assertEqual(j_cfg1["maxNodes"], 3)

                # node_list immediately surfaces updated allowedAgents
                nl = await eng.node_list(lead_tok)
                self.assertEqual(nl["allowedAgents"], ["Antigravity", "Codex", "DeepSeek Harness"])
                self.assertEqual(nl["maxNodes"], 3)
                self.assertEqual(nl["remainingNodes"], 1)

                # Follow-up send to briefed worker includes full updated allowedAgents list in 1-line reminder
                await eng.node_send(lead_tok, {"alias": "agy-w1", "text": "Phase 2 check", "wait": False})
                follow_txt = [c for c in rt.calls if c.get("op") == "send"][-1]["text"]
                self.assertIn("可用 Agent: Antigravity, Codex, DeepSeek Harness", follow_txt)

                # Spawn Codex now succeeds and applies workerModelDefaults["Codex"]
                sp_codex = await eng.node_spawn(lead_tok, {
                    "alias": "codex-w1",
                    "agent": "Codex",
                    "brief": "Implement backend patch",
                    "wait": False,
                })
                self.assertTrue(sp_codex["ok"], sp_codex)
                self.assertEqual(sp_codex["agent"], "Codex")
                codex_create = [c for c in rt.calls if c.get("op") == "create" and c.get("agent") == "Codex"][-1]
                self.assertEqual(codex_create["options"]["model"], "gpt-5.4")
                self.assertEqual(codex_create["options"]["effort"], "high")
                self.assertNotIn("serviceTier", codex_create["options"])

                # 3. Now at maxNodes=3 (3/3 full): _add_member_inner MUST reject BEFORE live_call("create") (no orphan!)
                self.assertEqual(len(raw["nodes"]), 3)
                creates_before_full = len([c for c in rt.calls if c.get("op") == "create"])
                r_full = await client.post(
                    "/admin/addMember",
                    headers={"Authorization": "Bearer adm"},
                    json={
                        "teamId": team["id"],
                        "parentKey": lead["sessionKey"],
                        "member": {"alias": "overflow-w", "agent": "Codex", "project": "/tmp/repo"},
                    },
                )
                self.assertEqual(r_full.status, 400)
                self.assertEqual(len([c for c in rt.calls if c.get("op") == "create"]), creates_before_full)

                # 4. updateConfig(unlimitedNodes=True) -> maxNodes=None, zero NoneType crashes across all paths
                r_unlim = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "unlimitedNodes": True},
                )
                self.assertEqual(r_unlim.status, 200)
                j_unlim = await r_unlim.json()
                self.assertIsNone(j_unlim["maxNodes"])
                self.assertIsNone(self.orch.load_state()["teams"][team["id"]]["maxNodes"])

                nl_unlim = await eng.node_list(lead_tok)
                self.assertIsNone(nl_unlim["maxNodes"])
                self.assertIsNone(nl_unlim["remainingNodes"])
                self.assertTrue(nl_unlim["canSpawn"])

                # Briefing and follow-up reminder render "无上限" cleanly without None arithmetic crash
                brief_unlim = self.orch.build_agent_briefing(raw, lead, str(self.orch.CLI_PATH), lead["tokenFile"])
                self.assertIn("无上限", brief_unlim)
                agy_node = next(n for n in raw["nodes"] if n["alias"] == "agy-w1")
                rem_unlim = self.orch.build_worker_subspawn_reminder(
                    raw, agy_node, str(self.orch.CLI_PATH), agy_node["tokenFile"]
                )
                self.assertIn("remainingNodes=无上限", rem_unlim)
                self.assertIn("可用 Agent: Antigravity, Codex, DeepSeek Harness", rem_unlim)

                # extendNodes on unlimited team stays None (idempotent, no crash)
                r_ext_unlim = await client.post(
                    "/admin/extendNodes",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "delta": 8},
                )
                self.assertEqual(r_ext_unlim.status, 200)
                self.assertIsNone((await r_ext_unlim.json())["maxNodes"])

                # Spawning past the old maxNodes=3 succeeds cleanly (nodes 4 and 5)
                for idx in (4, 5):
                    sp_extra = await eng.node_spawn(lead_tok, {
                        "alias": f"extra-w{idx}",
                        "agent": "DeepSeek Harness",
                        "wait": False,
                    })
                    self.assertTrue(sp_extra["ok"], sp_extra)
                    self.assertIsNone(sp_extra["maxNodes"])
                    self.assertIsNone(sp_extra["remainingNodes"])
                self.assertEqual(len(raw["nodes"]), 5)

                # 5. Finite maxNodes clamping (min = current nodeCount=5, max = 256) + explicit maxNodes=None + maxDepth
                r_clamp_low = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "maxNodes": 2},
                )
                self.assertEqual(r_clamp_low.status, 200)
                self.assertEqual((await r_clamp_low.json())["maxNodes"], 5)

                r_clamp_high = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "maxNodes": 999},
                )
                self.assertEqual(r_clamp_high.status, 200)
                self.assertEqual((await r_clamp_high.json())["maxNodes"], 256)

                # extendNodes respects new 256 cap (not old 64)
                r_set_250 = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "maxNodes": 250},
                )
                self.assertEqual((await r_set_250.json())["maxNodes"], 250)
                r_ext_cap = await client.post(
                    "/admin/extendNodes",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "delta": 20},
                )
                self.assertEqual(r_ext_cap.status, 200)
                self.assertEqual((await r_ext_cap.json())["maxNodes"], 256)

                # Explicit maxNodes=None also switches to unlimited, and maxDepth updates allowSubspawn
                r_null = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": team["id"], "maxNodes": None, "maxDepth": 3},
                )
                self.assertEqual(r_null.status, 200)
                j_null = await r_null.json()
                self.assertIsNone(j_null["maxNodes"])
                self.assertEqual(j_null["maxDepth"], 3)

                # 6. Invalid inputs return HTTP 400 without mutating existing team config
                for bad_payload in (
                    {"teamId": team["id"], "allowedAgents": []},
                    {"teamId": team["id"], "allowedAgents": ["Codex", "FakeAgent"]},
                    {"teamId": team["id"], "maxNodes": True},
                    {"teamId": team["id"], "maxDepth": False},
                    {"teamId": team["id"], "workerModelDefaults": {"FakeAgent": {"model": "x"}}},
                ):
                    r_err = await client.post(
                        "/admin/updateConfig",
                        headers={"Authorization": "Bearer adm"},
                        json=bad_payload,
                    )
                    self.assertEqual(r_err.status, 400, bad_payload)
                self.assertEqual(raw["allowedAgents"], ["Antigravity", "Codex", "DeepSeek Harness"])
                self.assertIsNone(raw["maxNodes"])

                # 7. Verify updateConfig is in IDEMPOTENT_ADMIN_OPS and works via admin_cli_call
                self.assertIn("updateConfig", self.orch.IDEMPOTENT_ADMIN_OPS)
                base_url = str(client.make_url("")).rstrip("/")
                fake_info = {"pid": os.getpid(), "port": 1, "url": base_url, "adminToken": "adm", "host": "test-host"}
                loop = asyncio.get_running_loop()
                with patch.object(self.orch, "ensure_daemon_running", return_value=fake_info):
                    cli_cfg = await loop.run_in_executor(
                        None,
                        self.orch.admin_cli_call,
                        "updateConfig",
                        {"teamId": team["id"], "allowedAgents": ["Codex", "Antigravity"], "maxNodes": 128},
                        "test-host",
                        0,
                    )
                self.assertEqual(cli_cfg["allowedAgents"], ["Codex", "Antigravity"])
                self.assertEqual(cli_cfg["maxNodes"], 128)

                # 8. P1-1 regression: allowSubspawn=False team updating maxDepth MUST preserve Lead (depth=0) allowSubspawn=True while keeping Worker (depth=1) allowSubspawn=False
                t_nosub = await eng.create_team({
                    "title": "No-Subspawn Team",
                    "host": "test-host",
                    "workerMode": "manual",
                    "allowSubspawn": False,
                    "allowedAgents": ["Codex"],
                    "maxDepth": 1,
                    "maxNodes": 8,
                    "lead": {"agent": "Codex", "project": "/tmp/repo"},
                    "workers": [{"alias": "nosub-w1", "agent": "Codex", "project": "/tmp/repo"}],
                })
                raw_nosub = eng.state["teams"][t_nosub["id"]]
                nosub_lead = raw_nosub["nodes"][0]
                nosub_w1 = raw_nosub["nodes"][1]
                self.assertTrue(nosub_lead["allowSubspawn"])
                self.assertFalse(nosub_w1["allowSubspawn"])

                r_nosub_cfg = await client.post(
                    "/admin/updateConfig",
                    headers={"Authorization": "Bearer adm"},
                    json={"teamId": t_nosub["id"], "maxDepth": 2},
                )
                self.assertEqual(r_nosub_cfg.status, 200)
                j_nosub = await r_nosub_cfg.json()
                self.assertEqual(j_nosub["maxDepth"], 2)
                self.assertTrue(nosub_lead["allowSubspawn"])
                self.assertFalse(nosub_w1["allowSubspawn"])

                # Lead can still spawn a new Worker; Worker still cannot spawn a Sub-agent
                sp_nosub_ok = await eng.node_spawn(nosub_lead["token"], {
                    "alias": "nosub-w2",
                    "agent": "Codex",
                    "wait": False,
                })
                self.assertTrue(sp_nosub_ok["ok"], sp_nosub_ok)
                sp_nosub_w_denied = await eng.node_spawn(nosub_w1["token"], {
                    "alias": "nosub-sub",
                    "agent": "Codex",
                    "wait": False,
                })
                self.assertFalse(sp_nosub_w_denied["ok"])
                self.assertEqual(sp_nosub_w_denied["error"], "depth_limit")

        asyncio.run(run())

    def test_runtime_session_cleanup_coalescing_and_app_on_cleanup(self):
        """LocalRuntimeAdapter coalesces overlapping status RPCs, kills cancelled host.mjs subprocesses, and closes live aiohttp ClientSessions on app cleanup."""
        import types
        from unittest.mock import patch
        import aiohttp
        from aiohttp.test_utils import TestServer

        async def run():
            dispatch_calls = []
            gate = asyncio.Event()
            cancel_seen = asyncio.Event()
            fake_live = types.SimpleNamespace(_AGY_HTTP_SESSION=None, _DSH_SESSION=None)

            async def fake_dispatch(req, reuse_http=False):
                dispatch_calls.append((dict(req), reuse_http))
                if fake_live._AGY_HTTP_SESSION is None:
                    fake_live._AGY_HTTP_SESSION = aiohttp.ClientSession()
                if fake_live._DSH_SESSION is None:
                    fake_live._DSH_SESSION = aiohttp.ClientSession()
                if req.get("id") == "antigravity:coalesce":
                    await gate.wait()
                    return {"connected": True, "running": True, "id": req["id"]}
                if req.get("id") == "antigravity:cancel-me":
                    try:
                        await asyncio.sleep(10)
                    except asyncio.CancelledError:
                        cancel_seen.set()
                        raise
                return {"connected": True, "running": False}

            fake_live.dispatch = fake_dispatch

            adapter = self.orch.LocalRuntimeAdapter("test-host")
            adapter._live = fake_live

            # 1. Four overlapping status calls coalesce to ONE live.dispatch call; one cancelling does not break peers
            t1 = asyncio.create_task(adapter.live_call({"op": "status", "agent": "Antigravity", "id": "antigravity:coalesce"}))
            t2 = asyncio.create_task(adapter.live_call({"op": "status", "agent": "Antigravity", "id": "antigravity:coalesce"}))
            t3 = asyncio.create_task(adapter.live_call({"op": "status", "agent": "Antigravity", "id": "antigravity:coalesce"}))
            t4 = asyncio.create_task(adapter.live_call({"op": "status", "agent": "Antigravity", "id": "antigravity:coalesce"}))
            await asyncio.sleep(0.02)
            self.assertEqual(len(dispatch_calls), 1)
            self.assertTrue(dispatch_calls[0][1])

            t4.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await t4
            gate.set()
            r1, r2, r3 = await asyncio.gather(t1, t2, t3)
            self.assertTrue(r1["running"] and r2["running"] and r3["running"])
            self.assertIsNot(r1, r2)  # Independent dict copies
            self.assertEqual(len(dispatch_calls), 1)
            self.assertEqual(len(adapter._inflight_status), 0)

            # 2. Last waiter cancelling cancels the underlying RPC cleanly
            tc = asyncio.create_task(adapter.live_call({"op": "status", "agent": "Antigravity", "id": "antigravity:cancel-me"}))
            await asyncio.sleep(0.02)
            tc.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await tc
            self.assertTrue(cancel_seen.is_set())
            self.assertEqual(len(adapter._inflight_status), 0)

            # 3. Cancelled host_query kills and reaps child subprocess (no orphan/FD leak)
            class FakeHangingProc:
                def __init__(self):
                    self.returncode = None
                    self.killed = False
                    self.waited = False

                async def communicate(self):
                    await asyncio.sleep(10)
                    return b"{}", b""

                def kill(self):
                    self.killed = True
                    self.returncode = -9

                async def wait(self):
                    self.waited = True
                    return self.returncode

            fake_proc = FakeHangingProc()

            async def fake_exec(*_args, **_kwargs):
                return fake_proc

            with patch.object(self.orch.asyncio, "create_subprocess_exec", side_effect=fake_exec), \
                 patch.object(adapter, "_get_node_bin", return_value="/usr/bin/node"):
                hq = asyncio.create_task(adapter.host_query({"op": "history", "agent": "Codex", "id": "s1"}))
                await asyncio.sleep(0.02)
                hq.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await hq
            self.assertTrue(fake_proc.killed)
            self.assertTrue(fake_proc.waited)
            self.assertEqual(len(adapter._active_procs), 0)

            # 4. Web app cleanup hook closes BOTH live ClientSessions cleanly and resets globals to None
            agy_sess = fake_live._AGY_HTTP_SESSION
            dsh_sess = fake_live._DSH_SESSION
            self.assertIsNotNone(agy_sess)
            self.assertIsNotNone(dsh_sess)
            self.assertFalse(agy_sess.closed)
            self.assertFalse(dsh_sess.closed)

            eng = self.orch.TeamEngine(
                adapter,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            app = self.orch.build_web_app(eng, "adm")
            async with TestServer(app):
                pass
            self.assertTrue(agy_sess.closed)
            self.assertTrue(dsh_sess.closed)
            self.assertIsNone(fake_live._AGY_HTTP_SESSION)
            self.assertIsNone(fake_live._DSH_SESSION)

        asyncio.run(run())

    def test_wait_adaptive_polling_backoff_state_change_reset_and_immediate_completion(self):
        """--wait smoothly ramps poll interval from 1.5s to 3.0s across slices while stably running, resets on state change, and returns immediately on completion/question."""
        # 1. Pure formula checks
        self.assertEqual(self.orch._compute_wait_poll_interval(0), 1.5)
        self.assertEqual(self.orch._compute_wait_poll_interval(1), 1.75)
        self.assertEqual(self.orch._compute_wait_poll_interval(2), 2.0)
        self.assertEqual(self.orch._compute_wait_poll_interval(4), 2.5)
        self.assertEqual(self.orch._compute_wait_poll_interval(6), 3.0)
        self.assertEqual(self.orch._compute_wait_poll_interval(50), 3.0)
        self.assertEqual(self.orch._compute_wait_poll_interval(0, had_error=True, err_streak=1), 2.0)
        self.assertEqual(self.orch._compute_wait_poll_interval(0, had_error=True, err_streak=2), 2.5)
        self.assertEqual(self.orch._compute_wait_poll_interval(0, had_error=True, err_streak=10), 4.0)

        async def run():
            # Sequence of status responses across 2 consecutive /node/wait slices:
            # Slice 1: 7 stable running polls (turn=t1) -> 1.5, 1.75, 2.0, 2.25, 2.5, 2.75, 3.0
            # Slice 2: 1 unchanged poll (turn=t1 -> stays 3.0!), 1 state-changed poll (turn=t2 -> resets 1.5!), then completed -> immediate return!
            script = [
                # Slice 1: 7 sleeps (1.5 -> 3.0) + 1 final boundary poll at rem_s == 0
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t1"},
                # Slice 2: continues at 3.0s across slice boundary, resets to 1.5s when turn changes, then finishes immediately
                {"connected": True, "running": True, "turn": "t1"},
                {"connected": True, "running": True, "turn": "t2"},
                {"connected": True, "running": False, "turn": "t2"},
            ]
            poll_idx = {"i": 0}
            rt = MockRuntime()
            orig_live_call = rt.live_call

            async def scripted_live_call(req):
                if req.get("op") == "status":
                    idx = poll_idx["i"]
                    poll_idx["i"] += 1
                    return dict(script[min(idx, len(script) - 1)])
                return await orig_live_call(req)

            rt.live_call = scripted_live_call
            eng = self.orch.TeamEngine(
                rt,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            team = await eng.create_team({
                "title": "Adaptive Wait Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w-adapt", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw = eng.state["teams"][team["id"]]
            lead_tok = raw["nodes"][0]["token"]
            w_node = raw["nodes"][1]
            rt.reply_map[w_node["sessionId"]] = "ADAPTIVE_DONE_REPLY"

            send_res = await eng.node_send(lead_tok, {"alias": "w-adapt", "text": "long task", "wait": False})
            poll_idx["i"] = 0  # Reset after _node_send_submit's pre-send status probe
            did = send_res["dispatchId"]
            d_rec = next(d for d in raw["dispatches"] if d["id"] == did)
            # Bypass initial 1.2s startup wait by aging startedAt slightly
            d_rec["startedAt"] = self.orch.now_ms() - 2000

            # Virtual monotonic clock so we test exact sleep durations instantaneously (zero wall-clock delay!)
            fake_clock = {"t": 1000.0}
            recorded_sleeps = []

            async def fake_sleep_or_drain(seconds):
                recorded_sleeps.append(round(float(seconds), 4))
                fake_clock["t"] += float(seconds)
                return False

            from unittest.mock import patch
            with patch.object(eng, "_sleep_or_drain", side_effect=fake_sleep_or_drain), \
                 patch.object(self.orch.time, "monotonic", side_effect=lambda: fake_clock["t"]):
                # Slice 1: budget = 15.75s = 1.5 + 1.75 + 2.0 + 2.25 + 2.5 + 2.75 + 3.0 -> 7 polls!
                res1 = await eng.node_wait(lead_tok, {"dispatchId": did, "sliceTimeout": 15.75})
                self.assertEqual(res1["status"], "running")
                self.assertEqual(recorded_sleeps, [1.5, 1.75, 2.0, 2.25, 2.5, 2.75, 3.0])
                self.assertIn(did, eng._wait_poll_state)

                # Slice 2: continues at 3.0s across slice boundary, resets to 1.5s when turn changes to t2, then finishes immediately!
                recorded_sleeps.clear()
                res2 = await eng.node_wait(lead_tok, {"dispatchId": did, "sliceTimeout": 20.0})
                self.assertEqual(res2["status"], "completed")
                self.assertEqual(res2["replyText"], "ADAPTIVE_DONE_REPLY")
                self.assertEqual(recorded_sleeps, [3.0, 1.5])
                self.assertNotIn(did, eng._wait_poll_state)
                self.assertNotIn(did, eng._active_wait_counts)

        asyncio.run(run())

    def test_persist_dedup_and_stale_dispatch_reconciliation_on_completed_paused_and_old_teams(self):
        """_persist skips identical writes; node_done/pause/reconcile_stale_state clean residual active dispatches and expired dedup without touching fresh or actively awaited ones."""
        async def run():
            rt = MockRuntime()
            eng = self.orch.TeamEngine(
                rt,
                "http://127.0.0.1:18477",
                host_label="test-host",
                state={"version": 1, "webhooks": [], "teams": {}},
            )
            team = await eng.create_team({
                "title": "Persist & Cleanup Team",
                "host": "test-host",
                "workerMode": "manual",
                "lead": {"agent": "Codex", "project": "/tmp/repo"},
                "workers": [{"alias": "w-clean", "agent": "Codex", "project": "/tmp/repo"}],
            })
            raw = eng.state["teams"][team["id"]]
            lead_tok = raw["nodes"][0]["token"]
            w_tok = raw["nodes"][1]["token"]

            # 1. Identical _persist() call is a zero-write no-op; state.json is compact valid JSON
            writes_after_create = eng._persist_writes
            self.assertGreater(writes_after_create, 0)
            self.assertFalse(eng._persist())
            self.assertEqual(eng._persist_writes, writes_after_create)
            raw_disk = self.orch.STATE_FILE.read_text(encoding="utf-8")
            self.assertNotIn("\n  ", raw_disk)

            # 2. Fire-and-forget running dispatch settled on node_done()
            s1 = await eng.node_send(lead_tok, {"alias": "w-clean", "text": "bg task", "wait": False})
            self.assertTrue(s1["ok"])
            d1 = next(d for d in raw["dispatches"] if d["id"] == s1["dispatchId"])
            self.assertEqual(d1["status"], "running")
            await eng.node_done(lead_tok, {"summary": "All done"})
            self.assertEqual(raw["status"], "completed")
            self.assertEqual(d1["status"], "completed")
            self.assertTrue(d1.get("finishedAt"))
            self.assertFalse(self.orch._has_active_dispatches(eng.state))

            # 3. pause_team settles running downward dispatch to 'paused' while preserving queued upward dispatch
            await eng.resume_team(team["id"])
            s2 = await eng.node_send(lead_tok, {"alias": "w-clean", "text": "paused task", "wait": False})
            d2 = next(d for d in raw["dispatches"] if d["id"] == s2["dispatchId"])
            rt.running_map[raw["nodes"][0]["sessionId"]] = True
            up_q = await eng.node_send(w_tok, {"alias": "Lead", "text": "queued report before pause"})
            self.assertEqual(up_q["status"], "queued")
            await eng.pause_team(team["id"])
            self.assertEqual(d2["status"], "paused")
            dq = next(d for d in raw["dispatches"] if d["id"] == up_q["dispatchId"])
            self.assertEqual(dq["status"], "queued")
            self.assertEqual(len(raw["upwardQueue"]), 1)

            # 4. reconcile_stale_state cleans legacy completed residual running dispatches, expired dedup, and >24h orphan dispatches
            now_t = self.orch.now_ms()
            old_ts = now_t - (self.orch.STALE_ACTIVE_DISPATCH_MS + 60_000)
            legacy_state = {
                "version": 1,
                "webhooks": [],
                "teams": {
                    "t-done": {
                        "id": "t-done",
                        "title": "Done Team",
                        "status": "completed",
                        "nodes": [],
                        "dispatches": [
                            {"id": "d-done-linger", "status": "running", "startedAt": now_t - 5000},
                        ],
                        "requestDedup": {
                            "expired-req": {"status": "committed", "createdAt": old_ts},
                        },
                    },
                    "t-active": {
                        "id": "t-active",
                        "title": "Active Team",
                        "status": "active",
                        "nodes": [],
                        "dispatches": [
                            {"id": "d-orphan-old", "status": "running", "startedAt": old_ts},
                            {"id": "d-awaited-old", "status": "running", "startedAt": old_ts},
                            {"id": "d-fresh", "status": "running", "startedAt": now_t - 60_000},
                        ],
                        "requestDedup": {},
                    },
                },
            }
            eng2 = self.orch.TeamEngine(rt, "http://127.0.0.1:18477", host_label="test-host", state=legacy_state)
            eng2._active_wait_counts["d-awaited-old"] = 1
            changed = eng2.reconcile_stale_state(now_ts=now_t)
            self.assertTrue(changed)
            self.assertEqual(legacy_state["teams"]["t-done"]["dispatches"][0]["status"], "completed")
            self.assertEqual(legacy_state["teams"]["t-done"]["requestDedup"], {})
            by_id = {d["id"]: d for d in legacy_state["teams"]["t-active"]["dispatches"]}
            self.assertEqual(by_id["d-orphan-old"]["status"], "timeout")
            self.assertEqual(by_id["d-awaited-old"]["status"], "running")  # Actively awaited -> protected!
            self.assertEqual(by_id["d-fresh"]["status"], "running")        # Fresh <24h -> protected!
            self.assertTrue(self.orch._has_active_dispatches(legacy_state, now_ts=now_t))

            # Completed team residual running dispatch alone does NOT trigger _has_active_dispatches
            only_done_state = {
                "teams": {
                    "t-done": {"id": "t-done", "status": "completed", "dispatches": [{"id": "x", "status": "running"}]},
                    "t-stale": {"id": "t-stale", "status": "active", "dispatches": [{"id": "y", "status": "running", "startedAt": old_ts}]},
                }
            }
            self.assertFalse(self.orch._has_active_dispatches(only_done_state, now_ts=now_t))

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
