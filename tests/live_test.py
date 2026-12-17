import asyncio
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Sources/HarnessDesk/Resources"))
import live


class CodexConnectionTest(unittest.TestCase):
    def test_missing_and_stale_control_socket_allow_history_but_never_accept_a_turn(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory, patch.dict(os.environ, CODEX_HOME=directory), \
                patch.object(live, "installed_mac_codex", return_value=None):
            control = Path(directory) / "app-server-control"
            control.mkdir()
            path = control / "app-server-control.sock"
            for stale in (False, True):
                if stale:
                    with socket.socket(socket.AF_UNIX) as abandoned:
                        abandoned.bind(str(path))
                request = {"op":"status","agent":"Codex","id":"test"}
                status = asyncio.run(live.dispatch(request))
                self.assertFalse(status["connected"])
                self.assertIn("未开放实时连接", status["detail"])
                with self.assertRaises(live.NativeError):
                    asyncio.run(live.dispatch(dict(request, op="send", text="hello")))

    def test_create_validates_project_on_target_and_receives_an_id(self):
        from unittest.mock import AsyncMock
        with tempfile.TemporaryDirectory() as project:
            request = {"op":"create","agent":"Codex","project":project,"localDesktop":True}
            with patch.object(live, "stdio_codex", new_callable=AsyncMock, return_value={"id":"confirmed"}) as create:
                response = asyncio.run(live.dispatch(dict(request)))
                self.assertEqual(response, {"id":"confirmed","project":str(Path(project).resolve())})
                with self.assertRaises(live.NativeError):
                    asyncio.run(live.dispatch(dict(request, project=project+"/missing")))
                self.assertEqual(create.await_count, 1)

    def test_new_codex_thread_preserves_allocated_id_after_rename_error(self):
        calls = []
        async def rpc(method, params):
            calls.append(method)
            if method == "thread/start": return {"thread":{"id":"new-id"}}
            raise live.NativeError("unavailable")
        self.assertEqual(asyncio.run(live.new_codex_thread(rpc, "/repo")), {"id":"new-id"})
        self.assertEqual(calls, ["thread/start","thread/name/set"])

    def test_materialize_uploaded_files_writes_to_host_and_formats_reference(self):
        import base64
        with tempfile.TemporaryDirectory() as td, patch.object(live, "_uploads_dir", return_value=Path(td)):
            payload = b"print('hello onecode')\n"
            req = {
                "op": "send",
                "agent": "Codex",
                "id": "t1",
                "text": "请帮我分析这个脚本",
                "files": [{
                    "name": "demo script.py",
                    "mediaType": "text/x-python",
                    "data": base64.b64encode(payload).decode("ascii"),
                }],
            }
            written = live.materialize_uploaded_files(req)
            self.assertEqual(len(written), 1)
            dest = Path(written[0]["path"])
            self.assertTrue(dest.is_file())
            self.assertEqual(dest.read_bytes(), payload)
            self.assertIn("[OneCode 附件] demo script.py (23 B) -> ", req["text"])
            self.assertIn(str(dest), req["text"])

            # Empty text + file only should produce valid default prompt text
            req2 = {"op": "send", "text": "", "files": req["files"]}
            live.materialize_uploaded_files(req2)
            self.assertTrue(req2["text"].startswith("请查看以下上传的附件：\n[OneCode 附件]"))


class AntigravityQuotaTest(unittest.TestCase):
    def _mock_rpc_client(self, handlers):
        async def rpc(method, body=None, timeout=15):
            fn = handlers.get(method)
            if fn is None:
                raise live.NativeError(f"unexpected rpc {method}")
            if isinstance(fn, Exception):
                raise fn
            return fn(body) if callable(fn) else fn

        async def _client(reuse_http=False):
            return rpc, None, False

        return _client

    def test_retrieve_user_quota_summary_dual_groups_sorting_and_precision(self):
        summary_resp = {
            "response": {
                "description": "Quota resets on a rolling schedule",
                "groups": [
                    {
                        "displayName": "Gemini Models",
                        "description": "Applies to Gemini models",
                        "buckets": [
                            {
                                "bucketId": "gemini-weekly",
                                "displayName": "Weekly",
                                "window": "weekly",
                                "remainingFraction": 0.7615,
                                "resetTime": "2026-12-24T00:00:00Z",
                            },
                            {
                                "bucketId": "gemini-5h",
                                "displayName": "5-hour",
                                "window": "5h",
                                "remainingFraction": 0.5,
                                "resetTime": "2026-12-17T12:00:00Z",
                            },
                        ],
                    },
                    {
                        "displayName": "Claude and GPT models",
                        "description": "Applies to Claude and GPT models",
                        "buckets": [
                            {
                                "bucketId": "3p-weekly",
                                "displayName": "Weekly",
                                "window": "weekly",
                                "remainingFraction": 0.8234,
                                "resetTime": "2026-12-23T00:00:00Z",
                            },
                            {
                                "bucketId": "3p-5h",
                                "displayName": "5-hour",
                                "window": "5h",
                                "remainingFraction": 1.0,
                            },
                        ],
                    },
                ],
            }
        }
        status_resp = {
            "userStatus": {
                "userTier": {"name": "Google AI Ultra"},
                "cascadeModelConfigData": {"clientModelConfigs": []},
            }
        }
        client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": summary_resp,
            "GetUserStatus": status_resp,
        })
        with patch.object(live, "_agy_rpc_client", side_effect=client):
            res = asyncio.run(live._collect_antigravity_quota())

        self.assertIsNotNone(res)
        self.assertEqual(res["agent"], "Antigravity")
        self.assertEqual(res["plan"], "AI Ultra")
        self.assertEqual(res["status"], "ok")
        self.assertNotIn("note", res)

        ws = res["windows"]
        self.assertEqual(len(ws), 4)

        # Gemini: 5h sorted before weekly
        self.assertEqual(ws[0]["label"], "Gemini · 5 小时")
        self.assertEqual(ws[0]["group"], "Gemini")
        self.assertEqual(ws[0]["groupDetail"], "Applies to Gemini models")
        self.assertIsNone(ws[0]["detail"])
        self.assertEqual(ws[0]["windowDurationMins"], 300)
        self.assertEqual(ws[0]["remainingPercent"], 50.0)
        self.assertEqual(ws[0]["usedPercent"], 50.0)
        self.assertEqual(ws[0]["resetsAt"], live._parse_iso_ts("2026-12-17T12:00:00Z"))

        self.assertEqual(ws[1]["label"], "Gemini · 每周")
        self.assertEqual(ws[1]["group"], "Gemini")
        self.assertEqual(ws[1]["windowDurationMins"], 10080)
        self.assertEqual(ws[1]["remainingPercent"], 76.2)
        self.assertEqual(ws[1]["usedPercent"], 23.8)
        self.assertEqual(ws[1]["resetsAt"], live._parse_iso_ts("2026-12-24T00:00:00Z"))

        # Claude / GPT: 5h (full, no resetTime) before weekly
        self.assertEqual(ws[2]["label"], "Claude / GPT · 5 小时")
        self.assertEqual(ws[2]["group"], "Claude / GPT")
        self.assertEqual(ws[2]["groupDetail"], "Applies to Claude and GPT models")
        self.assertEqual(ws[2]["windowDurationMins"], 300)
        self.assertEqual(ws[2]["remainingPercent"], 100.0)
        self.assertEqual(ws[2]["usedPercent"], 0.0)
        self.assertIsNone(ws[2]["resetsAt"])

        self.assertEqual(ws[3]["label"], "Claude / GPT · 每周")
        self.assertEqual(ws[3]["group"], "Claude / GPT")
        self.assertEqual(ws[3]["windowDurationMins"], 10080)
        self.assertEqual(ws[3]["remainingPercent"], 82.3)
        self.assertEqual(ws[3]["usedPercent"], 17.7)

    def test_full_bucket_without_reset_time_and_get_user_status_failure(self):
        summary_resp = {
            "groups": [
                {
                    "displayName": "Partner Models",
                    "description": "Custom partner models",
                    "buckets": [
                        {
                            "bucketId": "partner-weekly-cap",
                            "displayName": "Weekly Limit",
                            "remainingFraction": 1.0,
                        },
                        {
                            "bucketId": "partner-five-hour",
                            "displayName": "Five Hour Limit",
                            "remainingFraction": 1.0,
                        },
                    ],
                }
            ]
        }
        client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": summary_resp,
            "GetUserStatus": live.NativeError("GetUserStatus unavailable"),
        })
        with patch.object(live, "_agy_rpc_client", side_effect=client):
            res = asyncio.run(live._collect_antigravity_quota())

        self.assertIsNotNone(res)
        self.assertIsNone(res["plan"])
        self.assertEqual(res["status"], "ok")
        self.assertEqual(len(res["windows"]), 2)
        self.assertEqual(res["windows"][0]["label"], "Partner Models · 5 小时")
        self.assertEqual(res["windows"][0]["group"], "Partner Models")
        self.assertEqual(res["windows"][0]["windowDurationMins"], 300)
        self.assertEqual(res["windows"][0]["remainingPercent"], 100.0)
        self.assertEqual(res["windows"][0]["usedPercent"], 0.0)
        self.assertIsNone(res["windows"][0]["resetsAt"])
        self.assertEqual(res["windows"][1]["label"], "Partner Models · 每周")
        self.assertEqual(res["windows"][1]["windowDurationMins"], 10080)
        self.assertIsNone(res["windows"][1]["resetsAt"])

    def test_summary_failure_falls_back_to_get_user_status_and_note_on_empty(self):
        status_resp = {
            "userStatus": {
                "userTier": {"name": "Google AI Pro"},
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        {
                            "label": "Gemini 4 Pro (High)",
                            "modelOrAlias": {"model": "MODEL_GEMINI_HIGH"},
                            "quotaInfo": {
                                "remainingFraction": 0.64,
                                "resetTime": "2026-12-17T15:00:00Z",
                            },
                        },
                        {
                            "label": "Gemini 4 Pro (Low)",
                            "modelOrAlias": {"model": "MODEL_GEMINI_LOW"},
                            "quotaInfo": {
                                "remainingFraction": 0.64,
                                "resetTime": "2026-12-17T15:00:00Z",
                            },
                        },
                    ]
                },
            }
        }
        client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": live.NativeError("unimplemented"),
            "GetUserStatus": status_resp,
        })
        with patch.object(live, "_agy_rpc_client", side_effect=client):
            res = asyncio.run(live._collect_antigravity_quota())

        self.assertIsNotNone(res)
        self.assertEqual(res["plan"], "AI Pro")
        self.assertEqual(res["status"], "ok")
        self.assertEqual(len(res["windows"]), 1)
        self.assertEqual(res["windows"][0]["label"], "Gemini 4")
        self.assertEqual(res["windows"][0]["detail"], "2 个模型共享")
        self.assertEqual(res["windows"][0]["remainingPercent"], 64.0)
        self.assertEqual(res["windows"][0]["usedPercent"], 36.0)
        self.assertNotIn("group", res["windows"][0])

        # Empty groups with description inside response envelope -> note field
        empty_client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": {
                "response": {
                    "groups": [],
                    "description": "当前套餐无周期限额",
                }
            },
            "GetUserStatus": {
                "userStatus": {
                    "userTier": {"name": "Enterprise"},
                    "cascadeModelConfigData": {"clientModelConfigs": []},
                }
            },
        })
        with patch.object(live, "_agy_rpc_client", side_effect=empty_client):
            res_empty = asyncio.run(live._collect_antigravity_quota())
        self.assertEqual(res_empty["status"], "empty")
        self.assertEqual(res_empty["windows"], [])
        self.assertEqual(res_empty["note"], "当前套餐无周期限额")

        # Both RPCs fail -> None
        fail_client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": live.NativeError("down"),
            "GetUserStatus": live.NativeError("down"),
        })
        with patch.object(live, "_agy_rpc_client", side_effect=fail_client):
            self.assertIsNone(asyncio.run(live._collect_antigravity_quota()))

    def test_boundary_clamping_and_invalid_fractions(self):
        summary_resp = {
            "response": {
                "groups": [
                    {
                        "displayName": "3P Models",
                        "buckets": [
                            {"bucketId": "3p-5h", "window": "5h", "remainingFraction": -0.25},
                            {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.35},
                            {"bucketId": "3p-bad-none", "window": "5h", "remainingFraction": None},
                            {"bucketId": "3p-bad-bool", "window": "5h", "remainingFraction": True},
                            {"bucketId": "3p-bad-nan", "window": "5h", "remainingFraction": float("nan")},
                        ],
                    }
                ]
            }
        }
        client = self._mock_rpc_client({
            "RetrieveUserQuotaSummary": summary_resp,
            "GetUserStatus": {"userStatus": {}},
        })
        with patch.object(live, "_agy_rpc_client", side_effect=client):
            res = asyncio.run(live._collect_antigravity_quota())

        self.assertEqual(len(res["windows"]), 2)
        self.assertEqual(res["windows"][0]["group"], "Claude / GPT")
        self.assertEqual(res["windows"][0]["remainingPercent"], 0.0)
        self.assertEqual(res["windows"][0]["usedPercent"], 100.0)
        self.assertEqual(res["windows"][1]["remainingPercent"], 100.0)
        self.assertEqual(res["windows"][1]["usedPercent"], 0.0)

    def test_antigravity_info_uses_quota_summary_for_active_model_group_with_fallback(self):
        status_resp = {
            "userStatus": {
                "userTier": {"name": "Google AI Ultra"},
                "cascadeModelConfigData": {
                    "defaultOverrideModelConfig": {"modelOrAlias": {"model": "MODEL_GEMINI_HIGH"}},
                    "clientModelConfigs": [
                        {
                            "label": "Gemini 4 Neon (High)",
                            "modelOrAlias": {"model": "MODEL_GEMINI_HIGH"},
                            "quotaInfo": {"remainingFraction": 0.4, "resetTime": "2026-12-17T14:00:00Z"},
                        },
                        {
                            "label": "Claude Sonnet 4.5 (High)",
                            "modelOrAlias": {"model": "MODEL_CLAUDE_HIGH"},
                            "quotaInfo": {"remainingFraction": 0.8, "resetTime": "2026-12-17T16:00:00Z"},
                        },
                    ],
                },
            }
        }
        summary_resp = {
            "response": {
                "groups": [
                    {
                        "displayName": "Gemini Models",
                        "buckets": [
                            {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.7, "resetTime": "2026-12-24T00:00:00Z"},
                            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.45, "resetTime": "2026-12-17T14:00:00Z"},
                        ],
                    },
                    {
                        "displayName": "Claude and GPT models",
                        "buckets": [
                            {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.9, "resetTime": "2026-12-23T00:00:00Z"},
                            {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.85},
                        ],
                    },
                ]
            }
        }
        traj_claude = {
            "trajectory": {
                "steps": [],
                "generatorMetadata": [{"chatModel": {"model": "MODEL_CLAUDE_HIGH"}}],
            }
        }
        client = self._mock_rpc_client({
            "GetUserStatus": status_resp,
            "RetrieveUserQuotaSummary": summary_resp,
            "GetCascadeTrajectory": traj_claude,
        })
        with patch.object(live, "_agy_rpc_client", side_effect=client):
            info = asyncio.run(live.antigravity({"op": "info", "id": "antigravity:cid-claude"}))

        self.assertEqual(info["model"], "claude-sonnet-4.5")
        self.assertEqual(len(info["limits"]), 2)
        self.assertEqual(info["limits"][0]["windowDurationMins"], 300)
        self.assertEqual(info["limits"][0]["usedPercent"], 15.0)
        self.assertEqual(info["limits"][1]["windowDurationMins"], 10080)
        self.assertEqual(info["limits"][1]["usedPercent"], 10.0)

        # Fallback when RetrieveUserQuotaSummary fails
        fallback_client = self._mock_rpc_client({
            "GetUserStatus": status_resp,
            "RetrieveUserQuotaSummary": live.NativeError("unavailable"),
            "GetCascadeTrajectory": traj_claude,
        })
        with patch.object(live, "_agy_rpc_client", side_effect=fallback_client):
            info_fb = asyncio.run(live.antigravity({"op": "info", "id": "antigravity:cid-claude"}))
        self.assertEqual(len(info_fb["limits"]), 2)
        self.assertEqual(info_fb["limits"][0]["windowDurationMins"], 300)
        self.assertEqual(info_fb["limits"][0]["usedPercent"], 60)


