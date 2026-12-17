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


if __name__ == "__main__":
    unittest.main()
