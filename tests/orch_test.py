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
            idx_task = t1.index("LONG_TASK_MARKER")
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
            self.assertLess(init_text.index("## 本轮任务"), init_text.index("MIDTURN_SPAWN"))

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


if __name__ == "__main__":
    unittest.main()
