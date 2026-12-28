"""Integration checks against a disposable workspace, with no model calls."""

import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace

from app import Application, BusinessSource
from data_store import Store
from governance_store import DEFAULTS, GovernanceStore


class GovernanceTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "demo.db"
        self.orders = Store(self.path)
        self.app = Application(0, self.orders, self.path, BusinessSource(None),
                               SimpleNamespace(model="test", configured=False))
        runner = Thread(target=self.app.serve_forever, args=(0.02,), daemon=True)
        runner.start()
        self.addCleanup(self.app.server_close)
        self.addCleanup(runner.join)
        self.addCleanup(self.app.shutdown)

    def request(self, payload=None):
        connection = HTTPConnection("127.0.0.1", self.app.server_port, timeout=5)
        try:
            if payload is None:
                connection.request("GET", "/api/governance")
            else:
                connection.request("POST", "/api/governance", json.dumps(payload),
                                   {"Content-Type": "application/json"})
            with connection.getresponse() as response:
                return response.status, json.load(response)
        finally:
            connection.close()

    def test_add_edit_toggle_and_reopen(self):
        self.app.sync()
        orders_before = self.orders.status()
        defaults = json.loads(DEFAULTS.read_text(encoding="utf-8"))
        self.assertEqual(self.request(), (200, defaults))
        standard = {"name": "  质检样例 ", "description": "示例说明\n第二行", "category": "质量要求",
                    "scope": "业务图片", "enabled": True}
        status, added = self.request({"revision": defaults["revision"], "standard": standard})
        self.assertEqual(status, 200)
        item = added["standards"][0]
        self.assertEqual(item["name"], "质检样例")
        self.assertTrue(item["id"])
        edit = {**item, "enabled": False}
        status, updated = self.request({"revision": added["revision"], "standard": edit})
        self.assertEqual(status, 200)
        self.assertEqual(updated["standards"], [edit, *defaults["standards"]])
        for enabled in (False, True):
            status, updated = self.request({"revision": updated["revision"], "rule": "images", "enabled": enabled})
            self.assertEqual(status, 200)
            self.assertEqual(updated["disabled_rules"], [] if enabled else ["images"])
            self.assertEqual(GovernanceStore(self.path).overview(), updated)
        self.assertEqual(self.orders.status(), orders_before)

    def test_validation_rejects_invalid_edits_without_writes(self):
        _, before = self.request()
        revision = before["revision"]
        item = before["standards"][0]
        for bad in ({"name": " "}, {"name": "字" * 51}, {"description": "字" * 501}, {"scope": []},
                    {"category": "其它"}, {"enabled": 1}, {"id": "unknown"}, {"name": "a\0b"}, {"extra": 1}):
            with self.subTest(fields=bad):
                self.assertEqual(self.request({"revision": revision, "standard": {**item, **bad}})[0], 400)
        duplicate = {key: value for key, value in item.items() if key != "id"}
        self.assertEqual(self.request({"revision": revision, "standard": duplicate})[0], 400)
        self.assertEqual(self.request({"revision": revision, "rule": "fake", "enabled": True})[0], 400)
        self.assertEqual(self.request({"revision": revision, "rule": "images", "enabled": "true"})[0], 400)
        self.assertEqual(self.request({"revision": revision, "standard": {"description": "a" * 8192}})[0], 413)
        self.assertEqual(self.request(), (200, before))

    def test_two_clients_cannot_overwrite_each_other(self):
        _, before = self.request()
        jobs = [{"revision": before["revision"], "rule": rule, "enabled": False} for rule in ("duplicate", "images")]
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(self.request, jobs))
        self.assertEqual(sorted(code for code, _ in responses), [200, 409])
        _, after = self.request()
        self.assertEqual(after["revision"], before["revision"] + 1)
        self.assertEqual(len(after["disabled_rules"]), 1)
