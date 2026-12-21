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


class AntigravityImageSendTest(unittest.TestCase):
    PNG_BYTES = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
    JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00"
    WEBP_BYTES = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00"
    GIF_BYTES = b"GIF89a\x01\x00\x01\x00\x80\x00\x00"

    def _b64(self, raw):
        import base64
        return base64.b64encode(raw).decode("ascii")

    def _recording_rpc_client(self, extra_responses=None):
        calls = []
        responses = {
            "GetUserStatus": {
                "userStatus": {
                    "cascadeModelConfigData": {
                        "defaultOverrideModelConfig": {"modelOrAlias": {"model": "MODEL_GEMINI_HIGH"}},
                        "clientModelConfigs": [
                            {"label": "Gemini 4 Neon (High)", "modelOrAlias": {"model": "MODEL_GEMINI_HIGH"}},
                        ],
                    }
                }
            },
            "StartCascade": {"cascadeId": "cid-new-img"},
            "GetCascadeTrajectory": {"trajectory": {"steps": [], "generatorMetadata": []}},
            "SendUserCascadeMessage": {},
        }
        if extra_responses:
            responses.update(extra_responses)

        async def _client(reuse_http=False):
            async def rpc(method, body=None, timeout=15):
                calls.append((method, body, timeout))
                val = responses.get(method)
                if isinstance(val, Exception):
                    raise val
                return val if val is not None else {}

            return rpc, None, False

        return _client, calls

    def test_send_and_steer_emit_proto_media_with_multiple_images(self):
        client, calls = self._recording_rpc_client()
        png_b64 = self._b64(self.PNG_BYTES)
        jpg_b64 = self._b64(self.JPEG_BYTES)
        webp_b64 = self._b64(self.WEBP_BYTES)

        with patch.object(live, "_agy_rpc_client", side_effect=client):
            res_send = asyncio.run(live.antigravity({
                "op": "send",
                "agent": "Antigravity",
                "id": "antigravity:cid-123",
                "text": "请看这两张截图",
                "images": [
                    {"name": "shot1.png", "mediaType": "image/png", "data": png_b64},
                    {"name": "shot2.jpg", "mediaType": "image/jpeg", "data": jpg_b64},
                ],
            }))
            res_steer = asyncio.run(live.antigravity({
                "op": "steer",
                "agent": "Antigravity",
                "id": "antigravity:cid-123",
                "text": "",
                "images": [
                    {"name": "shot3.webp", "mediaType": "image/webp", "data": webp_b64},
                ],
            }))

        self.assertEqual(res_send, {"accepted": True})
        self.assertEqual(res_steer, {"accepted": True})
        send_calls = [b for m, b, _ in calls if m == "SendUserCascadeMessage"]
        self.assertEqual(len(send_calls), 2)

        first = send_calls[0]
        self.assertEqual(first["cascadeId"], "cid-123")
        self.assertEqual(first["items"], [{"text": "请看这两张截图"}])
        self.assertNotIn("images", first)
        self.assertEqual(first["media"], [
            {"mimeType": "image/png", "inlineData": png_b64},
            {"mimeType": "image/jpeg", "inlineData": jpg_b64},
        ])
        for entry in first["media"]:
            self.assertNotIn("base64Data", entry)

        second = send_calls[1]
        self.assertEqual(second["items"], [])
        self.assertEqual(second["media"], [
            {"mimeType": "image/webp", "inlineData": webp_b64},
        ])

    def test_create_with_text_and_images_image_only_and_empty(self):
        client, calls = self._recording_rpc_client()
        png_b64 = self._b64(self.PNG_BYTES)
        gif_b64 = self._b64(self.GIF_BYTES)

        with tempfile.TemporaryDirectory() as td, patch.object(live, "_agy_rpc_client", side_effect=client):
            # 1. create with text + multiple images
            created1 = asyncio.run(live.antigravity({
                "op": "create",
                "agent": "Antigravity",
                "project": td,
                "text": "分析截图报错",
                "images": [
                    {"name": "a.png", "mediaType": "image/png", "data": png_b64},
                    {"name": "b.gif", "mediaType": "image/gif", "data": gif_b64},
                ],
            }))
            # 2. create with image only (no text)
            created2 = asyncio.run(live.antigravity({
                "op": "create",
                "agent": "Antigravity",
                "project": td,
                "text": "",
                "images": [{"name": "only.png", "mediaType": "image/png", "data": png_b64}],
            }))
            # 3. create with neither text nor images does not send initial message
            created3 = asyncio.run(live.antigravity({
                "op": "create",
                "agent": "Antigravity",
                "project": td,
                "text": "",
                "images": [],
                "options": {"permission": "workspace-write"},
            }))

        self.assertEqual(created1["id"], "antigravity:cid-new-img")
        self.assertEqual(created2["id"], "antigravity:cid-new-img")
        self.assertEqual(created3["id"], "antigravity:cid-new-img")
        send_calls = [b for m, b, _ in calls if m == "SendUserCascadeMessage"]
        self.assertEqual(len(send_calls), 2)
        self.assertEqual(send_calls[0]["items"], [{"text": "分析截图报错"}])
        self.assertEqual(send_calls[0]["media"], [
            {"mimeType": "image/png", "inlineData": png_b64},
            {"mimeType": "image/gif", "inlineData": gif_b64},
        ])
        self.assertEqual(send_calls[1]["items"], [])
        self.assertEqual(send_calls[1]["media"], [
            {"mimeType": "image/png", "inlineData": png_b64},
        ])
        # Clean up stored pending permission for cid-new-img
        self.assertEqual(live._agy_pending_perm("cid-new-img", pop=True), "workspace-write")

    def test_data_url_stripping_mime_normalization_and_magic_sniffing(self):
        client, calls = self._recording_rpc_client()
        png_b64 = self._b64(self.PNG_BYTES)
        jpg_b64 = self._b64(self.JPEG_BYTES)
        # Wrapped with data URL + whitespace/newlines and omitted mediaType; plus JPEG mislabeled as image/png
        wrapped_png = f"  data:IMAGE/PNG;base64,{png_b64[:8]}\n{png_b64[8:]}  "
        mislabeled_jpg = f"data:image/jpg;charset=utf-8;base64,{jpg_b64}"

        with patch.object(live, "_agy_rpc_client", side_effect=client):
            asyncio.run(live.antigravity({
                "op": "send",
                "agent": "Antigravity",
                "id": "antigravity:cid-norm",
                "text": "check mime",
                "images": [
                    {"data": wrapped_png},
                    {"mediaType": "image/png", "data": mislabeled_jpg},
                    {"mediaType": "image/jpg; charset=binary", "data": self._b64(b"synthetic-img")},
                ],
            }))

        send_body = [b for m, b, _ in calls if m == "SendUserCascadeMessage"][0]
        self.assertEqual(send_body["media"], [
            {"mimeType": "image/png", "inlineData": png_b64},
            {"mimeType": "image/jpeg", "inlineData": jpg_b64},
            {"mimeType": "image/jpeg", "inlineData": self._b64(b"synthetic-img")},
        ])

    def test_empty_image_degradation_and_invalid_image_rejection(self):
        client, calls = self._recording_rpc_client()

        with tempfile.TemporaryDirectory() as td, patch.object(live, "_agy_rpc_client", side_effect=client):
            # Empty/placeholder image dicts with valid text degrade cleanly without sending `media`
            asyncio.run(live.antigravity({
                "op": "send",
                "agent": "Antigravity",
                "id": "antigravity:cid-empty",
                "text": "纯文本兜底",
                "images": [
                    {},
                    {"name": "empty.png", "mediaType": "image/png", "data": ""},
                    {"name": "empty-url.png", "data": "data:image/png;base64,   "},
                ],
            }))

            # Empty images + empty text must raise NativeError
            with self.assertRaises(live.NativeError):
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-empty",
                    "text": "   ",
                    "images": [{"mediaType": "image/png", "data": ""}],
                }))

            # Invalid base64 on create must fail BEFORE StartCascade
            calls_before = len(calls)
            with self.assertRaises(live.NativeError):
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "bad img",
                    "images": [{"mediaType": "image/png", "data": "!!!not-base64!!!"}],
                }))
            self.assertEqual(len(calls), calls_before)

            # Unsupported non-image MIME with non-image bytes must raise NativeError
            with self.assertRaises(live.NativeError):
                live._agy_build_media([{"mediaType": "application/pdf", "data": self._b64(b"%PDF-1.7")}])

            # More than 8 images must raise NativeError
            with self.assertRaises(live.NativeError):
                live._agy_build_media([{"mediaType": "image/png", "data": self._b64(self.PNG_BYTES)}] * 9)

            # Raw input exceeding 16 MiB must be rejected before regex cleaning
            with self.assertRaises(live.NativeError) as big_ctx:
                live._agy_build_media([{"mediaType": "image/png", "data": "A" * (16 * 1024 * 1024 + 1)}])
            self.assertIn("过大", str(big_ctx.exception))

        send_calls = [b for m, b, _ in calls if m == "SendUserCascadeMessage"]
        self.assertEqual(len(send_calls), 1)
        self.assertEqual(send_calls[0]["items"], [{"text": "纯文本兜底"}])
        self.assertNotIn("media", send_calls[0])
        self.assertNotIn("images", send_calls[0])

    def test_codex_and_dsh_message_parts_unchanged(self):
        png_b64 = self._b64(self.PNG_BYTES)
        codex_parts = live.message_parts({
            "agent": "Codex",
            "text": "hi",
            "images": [{"name": "a.png", "mediaType": "image/png", "data": png_b64}],
        })
        self.assertEqual(codex_parts, [
            {"type": "text", "text": "hi"},
            {"type": "image", "url": "data:image/png;base64," + png_b64},
        ])
        dsh_parts = live.message_parts({
            "agent": "DeepSeek Harness",
            "text": "hi",
            "images": [{"name": "a.png", "mediaType": "image/png", "data": png_b64}],
        })
        self.assertEqual(dsh_parts, [
            {"type": "text", "text": "hi"},
            {"type": "image", "mediaType": "image/png", "data": png_b64, "name": "a.png"},
        ])


