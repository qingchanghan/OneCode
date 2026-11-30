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


if __name__ == "__main__":
    unittest.main()
