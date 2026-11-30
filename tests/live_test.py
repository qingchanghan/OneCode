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


if __name__ == "__main__":
    unittest.main()