class AntigravityEmptySessionModelTest(unittest.TestCase):
    def _catalog_status(self):
        return {
            "userStatus": {
                "userTier": {"name": "Google AI Ultra"},
                "cascadeModelConfigData": {
                    "defaultOverrideModelConfig": {"modelOrAlias": {"model": "MODEL_PLACEHOLDER_M532"}},
                    "clientModelConfigs": [
                        {"label": "Gemini Neon (Low)", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M530"}},
                        {"label": "Gemini Neon (High)", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M532"}},
                        {"label": "Gemini Neon (XHigh)", "modelOrAlias": {"model": "MODEL_PLACEHOLDER_M535"}},
                        {"label": "Claude Sonnet 4.5 (High)", "modelOrAlias": {"model": "MODEL_CLAUDE_HIGH"}},
                    ],
                },
            }
        }

    def _recording_client(self, cascade_ids):
        calls = []
        ids_iter = iter(cascade_ids)
        status = self._catalog_status()

        async def rpc(method, body=None, timeout=15):
            calls.append((method, body))
            if method == "GetUserStatus":
                return status
            if method == "RetrieveUserQuotaSummary":
                return {"response": {"groups": []}}
            if method == "StartCascade":
                return {"cascadeId": next(ids_iter)}
            if method == "GetCascadeTrajectory":
                return {"trajectory": {"steps": [], "generatorMetadata": []}}
            if method == "SendUserCascadeMessage":
                return {}
            raise live.NativeError(f"unexpected rpc {method}")

        async def _client(reuse_http=False):
            return rpc, None, False

        return _client, calls

    def test_empty_create_preserves_initial_model_and_effort_through_info_and_first_send(self):
        with tempfile.TemporaryDirectory() as td:
            perm_file = Path(td) / "agy-pending-perms.json"
            client, calls = self._recording_client(["cid-xhigh"])
            with (
                patch.object(live, "_agy_rpc_client", side_effect=client),
                patch.object(live, "_agy_pending_perm_path", return_value=perm_file),
            ):
                created = asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {
                        "model": "gemini-neon",
                        "effort": "xhigh",
                        "permission": "danger-full-access",
                    },
                }))
                self.assertEqual(created, {"id": "antigravity:cid-xhigh"})
                start_calls = [b for m, b in calls if m == "StartCascade"]
                self.assertEqual(len(start_calls), 1)
                self.assertEqual(start_calls[0]["requestedModel"], "MODEL_PLACEHOLDER_M535")
                self.assertEqual([b for m, b in calls if m == "SendUserCascadeMessage"], [])

                # Repeated info calls on empty session must report xhigh (not default high)
                for _ in range(2):
                    info = asyncio.run(live.antigravity({
                        "op": "info",
                        "agent": "Antigravity",
                        "id": "antigravity:cid-xhigh",
                    }))
                    self.assertEqual(info["model"], "gemini-neon")
                    self.assertEqual(info["effort"], "xhigh")
                    self.assertEqual(info["permission"], "danger-full-access")

                # First send without re-passing options must still use MODEL_PLACEHOLDER_M535 (not M532)
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-xhigh",
                    "text": "开始第一轮",
                }))
                send_calls = [b for m, b in calls if m == "SendUserCascadeMessage"]
                self.assertEqual(len(send_calls), 1)
                planner = send_calls[0]["cascadeConfig"]["plannerConfig"]
                self.assertEqual(planner["planModel"], "MODEL_PLACEHOLDER_M535")
                self.assertEqual(planner["requestedModel"], {"model": "MODEL_PLACEHOLDER_M535"})
                self.assertEqual(
                    planner["toolConfig"]["permissionConfig"]["effectivePermissionPreset"],
                    "AGENT_PERMISSION_PRESET_TURBO",
                )

                # Pending state is consumed after first send
                self.assertEqual(live._agy_pending_model("cid-xhigh"), "")
                self.assertEqual(live._agy_pending_perm("cid-xhigh"), "")

    def test_empty_create_without_permission_override_and_pruning(self):
        with tempfile.TemporaryDirectory() as td:
            perm_file = Path(td) / "agy-pending-perms.json"
            client, calls = self._recording_client(["cid-noperm", "cid-override", "cid-effort"])
            with (
                patch.object(live, "_agy_rpc_client", side_effect=client),
                patch.object(live, "_agy_pending_perm_path", return_value=perm_file),
            ):
                # Case A: empty create without permission still preserves M535 on first send
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-noperm",
                    "text": "hi",
                }))

                # Case B: explicit model override on first send takes precedence over pending model
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-override",
                    "text": "switch model",
                    "options": {"model": "claude-sonnet-4.5", "effort": "high"},
                }))

                # Case C: effort-only override on first send derives base model from pending placeholder
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-effort",
                    "text": "lower effort",
                    "options": {"effort": "low"},
                }))

                send_calls = [b for m, b in calls if m == "SendUserCascadeMessage"]
                self.assertEqual(len(send_calls), 3)
                self.assertEqual(send_calls[0]["cascadeConfig"]["plannerConfig"]["planModel"], "MODEL_PLACEHOLDER_M535")
                self.assertEqual(send_calls[1]["cascadeConfig"]["plannerConfig"]["planModel"], "MODEL_CLAUDE_HIGH")
                self.assertEqual(send_calls[2]["cascadeConfig"]["plannerConfig"]["planModel"], "MODEL_PLACEHOLDER_M530")
                self.assertEqual(live._agy_pending_model("cid-override"), "")
                self.assertEqual(live._agy_pending_model("cid-effort"), "")

                # Case D: pending model store prunes oldest entries above 64
                for idx in range(70):
                    live._agy_pending_model(f"cid-{idx}", set_val=f"MODEL_{idx}")
                self.assertEqual(live._agy_pending_model("cid-0"), "")
                self.assertEqual(live._agy_pending_model("cid-69"), "MODEL_69")

    def test_first_send_rpc_failure_keeps_pending_model_and_perm_until_retry_succeeds(self):
        with tempfile.TemporaryDirectory() as td:
            perm_file = Path(td) / "agy-pending-perms.json"
            status = self._catalog_status()
            calls = []
            send_attempts = 0

            async def rpc(method, body=None, timeout=15):
                nonlocal send_attempts
                calls.append((method, body))
                if method == "GetUserStatus":
                    return status
                if method == "RetrieveUserQuotaSummary":
                    return {"response": {"groups": []}}
                if method == "StartCascade":
                    return {"cascadeId": "cid-retry"}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": {"steps": [], "generatorMetadata": []}}
                if method == "SendUserCascadeMessage":
                    send_attempts += 1
                    if send_attempts == 1:
                        raise live.NativeError("transient timeout")
                    return {}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False):
                return rpc, None, False

            with (
                patch.object(live, "_agy_rpc_client", side_effect=_client),
                patch.object(live, "_agy_pending_perm_path", return_value=perm_file),
            ):
                created = asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {
                        "model": "gemini-neon",
                        "effort": "xhigh",
                        "permission": "danger-full-access",
                    },
                }))
                self.assertEqual(created, {"id": "antigravity:cid-retry"})
                if live.fcntl is not None:
                    self.assertTrue((Path(td) / "agy-pending-models.json.lock").exists())
                    self.assertTrue((Path(td) / "agy-pending-perms.json.lock").exists())

                # First send fails mid-RPC: pending model & permission must be preserved
                with self.assertRaises(live.NativeError):
                    asyncio.run(live.antigravity({
                        "op": "send",
                        "agent": "Antigravity",
                        "id": "antigravity:cid-retry",
                        "text": "first attempt",
                    }))
                self.assertEqual(live._agy_pending_model("cid-retry"), "MODEL_PLACEHOLDER_M535")
                self.assertEqual(live._agy_pending_perm("cid-retry"), "danger-full-access")

                # Subsequent info still reflects xhigh + danger-full-access
                info = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-retry",
                }))
                self.assertEqual(info["model"], "gemini-neon")
                self.assertEqual(info["effort"], "xhigh")
                self.assertEqual(info["permission"], "danger-full-access")

                # Retried send succeeds with M535 + TURBO, then clears pending state
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-retry",
                    "text": "retry attempt",
                }))
                send_calls = [b for m, b in calls if m == "SendUserCascadeMessage"]
                self.assertEqual(len(send_calls), 2)
                for body in send_calls:
                    planner = body["cascadeConfig"]["plannerConfig"]
                    self.assertEqual(planner["planModel"], "MODEL_PLACEHOLDER_M535")
                    self.assertEqual(planner["requestedModel"], {"model": "MODEL_PLACEHOLDER_M535"})
                    self.assertEqual(
                        planner["toolConfig"]["permissionConfig"]["effectivePermissionPreset"],
                        "AGENT_PERMISSION_PRESET_TURBO",
                    )
                self.assertEqual(live._agy_pending_model("cid-retry"), "")
                self.assertEqual(live._agy_pending_perm("cid-retry"), "")

    def _ui_step(self, plan_model=None, requested_model=None, ui_requested_model=None, perm_preset=None):
        pc = {}
        if plan_model is not None:
            pc["planModel"] = plan_model
        if requested_model is not None:
            pc["requestedModel"] = requested_model
        if perm_preset:
            pc["toolConfig"] = {"permissionConfig": {"effectivePermissionPreset": perm_preset}}
        ui = {}
        if pc:
            ui["userConfig"] = {"plannerConfig": pc}
        if ui_requested_model is not None:
            ui["requestedModel"] = ui_requested_model
        return {"type": "CORTEX_STEP_TYPE_USER_INPUT", "userInput": ui}

    def test_step_model_extraction_variants(self):
        self.assertEqual(
            live._agy_extract_step_model(self._ui_step(plan_model="MODEL_PLACEHOLDER_M535")),
            "MODEL_PLACEHOLDER_M535",
        )
        self.assertEqual(
            live._agy_extract_step_model(self._ui_step(requested_model={"model": "MODEL_PLACEHOLDER_M535"})),
            "MODEL_PLACEHOLDER_M535",
        )
        self.assertEqual(
            live._agy_extract_step_model(self._ui_step(requested_model="MODEL_PLACEHOLDER_M535")),
            "MODEL_PLACEHOLDER_M535",
        )
        self.assertEqual(
            live._agy_extract_step_model(self._ui_step(ui_requested_model={"model": "MODEL_CLAUDE_HIGH"})),
            "MODEL_CLAUDE_HIGH",
        )
        self.assertEqual(live._agy_extract_step_model({"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE"}), "")

    def test_create_send_then_info_before_gm_reads_user_input_plan_model(self):
        with tempfile.TemporaryDirectory() as td:
            perm_file = Path(td) / "agy-pending-perms.json"
            status = self._catalog_status()
            state = {"steps": [], "gms": []}

            async def rpc(method, body=None, timeout=15):
                if method == "GetUserStatus":
                    return status
                if method == "RetrieveUserQuotaSummary":
                    return {"response": {"groups": []}}
                if method == "StartCascade":
                    return {"cascadeId": "cid-ui-step0"}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": {"steps": list(state["steps"]), "generatorMetadata": list(state["gms"])}}
                if method == "SendUserCascadeMessage":
                    pm = ((body.get("cascadeConfig") or {}).get("plannerConfig") or {}).get("planModel")
                    state["steps"].append(self._ui_step(plan_model=pm))
                    return {}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False):
                return rpc, None, False

            with (
                patch.object(live, "_agy_rpc_client", side_effect=_client),
                patch.object(live, "_agy_pending_perm_path", return_value=perm_file),
            ):
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-ui-step0",
                    "text": "hello",
                }))
                # Pending model is already popped, gm is still empty [], step[0] holds M535
                self.assertEqual(live._agy_pending_model("cid-ui-step0"), "")
                self.assertEqual(len(state["steps"]), 1)
                self.assertEqual(state["gms"], [])

                info = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-ui-step0",
                }))
                self.assertEqual(info["model"], "gemini-neon")
                self.assertEqual(info["effort"], "xhigh")

    def test_switch_high_to_xhigh_mid_session_info_prefers_newer_user_input_step(self):
        status = self._catalog_status()
        # Case A: gm has real Antigravity stepIndices=[1], newer USER_INPUT is at step 2
        tr_with_indices = {
            "steps": [
                self._ui_step(plan_model="MODEL_PLACEHOLDER_M532"),
                {"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE"},
                self._ui_step(plan_model="MODEL_PLACEHOLDER_M535"),
            ],
            "generatorMetadata": [
                {"stepIndices": [1], "chatModel": {"model": "MODEL_PLACEHOLDER_M532"}},
            ],
        }
        # Case B: gm lacks stepIndices, no PLANNER_RESPONSE after step 2 yet
        tr_without_indices = {
            "steps": list(tr_with_indices["steps"]),
            "generatorMetadata": [
                {"chatModel": {"model": "MODEL_PLACEHOLDER_M532"}},
            ],
        }
        for label, tr in (("with_stepIndices", tr_with_indices), ("without_stepIndices", tr_without_indices)):
            async def rpc(method, body=None, timeout=15, _tr=tr):
                if method == "GetUserStatus":
                    return status
                if method == "RetrieveUserQuotaSummary":
                    return {"response": {"groups": []}}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": _tr}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False, _rpc=rpc):
                return _rpc, None, False

            with patch.object(live, "_agy_rpc_client", side_effect=_client):
                info = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": f"antigravity:cid-switch-{label}",
                }))
            self.assertEqual(info["model"], "gemini-neon", label)
            self.assertEqual(info["effort"], "xhigh", label)

    def test_steer_during_empty_gm_window_inherits_user_input_model_without_downgrade(self):
        with tempfile.TemporaryDirectory() as td:
            perm_file = Path(td) / "agy-pending-perms.json"
            status = self._catalog_status()
            state = {"steps": [], "gms": []}
            send_calls = []

            async def rpc(method, body=None, timeout=15):
                if method == "GetUserStatus":
                    return status
                if method == "StartCascade":
                    return {"cascadeId": "cid-steer-win"}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": {"steps": list(state["steps"]), "generatorMetadata": list(state["gms"])}}
                if method == "SendUserCascadeMessage":
                    send_calls.append(body)
                    pm = ((body.get("cascadeConfig") or {}).get("plannerConfig") or {}).get("planModel")
                    state["steps"].append(self._ui_step(plan_model=pm))
                    return {}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False):
                return rpc, None, False

            with (
                patch.object(live, "_agy_rpc_client", side_effect=_client),
                patch.object(live, "_agy_pending_perm_path", return_value=perm_file),
            ):
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                asyncio.run(live.antigravity({
                    "op": "send",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-steer-win",
                    "text": "turn 1",
                }))
                # gm is still empty [] and pending_model is popped; now send steer without options
                self.assertEqual(live._agy_pending_model("cid-steer-win"), "")
                asyncio.run(live.antigravity({
                    "op": "steer",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-steer-win",
                    "text": "补充要求",
                }))

            self.assertEqual(len(send_calls), 2)
            steer_planner = send_calls[1]["cascadeConfig"]["plannerConfig"]
            self.assertEqual(steer_planner["planModel"], "MODEL_PLACEHOLDER_M535")
            self.assertEqual(steer_planner["requestedModel"], {"model": "MODEL_PLACEHOLDER_M535"})

    def test_newer_gm_step_wins_over_older_user_input_step(self):
        status = self._catalog_status()
        tr_with_indices = {
            "steps": [
                self._ui_step(plan_model="MODEL_PLACEHOLDER_M535"),
                {"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE"},
                self._ui_step(),  # native IDE turn without planModel
                {"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE"},
            ],
            "generatorMetadata": [
                {"stepIndices": [1], "chatModel": {"model": "MODEL_PLACEHOLDER_M535"}},
                {"stepIndices": [3], "chatModel": {"model": "MODEL_PLACEHOLDER_M532"}},
            ],
        }
        tr_without_indices = {
            "steps": list(tr_with_indices["steps"]),
            "generatorMetadata": [
                {"chatModel": {"model": "MODEL_PLACEHOLDER_M535"}},
                {"chatModel": {"model": "MODEL_PLACEHOLDER_M532"}},
            ],
        }
        for label, tr in (("with_stepIndices", tr_with_indices), ("without_stepIndices", tr_without_indices)):
            async def rpc(method, body=None, timeout=15, _tr=tr):
                if method == "GetUserStatus":
                    return status
                if method == "RetrieveUserQuotaSummary":
                    return {"response": {"groups": []}}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": _tr}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False, _rpc=rpc):
                return _rpc, None, False

            with patch.object(live, "_agy_rpc_client", side_effect=_client):
                info = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": f"antigravity:cid-older-ui-{label}",
                }))
            self.assertEqual(info["model"], "gemini-neon", label)
            self.assertEqual(info["effort"], "high", label)

    def test_transient_recent_sent_model_covers_lag_and_yields_once_flushed(self):
        with tempfile.TemporaryDirectory() as td:
            status = self._catalog_status()
            state = {"steps": [], "gms": []}

            async def rpc(method, body=None, timeout=15):
                if method == "GetUserStatus":
                    return status
                if method == "RetrieveUserQuotaSummary":
                    return {"response": {"groups": []}}
                if method == "StartCascade":
                    return {"cascadeId": "cid-lag"}
                if method == "GetCascadeTrajectory":
                    return {"trajectory": {"steps": list(state["steps"]), "generatorMetadata": list(state["gms"])}}
                if method == "SendUserCascadeMessage":
                    # Simulate extreme 0~50ms lag: step not yet flushed to GetCascadeTrajectory
                    return {}
                raise live.NativeError(f"unexpected rpc {method}")

            async def _client(reuse_http=False):
                return rpc, None, False

            with patch.object(live, "_agy_rpc_client", side_effect=_client):
                asyncio.run(live.antigravity({
                    "op": "create",
                    "agent": "Antigravity",
                    "project": td,
                    "text": "hello",
                    "options": {"model": "gemini-neon", "effort": "xhigh"},
                }))
                # Trajectory still has 0 steps: transient fallback preserves xhigh
                info_lag = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-lag",
                }))
                self.assertEqual(info_lag["effort"], "xhigh")

                # Once trajectory flushes real steps (len > 0), transient cache clears and trajectory wins
                state["steps"] = [
                    self._ui_step(plan_model="MODEL_PLACEHOLDER_M532"),
                    {"type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE"},
                ]
                state["gms"] = [{"stepIndices": [1], "chatModel": {"model": "MODEL_PLACEHOLDER_M532"}}]
                info_flushed = asyncio.run(live.antigravity({
                    "op": "info",
                    "agent": "Antigravity",
                    "id": "antigravity:cid-lag",
                }))
                self.assertEqual(info_flushed["effort"], "high")
                self.assertNotIn("cid-lag", live._AGY_RECENT_SENT_MODEL)


if __name__ == "__main__":
    unittest.main()
