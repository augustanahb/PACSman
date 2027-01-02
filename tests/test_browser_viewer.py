import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "desktop"))
import browser_viewer  # noqa: E402

STUDY = {"accession": "TEST123", "automatic": False}


class PagesTests(unittest.TestCase):
    def setUp(self):
        self.released = []
        self.pages = browser_viewer.Pages(lambda study, cache: self.released.append(study))

    def test_a_ticket_works_once_and_not_for_long(self):
        ticket = self.pages.open(STUDY, False)
        self.assertEqual(self.pages.redeem(ticket), STUDY)
        self.assertIsNone(self.pages.redeem(ticket))
        old = self.pages.open(STUDY, False)
        self.pages.tickets[old] = time.monotonic() - 61, STUDY
        self.assertIsNone(self.pages.redeem(old))

    def test_an_open_tab_gets_the_next_study(self):
        first, second = self.pages.connect("a"), self.pages.connect("b")
        self.assertIsNone(self.pages.open(STUDY, False))
        self.assertTrue(first.empty())
        self.assertEqual(second.get_nowait(), STUDY)
        self.assertTrue(self.pages.open(STUDY, True))
        self.pages.disconnect("a")
        self.pages.disconnect("b")
        self.assertTrue(self.pages.open(STUDY, False))

    def test_copies_go_once_no_tab_holds_them(self):
        for page in "ab":
            self.pages.connect(page)
            self.pages.hold(page, {("1.2", "c"), ("1." + page, "c")})
        self.pages.hold("a", set())
        self.assertEqual(self.released, ["1.a"])
        self.pages.disconnect("b")
        self.assertFalse(self.pages.sweep())
        self.assertEqual(self.released, ["1.a"])
        self.pages.pages["b"]["left"] -= browser_viewer.GONE_SECONDS
        self.pages.sweep()
        self.assertCountEqual(self.released, ["1.a", "1.2", "1.b"])
        self.pages.disconnect("a")
        self.pages.pages.clear()
        self.assertFalse(self.pages.sweep())
        self.pages.last_seen -= browser_viewer.IDLE_SECONDS + 1
        self.assertTrue(self.pages.sweep())


@unittest.skipUnless((browser_viewer.assets() / "index.html").is_file(), "Run node rust/stage-viewer.mjs --browser first.")
class ViewerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.data = Path(folder.name).resolve() / "PACSman" / "Companion"
        cls.data.mkdir(parents=True)
        cls.viewer = browser_viewer.Viewer(cls.data)
        cls.viewer.start()
        cls.addClassCleanup(cls.viewer.stop)
        deadline = time.monotonic() + 30
        while not (cls.data / browser_viewer.CONNECTION).is_file():
            if time.monotonic() > deadline:
                raise AssertionError("The viewer did not start.")
            time.sleep(.1)
        connection = json.loads((cls.data / browser_viewer.CONNECTION).read_text())
        cls.secret, cls.origin = connection["secret"], f"http://127.0.0.1:{connection['port']}"

    def ask(self, path, body=None, **headers):
        headers = {name.replace("_", "-"): value for name, value in headers.items()}
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.origin + path, data, {"Content-Type": "application/json", **headers})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=10) as response:
                return response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.read(), error.headers

    def ticket(self):
        status, body, _ = self.ask("/api/browser/open", {**STUDY, "newTab": True}, X_PACSman_Companion=self.secret)
        self.assertEqual(status, 200)
        return json.loads(body)["ticket"]

    def test_serves_only_the_viewer(self):
        status, body, headers = self.ask("/")
        self.assertEqual(status, 200)
        self.assertIn(b"browser-tab.js", body)
        self.assertEqual(len(headers.get_all("Content-Security-Policy")), 1)
        self.assertIn("frame-ancestors 'self'", headers["Content-Security-Policy"])
        for path in ("/../companion.py", "/%2e%2e/companion.py", "/desktop/companion.py", "/browser.json"):
            self.assertEqual(self.ask(path)[0], 403, path)

    def test_only_the_native_host_opens_studies(self):
        body = {**STUDY, "newTab": True}
        self.assertEqual(self.ask("/api/browser/open", body)[0], 403)
        self.assertEqual(self.ask("/api/browser/open", body, X_PACSman_Companion="0" * 64)[0], 403)
        for origin in (self.origin, "null", "https://example.com"):
            self.assertEqual(self.ask("/api/browser/open", body, X_PACSman_Companion=self.secret, Origin=origin)[0], 403)
        self.assertEqual(self.ask("/api/browser/open", body, X_PACSman_Companion=self.secret, Host="example.com")[0], 403)
        for wrong in ({}, {**body, "accession": "A/B"}, {**body, "accession": 1}, {**body, "automatic": "yes"}, []):
            self.assertEqual(self.ask("/api/browser/open", wrong, X_PACSman_Companion=self.secret)[0], 400)

    def test_a_session_needs_a_ticket_and_this_page(self):
        ticket = {"ticket": self.ticket()}
        self.assertEqual(self.ask("/api/browser/session", ticket, Origin="https://example.com")[0], 403)
        self.assertEqual(self.ask("/api/browser/session", ticket)[0], 403)
        status, body, _ = self.ask("/api/browser/session", ticket, Origin=self.origin)
        self.assertEqual(status, 200)
        session = json.loads(body)
        self.assertEqual(session["study"], STUDY)
        self.assertEqual(self.ask("/api/browser/session", ticket, Origin=self.origin)[0], 403)
        self.assertEqual(self.ask("/api/settings")[0], 403)
        allowed = {"X_PACSman_Session": session["token"]}
        self.assertEqual(self.ask("/api/settings", **allowed)[0], 200)
        for path in ("/api/companion", "/api/downloads", "/api/download-location"):
            self.assertEqual(self.ask(path, **allowed)[0], 404, path)
        for path in ("/api/settings", "/api/companion", "/api/downloads/delete", "/api/download-jobs"):
            self.assertEqual(self.ask(path, {}, Origin=self.origin, **allowed)[0], 404, path)


if __name__ == "__main__":
    unittest.main()
