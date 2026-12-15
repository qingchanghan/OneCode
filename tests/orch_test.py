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


if __name__ == "__main__":
    unittest.main()
