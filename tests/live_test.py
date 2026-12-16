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


if __name__ == "__main__":
    unittest.main()
