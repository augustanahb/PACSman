"""Two simulated PCs: Companion caches and shares synthetic studies, and PACSman on the other PC opens them."""
import http.client
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, timedelta
from hashlib import sha256
from pathlib import Path
from threading import Event, Thread
from unittest import mock

import numpy
from pydicom.dataset import Dataset
from pydicom.uid import ExplicitVRLittleEndian
from pynetdicom import AE, build_context, evt
from pynetdicom import sop_class as sop

from test_gateway import GATEWAY, TOKEN, free_port, instance

sys.path.insert(0, str(GATEWAY.parent))
COMPANION_DATA = Path(tempfile.mkdtemp())
ENVIRONMENT = dict(os.environ)
os.environ.update(PACSMAN_COMPANION="1", PACSMAN_DATA=str(COMPANION_DATA), LOCALAPPDATA=str(COMPANION_DATA),
                  PACSMAN_GATEWAY_TOKEN="c" * 32, PACSMAN_SESSION_CACHE="")
import companion  # noqa: E402
import companion_settings  # noqa: E402
import gateway  # noqa: E402
import shared_cache  # noqa: E402
import study_share  # noqa: E402

# The gateway reads these once, on import. The other tests share this process and must not start in Companion mode.
os.environ.clear()
os.environ.update(ENVIRONMENT)

ROOT_UID = "1.2.826.0.1.3680043.10.543.8"
STUDIES = {}
SENT = []  # Images the PACS sent, as SOP Instance UIDs
NO_INVENTORY = set()
NO_COUNTS = set()  # Studies for which the PACS does not tell how many images a series has
COUNTED_ONLY = {}  # Objects the PACS counts and lists but never sends, such as unsupported ones
MOVE_PORT = []


def ct(study, number):
    ds = instance(study, 1, number)
    ds.PatientBirthDate, ds.PatientSex, ds.AccessionNumber = "19700101", "F", "A1"
    ds.StudyDate = date.today().strftime("%Y%m%d")
    ds.ImageOrientationPatient, ds.ImagePositionPatient = [1, 0, 0, 0, 1, 0], [0, 0, number]
    ds.Rows = ds.Columns = 64
    # A bright 2 x 2 pixel dot on noise. It must arrive exactly as it was sent.
    pixels = bytearray(os.urandom(64 * 64 * 2))
    pixels[4096:4100] = b"\xff\x07\xff\x07"
    ds.PixelData = bytes(pixels)
    return ds


def report(study, number=1):
    ds = instance(study, 8, number, sop.XRayRadiationDoseSRStorage)
    ds.StudyDate = date.today().strftime("%Y%m%d")
    return ds


def find(event):
    request = event.identifier
    wanted = request.get("StudyInstanceUID")
    if request.QueryRetrieveLevel == "STUDY":
        for study, images in STUDIES.items():
            if (not wanted or wanted == study) and images and request.get("ModalitiesInStudy", "") in ("", "CT"):
                row = Dataset()
                row.QueryRetrieveLevel, row.StudyInstanceUID = "STUDY", study
                row.StudyDate, row.StudyTime, row.PatientID = images[0].StudyDate, "120000", "DEMO"
                row.NumberOfStudyRelatedInstances = len(images) + COUNTED_ONLY.get(study, 0)
                yield 0xFF00, row
        return
    images = STUDIES.get(wanted, [])
    if request.QueryRetrieveLevel == "SERIES":
        if COUNTED_ONLY.get(wanted):
            row = Dataset()
            row.QueryRetrieveLevel, row.StudyInstanceUID, row.SeriesInstanceUID = "SERIES", wanted, wanted + ".9"
            row.SeriesNumber, row.NumberOfSeriesRelatedInstances = 9, COUNTED_ONLY[wanted]
            yield 0xFF00, row
        series = [ds.SeriesInstanceUID for ds in images]
        for uid in dict.fromkeys(series):
            row = Dataset()
            row.QueryRetrieveLevel, row.StudyInstanceUID, row.SeriesInstanceUID = "SERIES", wanted, uid
            row.SeriesNumber = 1
            if wanted not in NO_COUNTS:
                row.NumberOfSeriesRelatedInstances = series.count(uid)
            yield 0xFF00, row
        return
    if wanted in NO_INVENTORY:
        yield 0xA900, None
        return
    if request.SeriesInstanceUID == wanted + ".9":
        for number in range(COUNTED_ONLY[wanted]):
            row = Dataset()
            row.QueryRetrieveLevel, row.SOPInstanceUID, row.InstanceNumber = "IMAGE", f"{wanted}.9.{number}", number
            yield 0xFF00, row
        return
    for image in images:
        if image.SeriesInstanceUID != request.SeriesInstanceUID:
            continue
        row = Dataset()
        row.QueryRetrieveLevel, row.SOPInstanceUID, row.InstanceNumber = "IMAGE", image.SOPInstanceUID, image.InstanceNumber
        yield 0xFF00, row


def selection(event):
    wanted = event.identifier.get("SOPInstanceUID")
    wanted = [wanted] if isinstance(wanted, str) else wanted
    series = event.identifier.get("SeriesInstanceUID")
    chosen = [ds for ds in STUDIES.get(event.identifier.StudyInstanceUID, [])
              if (not wanted or ds.SOPInstanceUID in wanted) and series in (None, ds.SeriesInstanceUID)]
    SENT.extend(str(ds.SOPInstanceUID) for ds in chosen)
    return chosen


def get(event):
    chosen = selection(event)
    yield len(chosen)
    for ds in chosen:
        yield 0xFF00, ds


def move(event):
    yield "127.0.0.1", MOVE_PORT[0], {"contexts": [build_context(sop.CTImageStorage, ExplicitVRLittleEndian)]}
    yield from get(event)


def session_key(server, local):
    """The name of the folder for studies opened from this server, as gateway.cache_root() makes it."""
    endpoint = [server["host"], server["port"], server["ae_title"], local["ae_title"], gateway.CONFIG["model"], "session"]
    return sha256(json.dumps(endpoint).encode()).hexdigest()[:16]


def hang_up(handler, read):
    """Answer until read() raises, then close every connection without an answer, like a PC that was turned off."""
    try:
        handler.reply(200, read(handler.path) or b"")
    except ConnectionResetError:
        handler.close_connection = True


