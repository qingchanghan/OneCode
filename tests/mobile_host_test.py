import asyncio
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mobile"))
sys.path.insert(0, str(ROOT / "Sources/HarnessDesk/Resources"))
import host as mobile_host


class Socket:
    """Minimal stand-in for the relay websocket."""
    def __init__(self):
        self.sent = []
        self.closed = False

    async def send_json(self, payload):
        self.sent.append(payload)


def make_host(directory):
    key = mobile_host.encode(bytes(range(32)))
    config = {"name": "Test", "target": "default", "relay": "wss://example.invalid", "hostToken": "t", "key": key}
    return mobile_host.Host(config, Path(directory)), mobile_host.decode(key)


class ConcurrentRequestTest(unittest.TestCase):
    def test_more_requests_than_slots_all_receive_an_answer(self):
        """The limiter must belong to the running loop, or waiting requests hang forever."""
        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            host, key = make_host(directory)
            socket = Socket()

            async def slow(rid, data):
                await asyncio.sleep(0.05)
                return {"echo": data["op"]}

            host.run = slow

            async def exercise():
                packets = []
                for n in range(8):
                    rid = "%032x" % n
                    packets.append(mobile_host.encrypt(key, "request", rid, {"op": "list", "ts": int(time.time())}))
                await asyncio.gather(*[host.reply(socket, packet) for packet in packets])

            asyncio.run(asyncio.wait_for(exercise(), 10))
            self.assertEqual(len(socket.sent), 8)
            for packet in socket.sent:
                body = mobile_host.decrypt(key, "response", packet)
                self.assertTrue(body["ok"], body)

    def test_a_second_connection_reuses_the_limiter_without_binding_to_a_stale_loop(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            host, key = make_host(directory)
            host.run = lambda rid, data: asyncio.sleep(0.01, result={"ok": 1})

            def round_trip():
                socket = Socket()

                async def exercise():
                    packets = [mobile_host.encrypt(key, "request", "%032x" % n, {"op": "list", "ts": int(time.time())})
                               for n in range(6)]
                    await asyncio.gather(*[host.reply(socket, packet) for packet in packets])

                asyncio.run(asyncio.wait_for(exercise(), 10))
                return socket.sent

            self.assertEqual(len(round_trip()), 6)
            self.assertEqual(len(round_trip()), 6)


class RequestValidationTest(unittest.TestCase):
    def test_expired_and_misrouted_requests_are_refused_with_a_readable_reason(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            host, key = make_host(directory)
            socket = Socket()
            stale = mobile_host.encrypt(key, "request", "a" * 32, {"op": "list", "ts": int(time.time()) - 600})
            other = mobile_host.encrypt(key, "request", "b" * 32, {"op": "list", "ts": int(time.time()), "target": "mac"})
            async def exercise():
                await asyncio.gather(host.reply(socket, stale), host.reply(socket, other))

            asyncio.run(exercise())
            errors = [mobile_host.decrypt(key, "response", packet)["error"] for packet in socket.sent]
            self.assertEqual(len(errors), 2)
            self.assertTrue(any("过期" in e for e in errors), errors)
            self.assertTrue(any("主机" in e for e in errors), errors)

    def test_create_forwards_images_to_live_dispatch(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            host, _key = make_host(directory)
            captured = []

            async def fake_dispatch(req):
                captured.append(req)
                return {"id": "antigravity:cid-1", "project": req["project"]}

            imgs = [{"name": "shot.png", "mediaType": "image/png", "data": "iVBORw0KGgo="}]
            with patch.object(mobile_host, "dispatch", side_effect=fake_dispatch):
                res = asyncio.run(host.run("c" * 32, {
                    "op": "create",
                    "ts": int(time.time()),
                    "agent": "Antigravity",
                    "project": directory,
                    "text": "check screenshot",
                    "images": imgs,
                }))

            self.assertEqual(res["id"], "antigravity:cid-1")
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["images"], imgs)

    def test_team_update_member_action_allowed_and_unknown_rejected(self):
        from unittest.mock import patch
        import orch as orch_mod

        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            host, _key = make_host(directory)
            calls = []

            def fake_admin(action, payload, host_name, port):
                calls.append((action, payload, host_name, port))
                return {"ok": True, "node": {"alias": "w1", "role": payload.get("role", "")}}

            with patch.object(orch_mod, "admin_cli_call", side_effect=fake_admin):
                res = asyncio.run(host.run("d" * 32, {
                    "op": "team",
                    "ts": int(time.time()),
                    "action": "updateMember",
                    "payload": {"teamId": "team-1", "alias": "w1", "role": "负责移动端测试"},
                }))
                self.assertTrue(res["ok"])
                self.assertEqual(calls[0][0], "updateMember")
                self.assertEqual(calls[0][1]["role"], "负责移动端测试")

                res_ext = asyncio.run(host.run("f" * 32, {
                    "op": "team",
                    "ts": int(time.time()),
                    "action": "extend",
                    "payload": {"teamId": "team-1", "unlimitedTurns": True},
                }))
                self.assertTrue(res_ext["ok"])
                self.assertEqual(calls[1][0], "extend")
                self.assertEqual(calls[1][1], {"teamId": "team-1", "unlimitedTurns": True})

                res_cfg = asyncio.run(host.run("1" * 32, {
                    "op": "team",
                    "ts": int(time.time()),
                    "action": "updateConfig",
                    "payload": {
                        "teamId": "team-1",
                        "allowedAgents": ["Codex", "Antigravity"],
                        "unlimitedNodes": True,
                    },
                }))
                self.assertTrue(res_cfg["ok"])
                self.assertEqual(calls[2][0], "updateConfig")
                self.assertEqual(calls[2][1]["allowedAgents"], ["Codex", "Antigravity"])
                self.assertTrue(calls[2][1]["unlimitedNodes"])

                with self.assertRaises(ValueError):
                    asyncio.run(host.run("e" * 32, {
                        "op": "team",
                        "ts": int(time.time()),
                        "action": "nonexistentAction",
                        "payload": {},
                    }))


if __name__ == "__main__":
    unittest.main()
