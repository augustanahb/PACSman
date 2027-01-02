from datetime import date, timedelta
from hashlib import sha256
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

from pydicom.dataset import Dataset
from pydicom.uid import ExplicitVRLittleEndian
from pynetdicom import AE, build_context, evt
from pynetdicom import sop_class as sop

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "desktop"), str(ROOT / "tests")]
import browser_viewer  # noqa: E402
from test_gateway import free_port, instance  # noqa: E402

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
class ViewerTestCase(unittest.TestCase):
    @classmethod
    def connect(cls):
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
        except ConnectionError:  # Windows can report the closed connection before the refusal arrives.
            return 403, b"", {}

    def ticket(self):
        status, body, _ = self.ask("/api/browser/open", {**STUDY, "newTab": True}, X_PACSman_Companion=self.secret)
        self.assertEqual(status, 200)
        return json.loads(body)["ticket"]


class ViewerTests(ViewerTestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.data = Path(folder.name).resolve() / "PACSman" / "Companion"
        cls.data.mkdir(parents=True)
        cls.viewer = browser_viewer.Viewer(cls.data)
        cls.viewer.start()
        cls.addClassCleanup(cls.viewer.stop)
        cls.connect()

    def test_serves_only_the_viewer(self):
        status, body, headers = self.ask("/")
        self.assertEqual(status, 200)
        self.assertIn(b"browser-tab.js", body)
        self.assertEqual(len(headers.get_all("Content-Security-Policy")), 1)
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        for path in ("/../companion.py", "/%2e%2e/companion.py", "/desktop/companion.py", "/browser.json",
                     "/desktop/search.html", "/desktop/search.js", "/desktop/downloads.html"):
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
        for path in ("/api/companion", "/api/downloads", "/api/download-location", "/api/stored-studies",
                     "/api/shared-cache/studies", "/api/download-jobs"):
            self.assertEqual(self.ask(path, **allowed)[0], 404, path)
        for path in ("/api/settings", "/api/companion", "/api/downloads/delete", "/api/download-jobs"):
            self.assertEqual(self.ask(path, {}, Origin=self.origin, **allowed)[0], 404, path)


class MoveTests(ViewerTestCase):
    """A PACS that uses C-MOVE, which sends Companion's own downloads slowly."""
    RECENT, OLD, STRANGER, DOWNLOADED = (f"1.2.826.0.1.3680043.10.543.{number}" for number in (21, 22, 23, 24))
    PATIENTS = {RECENT: "DEMO", OLD: "DEMO", STRANGER: "OTHER", DOWNLOADED: "DEMO"}

    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.data = Path(folder.name).resolve() / "PACSman" / "Companion"
        cls.data.mkdir(parents=True)
        cls.studies = {study: [instance(study, 1, number) for number in range(1, count + 1)]
                       for study, count in ((cls.RECENT, 120), (cls.OLD, 10), (cls.STRANGER, 1), (cls.DOWNLOADED, 4))}
        # What PACSman on this PC downloaded, in a folder that Companion may only read.
        cls.downloads = Path(folder.name).resolve() / "PACSman Studies"
        series = (cls.downloads / "Demo_DEMO" / "2026-01-01 120000" /
                  sha256(cls.studies[cls.DOWNLOADED][0].SeriesInstanceUID.encode()).hexdigest()[:16])
        series.mkdir(parents=True)
        for image in cls.studies[cls.DOWNLOADED]:
            image.save_as(series / (sha256(image.SOPInstanceUID.encode()).hexdigest()[:16] + ".dcm"), enforce_file_format=True)
        (series.parent / "download-summary-v1.json").write_text(json.dumps(
            {"study": cls.DOWNLOADED, "cache": "a" * 16, "instances": 4}))
        cls.sent = []
        listener = free_port()

        def find(event):
            request = event.identifier
            for study, images in cls.studies.items():
                day = date.today() - timedelta(days=0 if study == cls.RECENT else 30)
                first, _, last = (request.get("StudyDate") or "-").partition("-")
                if request.get("StudyInstanceUID") not in ("", None, study) or not (
                        (first or "0") <= f"{day:%Y%m%d}" <= (last or first or "9")):
                    continue
                row = Dataset()
                row.QueryRetrieveLevel, row.StudyInstanceUID = request.QueryRetrieveLevel, study
                if request.QueryRetrieveLevel == "STUDY":
                    row.StudyDate, row.StudyTime, row.PatientID = f"{day:%Y%m%d}", "120000", cls.PATIENTS[study]
                    # This PACS ignores the accession number in a search.
                    row.AccessionNumber = STUDY["accession"] if study == cls.OLD else "A" + study[-2:]
                    row.NumberOfStudyRelatedInstances = len(images)
                elif request.QueryRetrieveLevel == "SERIES":
                    row.SeriesInstanceUID, row.SeriesNumber = images[0].SeriesInstanceUID, 1
                    row.NumberOfSeriesRelatedInstances = len(images)
                else:
                    continue
                yield 0xFF00, row

        def move(event):
            study = event.identifier.StudyInstanceUID
            yield "127.0.0.1", listener, {"contexts": [build_context(sop.CTImageStorage, ExplicitVRLittleEndian)]}
            yield len(cls.studies[study])
            for image in cls.studies[study]:
                if study == cls.RECENT:
                    time.sleep(.05)
                cls.sent.append(study)
                yield 0xFF00, image

        pacs = AE(ae_title="DEMO_PACS")
        pacs.add_supported_context(sop.StudyRootQueryRetrieveInformationModelFind)
        pacs.add_supported_context(sop.StudyRootQueryRetrieveInformationModelMove)
        port = free_port()
        server = pacs.start_server(("127.0.0.1", port), block=False,
                                   evt_handlers=[(evt.EVT_C_FIND, find), (evt.EVT_C_MOVE, move)])
        cls.addClassCleanup(server.shutdown)
        (cls.data / "settings.json").write_text(json.dumps({
            "host": "127.0.0.1", "port": port, "ae_title": "DEMO_PACS", "retrieve": "C-MOVE", "local_ae": "CACHE",
            "listener_port": listener, "auto_update": False}))
        (cls.data / "downloads.json").write_text(json.dumps([str(cls.downloads)]))
        (cls.data / "stop").unlink(missing_ok=True)
        program = ("import sys; sys.path.insert(0, sys.argv[1]); import companion; from pathlib import Path; "
                   "data = Path(sys.argv[2]); companion.serve(data, type('Stop', (), {'wait': lambda self, seconds: "
                   "companion.time.sleep(seconds) or (data / 'stop').exists(), 'is_set': lambda self: False})())")
        cls.service = subprocess.Popen([sys.executable, "-c", program, str(ROOT / "desktop"), str(cls.data)])
        cls.addClassCleanup(cls.stop)

    @classmethod
    def stop(cls):
        (cls.data / "stop").touch()
        cls.service.wait(60)

    def until(self, check, seconds):
        deadline = time.monotonic() + seconds
        while not check():
            self.assertLess(time.monotonic(), deadline, self.status())
            time.sleep(.05)

    def status(self):
        try:
            return json.loads((self.data / "service-status.json").read_text())["status"]
        except (OSError, ValueError):
            return ""

    def test_a_tab_receives_a_study_while_companion_downloads(self):
        self.until(lambda: self.sent.count(self.RECENT) > 5, 30)
        (self.data / browser_viewer.REQUEST).touch()
        self.connect()
        token = json.loads(self.ask("/api/browser/session", {"ticket": self.ticket()}, Origin=self.origin)[1])["token"]

        def search(criteria):
            status, body, _ = self.ask("/dicomweb/studies?limit=200&order=newest" + criteria, X_PACSman_Session=token)
            return [study["0020000D"]["Value"][0] for study in json.loads(body)] if status == 200 else status

        def retrieve(study, **options):
            return self.ask("/api/retrieve", {"studies": [{"study": study, "patient": "DEMO"}], "temporary": True, **options},
                            Origin=self.origin, X_PACSman_Session=token)

        # Before the study from the RIS is found, nothing opens.
        self.assertEqual((retrieve(self.OLD)[0], search("&PatientID=DEMO")), (403, 403))
        self.assertEqual(search("&AccessionNumber=" + STUDY["accession"]), [self.OLD])
        # Only that study and the patient's others can be asked for, however the request is written.
        for criteria in ("", "&PatientName=*", "&PatientID=", "&PatientID=*", "&PatientID=OTHER", "&AccessionNumber=A23",
                         "&AccessionNumber=", "&AccessionNumber=*", "&PatientID=DEMO&PatientID=OTHER",
                         f"&PatientID=DEMO&StudyInstanceUID={self.STRANGER}", "&turn=a.1&PatientID=DEMO"):
            self.assertEqual(search(criteria), 403, criteria)
        self.assertEqual(retrieve(self.RECENT)[0], 403)
        self.assertCountEqual(search("&PatientID=DEMO"), [self.RECENT, self.OLD, self.DOWNLOADED])
        self.assertEqual((retrieve(self.STRANGER)[0], retrieve(self.OLD, temporary=False)[0]), (403, 403))
        for path in (f"/dicomweb/studies/{self.STRANGER}/metadata", f"/dicomweb/cache/{'0' * 16}/studies/{self.STRANGER}/progress"):
            self.assertEqual(self.ask(path, X_PACSman_Session=token)[0], 403)
        status, body, _ = retrieve(self.OLD)
        events = [json.loads(line) for line in body.splitlines()]
        self.assertEqual((status, [event["instances"] for event in events if "instances" in event]), (200, [10]), events)
        self.assertLess(self.sent.count(self.RECENT), 120)
        self.assertEqual(len(list((self.data / browser_viewer.FOLDER / "Session").glob("*/*/*/*.dcm"))), 10)
        # A study that PACSman downloaded does not come from the PACS again, and its folder stays as it was.
        before = {path: path.stat().st_mtime_ns for path in self.downloads.rglob("*")}
        events = [json.loads(line) for line in retrieve(self.DOWNLOADED)[1].splitlines()]
        opened = next(event for event in events if "instances" in event)
        self.assertEqual((opened["instances"], self.sent.count(self.DOWNLOADED)), (4, 0), events)
        path = f"/dicomweb/cache/{opened['cache']}/studies/{self.DOWNLOADED}/metadata"
        self.assertEqual(len(json.loads(self.ask(path, X_PACSman_Session=token)[1])), 4)
        # It stays readable when PACSman clears it meanwhile.
        self.until(lambda: len(list((self.data / browser_viewer.FOLDER / "Session").glob(f"*/{self.DOWNLOADED}/*/*.dcm"))) == 4, 20)
        self.assertEqual({path: path.stat().st_mtime_ns for path in self.downloads.rglob("*")}, before)
        # Companion goes on by itself afterwards.
        self.until(lambda: self.status().startswith("Idle · 1 studies"), 60)
        self.assertFalse((self.data / browser_viewer.RECEIVING).exists())


if __name__ == "__main__":
    unittest.main()