class NewestStudiesTests(unittest.TestCase):
    """A PACS can cut off a long answer without saying so, and send the oldest studies first."""

    def search(self, ages, cap, limit=200, **filters):
        asked = []
        today = date.today()
        listed = sorted((f"{today - timedelta(days=age):%Y%m%d}" if age is not None else "", number)
                        for number, age in enumerate(ages))

        def query(criteria, limit, server, weekdays, newest, replaced):
            asked.append(criteria.get("StudyDate"))
            first, _, last = (criteria.get("StudyDate") or "-").partition("-")
            found = [{"0020000D": {"Value": [f"1.{number}"]}, "00080020": {"Value": [day]}} for day, number in listed
                     if not criteria.get("StudyDate") or (day and first <= day <= (last or first))][:cap]
            return sorted(found, key=gateway.study_order, reverse=True)[:limit]
        with mock.patch.object(gateway, "query", query):
            found = gateway.newest_studies(filters, limit, None)
        return [item["00080020"]["Value"][0] for item in found], sorted((day for day, _ in listed), reverse=True), asked

    def test_a_busy_pacs_lists_the_newest_studies(self):
        ages = [age for age in range(1000) for _ in range(40)]
        for filters in ({}, {"ModalitiesInStudy": "CT"}, {"PatientName": "S*"}):
            found, listed, asked = self.search(ages, 100, **filters)
            self.assertEqual(found, listed[:200])
            self.assertLess(len(asked), 9)

    def test_every_study_of_a_small_pacs_is_listed(self):
        ages = [-3, 0, 5, 400, 400, 9000, None]
        for filters in ({}, {"PatientID": "A"}):
            found, listed, asked = self.search(ages, 100, **filters)
            self.assertEqual(found, listed)
            self.assertLess(len(asked), 14)

    def test_dates_that_were_chosen_are_kept(self):
        day = lambda age: f"{date.today() - timedelta(days=age):%Y%m%d}"
        ages = [age for age in range(60) for _ in range(20)]
        found, _, _ = self.search(ages, 100, StudyDate=f"{day(12)}-{day(6)}")
        self.assertEqual((len(found), found[0], found[-1]), (140, day(6), day(12)))
        found, _, asked = self.search(ages, 100, StudyDate=day(3))
        self.assertEqual((set(found), asked), ({day(3)}, [day(3)]))
        self.assertEqual(self.search(ages, 100, StudyDate=f"{day(1)}-{day(0)}")[2], [f"{day(1)}-{day(0)}"])

    def test_a_replaced_filter_search_stops(self):
        asked = []

        def query(criteria, limit, server, weekdays, newest, replaced):
            asked.append(criteria)
            if len(asked) == 2:
                gateway.search_replaced("b.9")  # Another patient list, which changes nothing here.
            if len(asked) == 3:
                gateway.search_replaced("a.2")
            return []
        with mock.patch.object(gateway, "query", query), mock.patch.dict(gateway.SEARCH_TURNS, clear=True):
            replaced = gateway.search_replaced("a.1")
            with self.assertRaises(gateway.Problem) as stopped:
                gateway.newest_studies({}, 200, None, False, replaced)
            self.assertEqual((stopped.exception.status, len(asked)), (409, 3))
            self.assertTrue(gateway.search_replaced("a.1")())  # It arrived after the newer one.
            self.assertFalse(gateway.search_replaced("")())


class SharedCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pacs = AE(ae_title="DEMO_PACS")
        for context in (sop.StudyRootQueryRetrieveInformationModelFind, sop.StudyRootQueryRetrieveInformationModelGet,
                        sop.StudyRootQueryRetrieveInformationModelMove):
            pacs.add_supported_context(context)
        for storage in (sop.CTImageStorage, sop.XRayRadiationDoseSRStorage):
            pacs.add_supported_context(storage, ExplicitVRLittleEndian, scu_role=False, scp_role=True)
        cls.pacs_port, cls.share_port = free_port(), free_port()
        MOVE_PORT.append(free_port())
        cls.pacs = pacs.start_server(("127.0.0.1", cls.pacs_port), block=False, evt_handlers=[
            (evt.EVT_C_FIND, find), (evt.EVT_C_GET, get), (evt.EVT_C_MOVE, move)])
        cls.settings = {**companion_settings.DEFAULTS, "host": "127.0.0.1", "port": cls.pacs_port, "ae_title": "DEMO_PACS",
                        "local_ae": "CACHE"}
        cls.share = study_share.StudyShare(gateway, COMPANION_DATA / "share.pem")
        cls.share.start(cls.share_port, "127.0.0.1")
        cls.code = study_share.load_identity(cls.share.identity)

        cls.folder = Path(tempfile.mkdtemp())
        for name in ("data", "session", "temp"):
            (cls.folder / name).mkdir()
        server = {"host": "127.0.0.1", "port": cls.pacs_port, "ae_title": "DEMO_PACS", "retrieve": "C-GET"}
        cls.config = {
            "local": {"ae_title": "RADIANT", "listener_port": MOVE_PORT[0]},
            "servers": [{**server, "id": "demo"}, {**server, "id": "move", "retrieve": "C-MOVE"},
                        {**server, "id": "last", "last_slices_first": True},
                        {**server, "id": "down", "port": free_port()}],
            "selected": "demo", "shared_cache": {"host": "127.0.0.1", "port": cls.share_port, "code": cls.code}}
        (cls.folder / "data" / "pacs.json").write_text(json.dumps(cls.config))
        temp = str(cls.folder / "temp")
        environment = dict(os.environ, PACSMAN_DATA=str(cls.folder / "data"), PACSMAN_GATEWAY_TOKEN=TOKEN,
                           PACSMAN_SESSION_CACHE=str(cls.folder / "session"), PACSMAN_TAURI="1",
                           LOCALAPPDATA=temp, TMPDIR=temp, TEMP=temp, TMP=temp)
        cls.gateway = subprocess.Popen([sys.executable, str(GATEWAY)], env=environment, stdout=subprocess.PIPE, text=True)
        cls.origin = cls.gateway.stdout.readline().split()[1]

    @classmethod
    def tearDownClass(cls):
        cls.gateway.terminate()
        cls.gateway.wait()
        cls.gateway.stdout.close()
        cls.share.stop()
        cls.pacs.shutdown()
        shutil.rmtree(cls.folder, ignore_errors=True)
        shutil.rmtree(COMPANION_DATA, ignore_errors=True)

    def setUp(self):
        STUDIES.clear()
        self.addCleanup(NO_INVENTORY.clear)

    def call(self, path, body=None):
        request = urllib.request.Request(self.origin + path, data=json.dumps(body).encode() if body is not None else None, headers={
            "X-PACSman-Session": TOKEN, "Origin": "https://tauri.localhost", "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()

    def sync(self):
        statuses = []
        companion.reconcile(gateway, self.settings, lambda: False, statuses.append)
        return statuses[-1]

    def cache_study(self, number, images=20):
        study = f"{ROOT_UID}.{number}"
        STUDIES[study] = [ct(study, n) for n in range(1, images + 1)]
        self.sync()
        SENT.clear()
        return study

    def open(self, study, server="demo"):
        output = self.call("/api/retrieve", {"server": server, "temporary": True, "progressive": True,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        events = [json.loads(line) for line in output.splitlines()]
        final = [event for event in events if "instances" in event or "error" in event][-1]
        return final, events

    def image(self, study, cache, ds):
        return self.call(f"/dicomweb/cache/{cache}/studies/{study}/series/{ds.SeriesInstanceUID}"
                         f"/instances/{ds.SOPInstanceUID}/file")

    def check_pixels(self, study, cache):
        for ds in STUDIES[study]:
            self.assertTrue(self.image(study, cache, ds).endswith(ds.PixelData))

    def open_in_background(self, study):
        pool = ThreadPoolExecutor(1)
        self.addCleanup(pool.shutdown)
        return pool.submit(self.open, study)

    def follow(self, study, ready):
        """Wait until the study's progress is as wanted, as the viewer sees it."""
        self.cache = session_key(self.config["servers"][0], self.config["local"])
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                state = json.loads(self.call(f"/dicomweb/cache/{self.cache}/studies/{study}/progress?offset=0"))
                if ready(state):
                    return state
            except urllib.error.HTTPError:
                pass  # The transfer has not started.
            time.sleep(.02)
        self.fail("The study did not get that far.")

    def test_cached_study_comes_from_the_cache_pc(self):
        study = self.cache_study(1)
        final, events = self.open(study)
        self.assertEqual((final.get("instances"), SENT), (20, []), final)
        self.assertTrue(any(event.get("source") == "cache" for event in events))
        self.check_pixels(study, final["cache"])
        progress = json.loads(self.call(f"/dicomweb/cache/{final['cache']}/studies/{study}/progress?offset=0"))
        self.assertEqual((len(progress["items"]), progress["error"], progress["total"]), (20, None, 20))

    def test_missing_images_come_from_the_pacs(self):
        for number, server in ((2, "demo"), (3, "move")):
            with self.subTest(server=server):
                study = self.cache_study(number)
                STUDIES[study] += [ct(study, n) for n in range(21, 41)]
                final, _ = self.open(study, server)
                self.assertEqual(final.get("instances"), 40, final)
                self.assertEqual(sorted(SENT), sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study][20:]))
                self.check_pixels(study, final["cache"])

    def test_missing_images_come_with_the_whole_study_if_the_pacs_cannot_list_them(self):
        study = self.cache_study(4)
        STUDIES[study].append(ct(study, 21))
        NO_INVENTORY.add(study)
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), len(SENT)), (21, 21), final)
        self.check_pixels(study, final["cache"])

    def test_damaged_or_lost_cache_files_come_from_the_pacs(self):
        study = self.cache_study(5)
        paths = sorted(self.share.directory(study).glob("*/*.dcm"))
        paths[0].write_bytes(b"damaged")
        listing = self.share.listing
        self.share.listing = lambda folder: listing(folder) + ["0" * 16 + "/" + "0" * 16 + ".dcm"]
        self.addCleanup(self.share.__dict__.pop, "listing")
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), len(SENT)), (20, 1), final)
        self.check_pixels(study, final["cache"])

    def test_images_open_before_the_copy_reaches_them(self):
        study = self.cache_study(20, images=60)
        read, last, asked = self.share.read, STUDIES[study][-1], []

        def slow(path):
            if path.endswith(".dcm"):
                asked.append(path)
                time.sleep(.3)
            return read(path)
        with mock.patch.object(self.share, "read", slow):
            opening = self.open_in_background(study)
            progress = self.follow(study, lambda state: len(state["items"]) == 60)
            self.assertFalse(progress["finished"])
            self.assertEqual(progress["received"], 60 - sum(progress["awaited"].values()))
            self.assertLess(progress["received"], 60)
            # The last image in line is copied first once the viewer asks for it.
            self.assertTrue(self.image(study, self.cache, last).endswith(last.PixelData))
            self.assertLess(len(asked), 40)
            final, _ = opening.result()
        self.assertEqual((final["instances"], SENT), (60, []))
        self.check_pixels(study, final["cache"])

    def test_many_images_come_in_one_reply(self):
        study = self.cache_study(42)
        final, _ = self.open(study)
        images = STUDIES[study][4::-1]
        names = [str(ds.SOPInstanceUID) for ds in images]
        path = f"/dicomweb/cache/{final['cache']}/studies/{study}/series/{images[0].SeriesInstanceUID}/files?instances="
        reply = self.call(path + ",".join([*names, study + ".404"]))
        files = []
        while reply:
            size = int.from_bytes(reply[:4], "little")
            files.append(reply[4:4 + size])
            reply = reply[4 + size:]
        self.assertEqual(files, [self.image(study, final["cache"], ds) for ds in images] + [b""])
        for wrong in ("../x", ",".join(names * 7)):
            with self.assertRaises(urllib.error.HTTPError):
                self.call(path + wrong)

    def test_the_series_on_screen_is_copied_first(self):
        files = [(series, number) for series in "abc" for number in range(4)]
        copies = gateway.SharedCopy(files)
        self.assertEqual(copies.next(), ("a", 0))
        copies.wait(("b", 2), 0)
        self.assertEqual([copies.next() for _ in range(5)], [("b", 2), ("b", 0), ("b", 1), ("b", 3), ("a", 1)])
        # Spare connections leave other series alone while the viewer reads, and go on soon after.
        copies.note_read(("b", 2))
        started = time.monotonic()
        self.assertEqual(copies.next(spare=True), ("a", 2))
        self.assertGreaterEqual(time.monotonic() - started, gateway.SHARED_COPY_PAUSE * .9)
        copies.note_read(("b", 2))
        copies.stop()
        self.assertIsNone(copies.next(spare=True))

    def test_mpr_can_start_without_series_counts_from_the_pacs(self):
        # Counts come from the copy only if the PACS confirms that the copy has the whole study.
        for number, missing in ((40, 0), (41, 1)):
            with self.subTest(missing=missing):
                study = self.cache_study(number, images=60)
                NO_COUNTS.add(study)
                self.addCleanup(NO_COUNTS.discard, study)
                STUDIES[study] += [ct(study, 61)] * missing
                read = self.share.read

                def slow(path):
                    if path.endswith(".dcm"):
                        time.sleep(.2)
                    return read(path)

                with mock.patch.object(self.share, "read", slow):
                    opening = self.open_in_background(study)
                    state = self.follow(study, lambda state: state["received"] >= 40)
                    self.assertFalse(state["finished"])
                    counts = {} if missing else {str(STUDIES[study][0].SeriesInstanceUID): 60}
                    self.assertEqual(state["series"], counts)
                    final, _ = opening.result()
                self.assertEqual(final["instances"], 60 + missing)
                self.check_pixels(study, final["cache"])

    def test_cache_pc_turned_off_while_reading_falls_back_to_the_pacs(self):
        study, off = self.cache_study(21, images=60), []
        # Saving the settings again forgets the failed connection.
        self.addCleanup(self.call, "/api/settings", self.config)
        read = self.share.read

        def fails(path):
            off.append(path)
            if len([path for path in off if path.endswith(".dcm")]) > 20:
                raise ConnectionResetError
            return read(path)
        with mock.patch.object(study_share.Handler, "do_GET", lambda handler: hang_up(handler, fails)):
            opening = self.open_in_background(study)
            self.follow(study, lambda state: len(state["items"]) == 60)
            # The viewer asks for an image that the cache PC can no longer deliver.
            for image in (STUDIES[study][-1], STUDIES[study][30]):
                self.assertTrue(self.image(study, self.cache, image).endswith(image.PixelData))
            final, _ = opening.result()
        self.assertEqual(final["instances"], 60)
        self.assertTrue(0 < len(SENT) < 60, len(SENT))
        self.check_pixels(study, final["cache"])

    def test_objects_the_pacs_never_sends_do_not_cause_a_second_download(self):
        study = self.cache_study(22)
        COUNTED_ONLY[study] = 3
        self.addCleanup(COUNTED_ONLY.clear)
        final, _ = self.open(study)
        self.assertEqual((final["instances"], SENT), (20, []))

    def test_other_studies_come_from_the_pacs(self):
        study = f"{ROOT_UID}.6"
        STUDIES[study] = [ct(study, n) for n in range(1, 6)]
        SENT.clear()
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), len(SENT)), (5, 5), final)

    def test_unreachable_pacs_opens_the_copy_with_a_warning(self):
        study = self.cache_study(7)
        final, events = self.open(study, "down")
        self.assertEqual(final.get("instances"), 20, final)
        self.assertIn("could not ask the PACS", " ".join(event.get("warning", "") for event in events))

    def test_a_saved_last_slices_first_setting_is_ignored(self):
        study = f"{ROOT_UID}.8"
        STUDIES[study] = [ct(study, n) for n in range(1, 6)]
        SENT.clear()
        final, events = self.open(study, "last")
        self.assertEqual(final.get("instances"), 5, final)
        self.assertNotIn("indexing", [event.get("phase") for event in events])
        self.assertEqual(SENT, [str(ds.SOPInstanceUID) for ds in STUDIES[study]])

    def update(self, study, server="demo"):
        """Get the images that arrived since, as the viewer does after it has opened a stored study."""
        output = self.call("/api/retrieve", {"server": server, "temporary": True,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        return [event for line in output.splitlines() if "instances" in (event := json.loads(line)) or "error" in event][-1]

    def watch_cache_pc(self):
        read, asked = self.share.read, []
        self.share.read = lambda path: (asked.append(path), read(path))[1]
        self.addCleanup(self.share.__dict__.pop, "read", None)
        return asked

    def check_index(self, study, cache):
        listed = json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/metadata?viewer=1"))
        self.assertEqual(sorted(item["00080018"]["Value"][0] for item in listed),
                         sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study]))

    def test_this_pc_comes_first_then_the_cache_pc_then_the_pacs(self):
        for number, server in ((900, "demo"), (901, "move")):
            with self.subTest(server=server):
                study = self.cache_study(number)
                final, _ = self.open(study, server)
                STUDIES[study] += [ct(study, n) for n in range(21, 31)]
                self.sync()
                STUDIES[study] += [ct(study, n) for n in range(31, 36)]
                SENT.clear()
                asked = self.watch_cache_pc()
                # What is stored here opens without the cache PC or the PACS.
                final, _ = self.open(study, server)
                self.assertEqual((final["instances"], asked, SENT), (20, [], []))
                final = self.update(study, server)
                self.assertEqual(final.get("instances"), 35, final)
                self.assertEqual(len([path for path in asked if path.endswith(".dcm")]), 10)
                self.assertEqual(sorted(SENT), sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study][30:]))
                self.check_pixels(study, final["cache"])
                self.check_index(study, final["cache"])
                del self.share.read

    def test_what_companion_stored_on_this_pc_comes_before_the_cache_pc(self):
        study = self.cache_study(903)
        stored = self.folder / "data" / "Companion" / "Studies" / "DEMO" / "CT"
        shutil.copytree(self.share.directory(study), stored)
        self.addCleanup(shutil.rmtree, stored)
        STUDIES[study] += [ct(study, n) for n in range(21, 26)]
        asked = self.watch_cache_pc()
        final, _ = self.open(study)
        self.assertEqual((final["instances"], asked, SENT), (20, [], []))
        final = self.update(study)
        self.assertEqual((final.get("instances"), len(SENT)), (25, 5), final)
        self.assertEqual([path for path in asked if path.endswith(".dcm")], [])
        self.check_pixels(study, final["cache"])

    def test_an_opened_study_stays_here_until_companion_has_it(self):
        study = self.cache_study(904)
        data = self.folder / "data" / "Companion"
        base = data / "Studies"
        base.mkdir(parents=True)
        self.addCleanup(shutil.rmtree, data)
        (data / "settings.json").write_text(json.dumps(self.settings))
        given = base / gateway.OPENED_ROOT / study

        def open_and_close():
            final, _ = self.open(study)
            self.check_pixels(study, final["cache"])
            time.sleep(1)
            for copy in (self.folder / "session").glob("*/" + study):
                shutil.rmtree(copy)
            return final["instances"]

        # Nothing stays while Companion is off.
        open_and_close()
        self.assertFalse(given.exists())
        with open(data / "companion.lock", "ab") as lock:
            self.assertTrue(companion_settings.claim(lock))
            open_and_close()
            self.assertEqual(gateway.count_objects(given), 20)
            asked = self.watch_cache_pc()
            self.assertEqual((open_and_close(), asked, SENT), (20, [], []))
            # Companion takes it over and gets only the new images.
            STUDIES[study] += [ct(study, n) for n in range(21, 24)]
            known = gateway.COMPANION_FOLDER
            self.addCleanup(setattr, gateway, "COMPANION_FOLDER", known)
            companion.reconcile(gateway, {**self.settings, "folder": str(base)}, lambda: False, lambda _: None)
            self.assertEqual(sorted(SENT), sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study][20:]))
            self.assertFalse(given.exists())
            self.assertEqual((open_and_close(), asked), (23, []))
            # An older study is not kept.
            old = f"{ROOT_UID}.905"
            STUDIES[old] = [ct(old, n) for n in range(1, 4)]
            for ds in STUDIES[old]:
                ds.StudyDate = (date.today() - timedelta(days=2)).strftime("%Y%m%d")
            self.open(old)
            time.sleep(1)
            self.assertFalse((given.parent / old).exists())

    def test_companion_sees_every_study_of_a_busy_day(self):
        times = [f"{n % 24:02}{n % 60:02}00" for n in range(500)]
        rows = [{"0020000D": {"Value": [f"1.2.{n}"]}, "00080020": {"Value": [date.today().strftime("%Y%m%d")]},
                 "00080030": {"Value": [clock]}} for n, clock in enumerate(times)]

        def query(criteria, limit, server, newest):
            first, last = criteria.get("StudyTime", "000000-235959").split("-")
            return [row for row in rows if criteria["ModalitiesInStudy"] == "CT" and criteria["StudyDate"]
                    == row["00080020"]["Value"][0] and first <= row["00080030"]["Value"][0] <= last][:200]
        with mock.patch.object(gateway, "query", query):
            self.assertEqual(len(companion.recent_studies(gateway, None)), 500)

    def test_a_large_study_does_not_hold_up_the_others(self):
        names = [f"1.2.3.{n}" for n in range(12)]
        release, done = Event(), []

        def retrieve(study, *_, **__):
            if study == names[-1]:
                self.assertTrue(release.wait(10))
            done.append(study)
            if len(done) == len(names) - 1:
                release.set()
        recent = {name: {"0020000D": {"Value": [name]}, "00080020": {"Value": ["20270101"]}} for name in names}
        with (mock.patch.object(companion, "recent_studies", lambda *_: recent),
              mock.patch.object(gateway, "retrieve_study", retrieve)):
            self.sync()
        self.assertEqual(len(done), len(names))

    def test_new_images_come_from_the_pacs_if_the_cache_pc_lacks_the_study(self):
        study = f"{ROOT_UID}.902"
        for listed in (True, False):
            with self.subTest(listed=listed):
                STUDIES[study] = [ct(study, n) for n in range(1, 11)]
                self.update(study)
                # One image was replaced, and two are new.
                STUDIES[study] = STUDIES[study][1:] + [ct(study, n) for n in range(11, 14)]
                SENT.clear()
                if not listed:
                    NO_INVENTORY.add(study)
                final = self.update(study)
                self.assertEqual((final.get("instances"), len(SENT)), (12, 3 if listed else 12), final)
                self.check_pixels(study, final["cache"])
                self.check_index(study, final["cache"])
                study += "0"

    def test_reports_are_removed_and_not_asked_for_again(self):
        study = f"{ROOT_UID}.910"
        SENT.clear()
        STUDIES[study] = [*(ct(study, n) for n in range(1, 21)), report(study)]
        self.sync()
        stored = self.share.directory(study)
        self.assertEqual((gateway.count_objects(stored), gateway.fetched_count(stored), len(SENT)), (20, 21, 21))
        # Companion does not get the study again, and neither does a PC that copies it.
        SENT.clear()
        self.sync()
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), SENT), (20, []), final)
        self.check_index_without_reports(study, final["cache"])
        entries = {"entries": [{"study": study, "cache": final["cache"]}]}
        self.assertEqual(json.loads(self.call("/api/downloads/newer", entries)), [])
        # Only new images come from the PACS. A new report is fetched once and removed as well.
        for listed in (True, False):
            with self.subTest(listed=listed):
                count = len(STUDIES[study])
                (NO_INVENTORY.discard if listed else NO_INVENTORY.add)(study)
                STUDIES[study] += [ct(study, count), report(study, count)]
                SENT.clear()
                self.assertEqual(json.loads(self.call("/api/downloads/newer", entries))[0]["images"], 2)
                final = self.update(study)
                images = [ds for ds in STUDIES[study] if ds.Modality == "CT"]
                self.assertEqual(final.get("instances"), len(images), final)
                if listed:
                    self.assertEqual(sorted(SENT), sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study][-2:]))
                self.check_index_without_reports(study, final["cache"])
                self.assertEqual(json.loads(self.call("/api/downloads/newer", entries)), [])
        # A report that the PACS deleted does not hide a new image.
        NO_INVENTORY.clear()
        STUDIES[study] = [ds for ds in images] + [ct(study, 90 + n) for n in range(4)]
        self.assertEqual(self.update(study).get("instances"), len(images) + 4)
        STUDIES[study].append(ct(study, 95))
        self.assertEqual(json.loads(self.call("/api/downloads/newer", entries))[0]["images"], 1)

    def check_index_without_reports(self, study, cache):
        listed = json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/metadata?viewer=1"))
        self.assertEqual(sorted(item["00080018"]["Value"][0] for item in listed),
                         sorted(str(ds.SOPInstanceUID) for ds in STUDIES[study] if ds.Modality == "CT"))

    def test_the_list_counts_removed_reports_as_stored(self):
        study = f"{ROOT_UID}.911"
        STUDIES[study] = [*(ct(study, n) for n in range(1, 6)), report(study)]
        self.sync()
        self.call("/api/retrieve", {"server": "demo", "studies": [{"study": study, "patient": "DEMO"}]})
        stored = json.loads(self.call("/api/stored-studies"))[study]
        self.share.listed = None  # The cache PC lists its studies anew only every few seconds.
        [shared] = [item for item in json.loads(self.call("/api/shared-cache/studies"))["studies"] if item["study"] == study]
        for item in (stored, shared):
            self.assertEqual((item["instances"], item["reports"], item["modalities"]), (5, 1, ["CT"]))

    def test_downloading_an_older_copy_removes_its_reports(self):
        study = f"{ROOT_UID}.912"
        STUDIES[study] = [*(ct(study, n) for n in range(1, 6)), report(study)]
        with mock.patch.object(gateway, "remove_reports"):
            self.sync()  # Stored by an earlier Companion.
        source = self.share.directory(study)
        gateway.viewer_metadata(source)
        self.assertEqual(gateway.count_objects(source), 6)
        # Once from the cache PC, and once from a Companion on this PC.
        final, _ = self.open(study)
        self.assertEqual(final.get("instances"), 5, final)
        shutil.rmtree(next((self.folder / "session").glob("*/" + study)))
        stored = self.folder / "data" / "Companion" / "Studies" / "DEMO" / "SR"
        shutil.copytree(source, stored)
        self.addCleanup(shutil.rmtree, stored)
        self.call("/api/download-jobs", {"server": "demo", "studies": [{"study": study, "patient": "DEMO"}]})
        for _ in range(100):
            job = next(job for job in json.loads(self.call("/api/download-jobs")) if job["study"] == study)
            if job["state"] in ("finished", "failed"):
                break
            time.sleep(.1)
        self.assertEqual((job["state"], job["completed"]), ("finished", 5), job)
        self.check_index_without_reports(study, job["cache"])

    def test_background_download_uses_the_cache_pc(self):
        study = self.cache_study(9)
        self.call("/api/download-jobs", {"server": "demo", "studies": [{"study": study, "patient": "DEMO"}]})
        for _ in range(100):
            job = next(job for job in json.loads(self.call("/api/download-jobs")) if job["study"] == study)
            if job["state"] in ("finished", "failed"):
                break
            time.sleep(.1)
        self.assertEqual((job["state"], job["completed"], SENT), ("finished", 20, []), job)

    def test_a_waiting_companion_update_lets_downloads_finish(self):
        for number in range(30, 36):
            STUDIES[f"{ROOT_UID}.{number}"] = [ct(f"{ROOT_UID}.{number}", n) for n in range(1, 4)]
        SENT.clear()
        # The update arrives as soon as the first downloads have started.
        companion.reconcile(gateway, self.settings, lambda: False, lambda _: None, pausing=lambda: bool(SENT))
        saved = [study for study in STUDIES if self.share.directory(study)]
        self.assertEqual(len(saved), 4)
        self.assertEqual({gateway.count_objects(self.share.directory(study)) for study in saved}, {3})
        companion.reconcile(gateway, self.settings, lambda: False, lambda _: None, pausing=lambda: True)
        self.assertEqual(len([study for study in STUDIES if self.share.directory(study)]), 4)
        self.sync()
        self.assertEqual(len([study for study in STUDIES if self.share.directory(study)]), 6)

    def test_companion_without_background_downloads(self):
        kept = self.cache_study(37)
        new = f"{ROOT_UID}.38"
        STUDIES[new] = [ct(new, n) for n in range(1, 4)]
        statuses = []
        companion.reconcile(gateway, {**self.settings, "download": False}, lambda: False, statuses.append)
        self.assertEqual(SENT, [])
        self.assertIsNotNone(self.share.directory(kept))
        self.assertIsNone(self.share.directory(new))
        self.assertTrue(statuses[-1].startswith("On · background downloads are off · "), statuses)
        # Settings from before this choice existed go on downloading.
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        (folder / companion_settings.SETTINGS_NAME).write_text('{"host": "127.0.0.1"}')
        self.assertTrue(companion_settings.load_settings(folder)["download"])
        self.sync()
        self.assertIsNotNone(self.share.directory(new))

    def test_companion_knows_when_another_pc_reads_a_study(self):
        study = self.cache_study(36)
        self.share.used_at = None
        self.call("/api/stored-studies")
        self.assertFalse(self.share.used_within(60))
        self.open(study)
        self.assertTrue(self.share.used_within(60))
        self.share.used_at -= 61
        self.assertFalse(self.share.used_within(60))

    def test_companion_updates_a_study_cached_during_the_scan(self):
        study = self.cache_study(10)
        old = self.share.directory(study)
        STUDIES[study].append(ct(study, 21))
        self.sync()
        self.assertFalse(old.exists())
        self.assertEqual(gateway.count_objects(self.share.directory(study)), 21)
        SENT.clear()
        self.sync()
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), SENT), (21, []), final)

    def test_companion_keeps_the_newest_studies_that_fit(self):
        restored = mock.patch.dict(self.settings)
        restored.start()
        self.addCleanup(restored.stop)
        older = self.cache_study(98)
        for ds in STUDIES[older]:
            ds.StudyDate = (date.today() - timedelta(days=1)).strftime("%Y%m%d")
        self.assertIsNotNone(self.share.directory(older))
        size = companion.tree_bytes(self.share.directory(older))
        # There is no room for two studies. The new one needs the older one's place.
        self.settings["storage"] = size * 1.9 / 2 ** 30
        newest = f"{ROOT_UID}.99"
        STUDIES[newest] = [ct(newest, n) for n in range(1, 21)]
        self.sync()
        kept = self.share.directory(newest)
        self.assertIsNotNone(kept)
        self.assertIsNone(self.share.directory(older))
        # The older one is tried once more at most, and then not again while it cannot fit.
        self.assertIn("storage limit reached", self.sync())
        with mock.patch.object(gateway, "retrieve_study") as retrieve:
            for _ in range(2):
                self.assertIn("storage limit reached", self.sync())
        retrieve.assert_not_called()
        self.assertEqual(self.share.directory(newest), kept)
        # It comes back when there is room.
        self.settings["storage"] = 1
        self.sync()
        self.assertIsNotNone(self.share.directory(older))

    def test_worklist_replaces_an_incomplete_companion_copy(self):
        study = self.cache_study(14)
        copy = self.share.directory(study)
        key = gateway.stored_study_key(copy)[1]
        # This PC runs Companion too, and its copy is from before the last images arrived.
        shutil.copytree(copy, self.folder / "data" / "Companion" / "Studies" / copy.relative_to(gateway.companion_root()))
        entries = [{"study": study, "cache": key}]
        opened, _ = self.open(study)
        self.assertEqual(opened["cache"], key)
        # An open study stays readable when Companion clears it, and goes when it is closed.
        held = self.folder / "session" / key / study
        deadline = time.monotonic() + 10
        while not held.is_dir():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.05)
        self.assertEqual(next(held.rglob("*.dcm")).stat().st_nlink, 2)  # It takes no space of its own.
        here = self.folder / "data" / "Companion" / "Studies" / copy.relative_to(gateway.companion_root())
        cleared = here.with_name("cleared")
        here.rename(cleared)
        self.check_pixels(study, key)
        self.assertNotIn(study, [item["study"] for item in json.loads(self.call("/api/downloads"))])
        cleared.rename(here)
        self.assertEqual(json.loads(self.call("/api/downloads/newer", {"entries": entries})), [])
        STUDIES[study].append(ct(study, 21))
        newer = json.loads(self.call("/api/downloads/newer", {"entries": entries}))
        self.assertEqual([(item["study"], item["images"]) for item in newer], [(study, 1)])
        output = self.call("/api/retrieve", {"server": "demo", "temporary": True,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        final = [event for event in map(json.loads, output.splitlines()) if "instances" in event][-1]
        self.assertEqual(final["instances"], 21)
        self.check_pixels(study, final["cache"])

    def test_cache_folder_can_be_changed(self):
        study = self.cache_study(15)
        old = gateway.companion_root()
        keep = old / "notes.txt"
        keep.write_text("not ours")
        chosen = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, chosen, True)
        original = self.settings
        self.addCleanup(setattr, type(self), "settings", original)
        updated = companion_settings.choose_folder(gateway, original, str(chosen))
        type(self).settings = {**original, **updated}
        self.sync()
        location = self.share.directory(study)
        self.assertTrue(location.is_relative_to(chosen / companion_settings.FOLDER_NAME))
        # Moved, not downloaded again, and nothing else in the old folder was touched.
        self.assertEqual((SENT, list(old.iterdir())), ([], [keep]))
        final, _ = self.open(study)
        self.assertEqual((final.get("instances"), SENT), (20, []), final)
        self.check_pixels(study, final["cache"])

        # PACSman on the cache PC finds the new folder in Companion's settings.
        settings = self.folder / "data" / "Companion" / "settings.json"
        settings.parent.mkdir(exist_ok=True)
        settings.write_text(json.dumps(updated))
        self.addCleanup(settings.unlink)
        self.assertIn(study, json.loads(self.call("/api/stored-studies")))

        for bad in (str(location), str(chosen / "missing"), "relative"):
            with self.assertRaises((OSError, ValueError)):
                companion_settings.choose_folder(gateway, self.settings, bad)
        back = companion_settings.choose_folder(gateway, self.settings, "")
        self.assertEqual((back["folder"], back["previous_folders"]), ("", [str(chosen / companion_settings.FOLDER_NAME)]))
        type(self).settings = {**original, **back}
        self.sync()
        self.assertTrue(self.share.directory(study).is_relative_to(old))
        self.assertFalse((chosen / companion_settings.FOLDER_NAME).exists())
        self.assertEqual(SENT, [])
        keep.unlink()
        type(self).settings = original

    def test_worklist_lists_the_cache_pc_without_companion_here(self):
        study = self.cache_study(16)
        self.share.listed = None
        listing = json.loads(self.call("/api/shared-cache/studies"))
        self.assertEqual((listing["configured"], listing["error"]), (True, None))
        entry = next(item for item in listing["studies"] if item["study"] == study)
        self.assertEqual((entry["instances"], entry["shared"], entry["modalities"]), (20, True, ["CT"]))
        self.assertEqual(entry["00100020"]["Value"], ["DEMO"])
        # The key of the copy on the other PC means nothing here.
        self.assertNotIn("cache", entry)
        final, _ = self.open(study, "")
        self.assertEqual((final.get("instances"), SENT), (20, []), final)

        # A study that Companion also keeps on this PC is listed once.
        copy = self.share.directory(study)
        own = self.folder / "data" / "Companion" / "Studies" / copy.relative_to(gateway.companion_root())
        shutil.copytree(copy, own)
        self.addCleanup(shutil.rmtree, own)
        self.assertNotIn(study, [item["study"] for item in json.loads(self.call("/api/shared-cache/studies"))["studies"]])

    def test_search_can_tell_which_studies_are_stored_here(self):
        study = self.cache_study(17)
        self.assertNotIn(study, json.loads(self.call("/api/stored-studies")))
        self.open(study)  # Opening keeps only a temporary copy.
        self.assertNotIn(study, json.loads(self.call("/api/stored-studies")))
        self.call("/api/retrieve", {"server": "demo", "studies": [{"study": study, "patient": "DEMO"}]})
        stored = json.loads(self.call("/api/stored-studies"))[study]
        self.assertEqual(stored["instances"], 20)
        # The patient list shows a stored study with the same columns when the PACS cannot be reached.
        [shared] = [item for item in json.loads(self.call("/api/shared-cache/studies"))["studies"] if item["study"] == study]
        for item in (stored, shared):
            self.assertLessEqual({"00080020", "00080050", "00100020", "00100030", "00100040", "modalities"}, item.keys())

    def test_worklist_explains_an_old_companion(self):
        read = self.share.read
        self.share.read = lambda path: None if path == "/v1/studies" else read(path)
        self.addCleanup(self.share.__dict__.pop, "read")
        listing = json.loads(self.call("/api/shared-cache/studies"))
        self.assertIn("Update PACSman on the cache PC", listing["error"])

    def test_cache_pc_off_falls_back_to_the_pacs(self):
        study = self.cache_study(11)
        self.share.stop()
        try:
            started = time.monotonic()
            final, _ = self.open(study)
            self.assertEqual((final.get("instances"), len(SENT)), (20, 20), final)
            self.assertLess(time.monotonic() - started, 8)
        finally:
            self.share.start(self.share_port, "127.0.0.1")
            # Saving the settings again forgets the failed connection.
            saved = json.loads(self.call("/api/settings", self.config))
        self.assertEqual(saved["shared_cache"]["code"], self.code)

    def test_images_are_compressed_without_loss(self):
        rows = numpy.arange(512, dtype="<i2")
        smooth = (rows[:, None] + rows - 1024).astype("<i2").tobytes()
        extremes = numpy.array([0, 65535, 0, 32768, 32767, 1], "<u2").tobytes()
        for data in (b"", b"\0", b"abc", smooth, smooth + b"x", extremes, os.urandom(100001)):
            self.assertEqual(shared_cache.decode(shared_cache.encode(data), len(data)), data)
        self.assertLess(len(shared_cache.encode(smooth)), len(smooth) / 10)
        for size in (len(smooth) - 2, len(smooth) + 2):
            with self.assertRaises(ValueError):
                shared_cache.decode(shared_cache.encode(smooth), size)

        study = f"{ROOT_UID}.23"
        STUDIES[study] = [ct(study, n) for n in range(1, 21)]
        for image in STUDIES[study]:
            image.Rows = image.Columns = 512
            image.PixelData = smooth
        self.sync()
        SENT.clear()
        final, _ = self.open(study)
        self.assertEqual((final["instances"], SENT), (20, []))
        self.check_pixels(study, final["cache"])
        entry = json.loads((self.folder / "data" / "shared-cache.log").read_text().splitlines()[-1])
        self.assertLess(entry["network_megabytes"], entry["megabytes"])
        self.assertNotIn(study, json.dumps(entry))

    def test_compression_is_used_only_where_it_is_faster(self):
        for slower in (True, False):
            coding, chosen = shared_cache.Coding(), []
            for _ in range(200):
                compressed = coding.choose()
                chosen.append(compressed)
                coding.record(compressed, 2 if compressed == slower else 1, 100)
            self.assertLess(chosen[20:].count(slower), 10)
            self.assertGreater(chosen[20:].count(slower), 0)
            # The network changes: the choice follows.
            for _ in range(1000):
                compressed = coding.choose()
                chosen.append(compressed)
                coding.record(compressed, 1 if compressed == slower else 2, 100)
            self.assertGreater(chosen[-100:].count(slower), 90)

    def test_changed_image_is_not_accepted(self):
        study = self.cache_study(24)
        encode = shared_cache.encode
        with mock.patch.object(study_share, "encode", lambda data: encode(data[:-2] + b"\1\1")[:len(data) // 2]):
            final, _ = self.open(study)
        self.assertEqual(final["instances"], 20)
        self.assertGreater(len(SENT), 0)  # The ones that were not compressed are fine.
        self.check_pixels(study, final["cache"])

    def test_cache_pc_is_reached_by_ipv4(self):
        asked = []

        def lookup(host, port, family=0, kind=0, *_):
            if host != "cache-pc":
                return find_address(host, port, family, kind)
            asked.append(family)
            return [(family, kind, 6, "", (ip, port)) for ip in ("127.0.0.2", "127.0.0.1")]
        find_address = socket.getaddrinfo
        cache = shared_cache.SharedCache("cache-pc", self.share_port, self.code)
        with mock.patch.object(shared_cache.socket, "getaddrinfo", lookup):
            for _ in range(2):
                with closing(cache.connection()) as connection:
                    self.assertIn("studies", cache.read_json(connection, "/v1/status"))
        self.assertEqual(asked, [socket.AF_INET])  # The second connection needs no lookup.
        self.assertEqual(cache.known, {"cache-pc": "127.0.0.1"})

    def test_verify_explains_what_is_wrong(self):
        self.cache_study(12)

        def check(**changes):
            return json.loads(self.call("/api/shared-cache/check", {**self.config["shared_cache"], **changes}))

        self.assertTrue(check()["ok"], check())
        self.assertRegex(check()["message"], r"^Connected in \d\.\d s\. .* Copy speed: \d+ MB/s of images, \d+ MB/s on the network\.")
        self.assertTrue(check(code=self.code.replace("-", " ").lower())["ok"])
        first = "B" if self.code[0] != "B" else "C"
        self.assertIn("refused the pairing code", check(code=first + self.code[1:])["message"])
        middle = "B" if self.code[25] != "B" else "C"
        self.assertIn("does not match", check(code=self.code[:25] + middle + self.code[26:])["message"])
        self.assertIn("Could not reach", check(port=free_port())["message"])

    def test_share_only_answers_paired_reads(self):
        study = self.cache_study(13)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname, context.verify_mode = False, ssl.CERT_NONE

        def ask(path, headers, method="GET"):
            connection = http.client.HTTPSConnection("127.0.0.1", self.share_port, timeout=5, context=context)
            try:
                connection.request(method, path, headers=headers)
                return connection.getresponse().status
            finally:
                connection.close()

        paired = {"Authorization": "Bearer " + self.code.replace("-", "")[:16]}
        self.assertEqual(ask(f"/v1/studies/{study}", paired), 200)
        self.assertEqual(ask(f"/v1/studies/{study}", {}), 403)
        self.assertEqual(ask(f"/v1/studies/{study}", {"Authorization": "Bearer é".encode()}), 403)
        self.assertEqual(ask(f"/v1/studies/{study}/../../share.pem", paired), 404)
        self.assertEqual(ask(f"/v1/studies/{study}", paired, "POST"), 501)
        # A client that connects and says nothing must not hold up the others.
        with socket.create_connection(("127.0.0.1", self.share_port)):
            self.assertEqual(ask("/v1/status", paired), 200)

    def test_new_code_shuts_out_the_old_one(self):
        path = COMPANION_DATA / "other.pem"
        old = study_share.load_identity(path)
        self.assertEqual(study_share.load_identity(path), old)
        study_share.create_identity(path)
        new = study_share.load_identity(path)
        self.assertNotEqual((old[:19], old[-19:]), (new[:19], new[-19:]))
        self.assertEqual(shared_cache.clean_code(new), new)

    def refused(self, path, body):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.call(path, body)
        with caught.exception as error:
            return json.loads(error.read())["error"]

    def test_pacsman_changes_companion_settings(self):
        """The settings screen starts from PACSman's own PACS connection, and only offers what makes sense there."""
        data = self.folder / "data" / "Companion"
        self.addCleanup(shutil.rmtree, data, ignore_errors=True)
        pacs = json.loads(self.call("/api/settings"))
        self.addCleanup(self.call, "/api/settings", pacs)
        saved = lambda: json.loads((data / "settings.json").read_text())
        shown = json.loads(self.call("/api/companion"))
        self.assertEqual((shown["service"], shown["share"], shown["server"], shown["local_ae"], shown["code"]),
                         ("off", False, "demo", "RADIANT", ""))
        # Looking at the settings does not write any.
        self.assertFalse((data / "settings.json").exists())
        self.call("/api/companion", {})
        self.assertEqual((saved()["host"], saved()["port"], saved()["auto_update"], saved()["share"]),
                         ("127.0.0.1", self.pacs_port, True, False))
        shown = json.loads(self.call("/api/companion", {"interval": "30", "storage": "80", "share": True}))
        self.assertEqual((shown["interval"], shown["storage"], shown["share"]), (30, 80, True))
        for wrong in ({"interval": 0}, {"storage": 0}, {"interval": ""}, {"share": "yes"}, {"download": 1}, {"host": "10.0.0.1"},
                      {"folder": str(self.folder)}, {"share_port": 0}):
            self.refused("/api/companion", wrong)
        self.assertEqual(saved()["interval"], 30)
        # The PACS sends C-MOVE images to one address for each AE Title, and PACSman already has this one.
        self.assertIn("AE Title of its own", self.refused("/api/companion", {"server": "move"}))
        self.call("/api/companion", {"server": "move", "local_ae": "CACHE"})
        self.assertEqual((saved()["retrieve"], saved()["local_ae"]), ("C-MOVE", "CACHE"))
        self.call("/api/companion", {"server": "down"})
        # Editing that server in PACSman changes it here too. Other changes leave Companion's file alone.
        edited = json.loads(json.dumps(pacs))
        next(server for server in edited["servers"] if server["id"] == "down")["host"] = "localhost"
        self.call("/api/settings", edited)
        self.assertEqual((saved()["host"], saved()["local_ae"]), ("localhost", "CACHE"))
        # The code is the one that Companion itself shows.
        study_share.create_identity(data / "share.pem")
        self.assertEqual(json.loads(self.call("/api/companion"))["code"], study_share.load_identity(data / "share.pem"))
        self.assertEqual(json.loads(self.call("/api/companion/new-code", {}))["code"], "")
        self.call("/api/companion/check", {})
        self.assertTrue((data / companion_settings.CHECK_REQUEST).exists())
        with open(data / "companion.lock", "ab") as lock:
            self.assertFalse(json.loads(self.call("/api/companion"))["tray"])
            self.assertTrue(companion_settings.claim(lock))
            self.assertTrue(json.loads(self.call("/api/companion"))["tray"])

    def test_companion_service_follows_the_settings(self):
        """What the Windows service does, without Windows: it caches, shares and updates as the settings file says."""
        study = f"{ROOT_UID}.70"
        STUDIES[study] = [ct(study, n) for n in range(1, 4)]
        data = self.folder / "PACSman" / "Companion"
        data.mkdir(parents=True)
        studies, port = data / "Studies", free_port()
        settings = {**self.settings, "folder": str(studies), "share": True, "share_port": port, "auto_update": False}
        companion_settings.write_json(data / "settings.json", settings)
        environment, folder = dict(os.environ), gateway.COMPANION_FOLDER
        self.addCleanup(setattr, gateway, "COMPANION_FOLDER", folder)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(environment)))
        stopping, prepared, updates, installed = Event(), [], [], []
        stage = data / "update"

        def prepare_update(status):
            updates.append(status)
            stage.mkdir()
            return stage

        service = Thread(target=companion.serve, args=(data, stopping), kwargs={
            "prepare": prepared.append, "prepare_update": prepare_update, "start_install": installed.append, "poll": .05})

        def wait(check):
            deadline = time.monotonic() + 20
            while not check():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.05)

        def status():
            return json.loads((data / companion_settings.STATUS_FILE).read_text())["status"]

        def shared(port):
            try:
                cache = shared_cache.SharedCache("127.0.0.1", port, study_share.load_identity(data / "share.pem"))
                connection = cache.connection()
                try:
                    return cache.read_json(connection, "/v1/status")["studies"]
                finally:
                    connection.close()
            except shared_cache.SharedCacheError:
                return None

        # An older Companion still works with the studies, so the service waits for it.
        with open(data / "companion.lock", "ab") as lock:
            self.assertTrue(companion_settings.claim(lock))
            service.start()
            self.addCleanup(stopping.set)
            wait(lambda: (data / companion_settings.STATUS_FILE).exists() and status().startswith("Waiting"))
            # Neither at first nor after a change that it notices meanwhile, such as the new pairing code.
            for _ in range(5):
                self.assertIsNone(shared(port))
                time.sleep(.1)
        wait(lambda: status().startswith("Idle · 1 studies"))
        self.assertEqual(shared(port), 1)
        self.assertEqual(len(prepared), 1)
        # A new pairing code shuts out the old one at once, and a new port replaces the old one.
        study_share.create_identity(data / "share.pem")
        wait(lambda: shared(port) == 1)
        moved = free_port()
        companion_settings.write_json(data / "settings.json", {**settings, "share_port": moved})
        wait(lambda: shared(moved) == 1)
        self.assertIsNone(shared(port))
        # PACSman removes the key for a new code, and the service makes another.
        old = (data / "share.pem").read_bytes()
        (data / "share.pem").unlink()
        wait(lambda: (data / "share.pem").exists() and shared(moved) == 1)
        self.assertNotEqual((data / "share.pem").read_bytes(), old)
        # "Check now" finds a new study.
        study = f"{ROOT_UID}.71"
        STUDIES[study] = [ct(study, n) for n in range(1, 4)]
        (data / companion_settings.CHECK_REQUEST).touch()
        wait(lambda: shared(moved) == 2)
        self.assertEqual(updates, [])
        wait(lambda: status().startswith("Idle · 2 studies"))
        (data / companion_settings.UPDATE_REQUEST).touch()
        service.join(20)
        self.assertFalse(service.is_alive())
        self.assertEqual((installed, status()), ([stage], "Installing an update"))
        self.assertIsNone(shared(moved))


if __name__ == "__main__":
    unittest.main()