class ClaudeCodeDetachedAndZombieTest(unittest.TestCase):
    def test_claude_code_detached_create_process_group_and_reaper(self):
        import subprocess
        import time

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            runs_dir = td_path / "cli-runs"
            runs_dir.mkdir()
            pgid_file = td_path / "pgid.txt"
            fake_claude = td_path / "claude"
            fake_claude.write_text(
                f"#!{sys.executable}\n"
                "import os, sys, time\n"
                "_ = sys.stdin.read()\n"
                f"open({str(pgid_file)!r}, 'w').write(f'{{os.getpid()}}:{{os.getpgrp()}}')\n"
                "time.sleep(1.0)\n"
                "print('{\"type\":\"result\",\"is_error\":false,\"session_id\":\"cc-det-1\"}')\n",
                encoding="utf-8",
            )
            os.chmod(fake_claude, 0o755)

            with (
                patch.object(live.shutil, "which", return_value=str(fake_claude)),
                patch.object(live, "cli_runs_dir", return_value=runs_dir),
            ):
                t0 = time.monotonic()
                res = asyncio.run(live.new_cli_session({
                    "agent": "Claude Code",
                    "project": td,
                    "text": "initial task",
                    "detached": True,
                    "sessionId": "cc-det-1",
                    "probeSteps": 2,
                    "probeInterval": 0.1,
                }))
                elapsed = time.monotonic() - t0
                self.assertEqual(res["id"], "cc-det-1")
                self.assertTrue(res["asyncStarted"])
                self.assertLess(elapsed, 0.8)

                pid = live.cli_running("Claude Code", "cc-det-1")
                self.assertIsNotNone(pid)
                # Wait briefly for pgid file to be written
                for _ in range(20):
                    if pgid_file.is_file() and pgid_file.read_text().strip():
                        break
                    time.sleep(0.05)
                child_pid_s, child_pgid_s = pgid_file.read_text().strip().split(":")
                self.assertEqual(int(child_pid_s), pid)
                self.assertEqual(int(child_pgid_s), pid)
                self.assertNotEqual(int(child_pgid_s), os.getpgrp())

                # Wait for process to finish and background reaper to clean pid file & reap zombie
                deadline = time.monotonic() + 4.0
                while time.monotonic() < deadline and live.cli_running("Claude Code", "cc-det-1") is not None:
                    time.sleep(0.1)
                self.assertIsNone(live.cli_running("Claude Code", "cc-det-1"))
                self.assertFalse(live.cli_pid_file("Claude Code", "cc-det-1").exists())

    def test_cli_running_reaps_zombie_and_detached_fast_failure_raises(self):
        import subprocess
        import time

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            runs_dir = td_path / "cli-runs"
            runs_dir.mkdir()
            with patch.object(live, "cli_runs_dir", return_value=runs_dir):
                # Create a genuine zombie direct child (never waited on)
                zproc = subprocess.Popen([sys.executable, "-c", "pass"])
                time.sleep(0.25)
                pf = live.cli_pid_file("Claude Code", "cc-zombie-1")
                pf.write_text(str(zproc.pid))
                self.assertIsNone(live.cli_running("Claude Code", "cc-zombie-1"))
                self.assertFalse(pf.exists())
                # Ensure Popen object is finalized cleanly
                try:
                    zproc.wait(timeout=1)
                except Exception:
                    pass

                # Fast auth failure in detached create must raise NativeError and unlink pid file
                bad_claude = td_path / "claude"
                bad_claude.write_text(
                    f"#!{sys.executable}\n"
                    "import sys\n"
                    "_ = sys.stdin.read()\n"
                    "print('{\"is_error\":true,\"result\":\"Please log in first\"}')\n"
                    "sys.exit(1)\n",
                    encoding="utf-8",
                )
                os.chmod(bad_claude, 0o755)
                with patch.object(live.shutil, "which", return_value=str(bad_claude)):
                    with self.assertRaises(live.NativeError) as ctx:
                        asyncio.run(live.new_cli_session({
                            "agent": "Claude Code",
                            "project": td,
                            "text": "hello",
                            "detached": True,
                            "sessionId": "cc-bad-1",
                            "probeSteps": 6,
                            "probeInterval": 0.1,
                        }))
                    self.assertIn("未登录", str(ctx.exception))
                    self.assertFalse(live.cli_pid_file("Claude Code", "cc-bad-1").exists())

    def test_claude_code_detached_cancel_during_probe_and_large_prompt(self):
        import time

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            runs_dir = td_path / "cli-runs"
            runs_dir.mkdir()
            size_file = td_path / "stdin_len.txt"
            fake_claude = td_path / "claude"
            fake_claude.write_text(
                f"#!{sys.executable}\n"
                "import sys, time\n"
                "data = sys.stdin.read()\n"
                f"open({str(size_file)!r}, 'w').write(str(len(data)))\n"
                "time.sleep(0.8)\n"
                "print('{\"type\":\"result\",\"is_error\":false,\"session_id\":\"cc-cancel-1\"}')\n",
                encoding="utf-8",
            )
            os.chmod(fake_claude, 0o755)

            async def run():
                big_prompt = "A" * 150000  # > 64KB pipe buffer
                with (
                    patch.object(live.shutil, "which", return_value=str(fake_claude)),
                    patch.object(live, "cli_runs_dir", return_value=runs_dir),
                ):
                    task = asyncio.create_task(live.new_cli_session({
                        "agent": "Claude Code",
                        "project": td,
                        "text": big_prompt,
                        "detached": True,
                        "sessionId": "cc-cancel-1",
                        "probeSteps": 20,
                        "probeInterval": 0.1,
                    }))
                    await asyncio.sleep(0.25)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                    # Child stays alive briefly in detached group, finishes writing size_file, and reaper cleans up cleanly
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and live.cli_running("Claude Code", "cc-cancel-1") is not None:
                        await asyncio.sleep(0.1)
                    self.assertIsNone(live.cli_running("Claude Code", "cc-cancel-1"))
                    self.assertFalse(live.cli_pid_file("Claude Code", "cc-cancel-1").exists())
                    self.assertTrue(size_file.is_file())
                    self.assertEqual(int(size_file.read_text().strip()), len(big_prompt))

            asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
