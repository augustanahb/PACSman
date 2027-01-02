"""Run the real gateway against a synthetic PACS. No patient data."""
import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from uuid import uuid4

from imageio_ffmpeg import read_frames
from pydicom import dcmread
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian
from pynetdicom import AE, build_context, evt
from pynetdicom import sop_class as sop

GATEWAY = Path(__file__).resolve().parent.parent / "desktop" / "gateway.py"
ROOT_UID = "1.2.826.0.1.3680043.10.543.7"
TOKEN = "t" * 64
EXPORT_TOKEN = "e" * 64
STUDIES = {}
FAILING = set()
PARTIAL = {}  # Study UID: images sent before the transfer fails
SLOW = {}  # Study UID: seconds between images
FIND_DELAY = {}  # Study UID: seconds before the PACS answers a query


def instance(study, series, number, storage=sop.CTImageStorage):
    ds = Dataset()
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds.SOPClassUID = storage
    ds.SOPInstanceUID = f"{study}.{series}.{number}"
    ds.StudyInstanceUID = study
    ds.SeriesInstanceUID = f"{study}.{series}"
    ds.PatientName, ds.PatientID, ds.StudyDate, ds.StudyTime = "SYNTHETIC^DEMO", "DEMO", "20260101", "120000"
    ds.Modality = "CT" if storage == sop.CTImageStorage else "SR"
    ds.SeriesNumber, ds.InstanceNumber = series, number
    if ds.Modality == "CT":
        ds.Rows = ds.Columns = 16
        ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
        ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 12, 11, 1
        ds.PixelData = bytes(16 * 16 * 2)
    return ds


def find(event):
    study = event.identifier.StudyInstanceUID
    time.sleep(FIND_DELAY.get(study, 0))
    if event.identifier.QueryRetrieveLevel == "SERIES":
        series = [str(ds.SeriesInstanceUID) for ds in STUDIES.get(study, [])]
        for uid in dict.fromkeys(series):
            result = Dataset()
            result.QueryRetrieveLevel, result.StudyInstanceUID, result.SeriesInstanceUID = "SERIES", study, uid
            result.NumberOfSeriesRelatedInstances = series.count(uid)
            yield 0xFF00, result
        return
    result = Dataset()
    result.QueryRetrieveLevel = "STUDY"
    result.StudyInstanceUID = study
    result.NumberOfStudyRelatedInstances = len(STUDIES.get(study, []))
    yield 0xFF00, result


def get(event):
    study = event.identifier.StudyInstanceUID
    selected = STUDIES.get(study, [])
    yield len(selected)
    for sent, ds in enumerate(selected):
        if study in FAILING or sent == PARTIAL.get(study):
            yield 0xC000, None
            return
        time.sleep(SLOW.get(study, 0))
        yield 0xFF00, ds


LISTENER_PORT = []
ROGUE = []


def move(event):
    study = event.identifier.StudyInstanceUID
    selected = STUDIES.get(study, [])
    yield "127.0.0.1", LISTENER_PORT[0], {"contexts": [build_context(sop.CTImageStorage, ExplicitVRLittleEndian)]}
    yield len(selected)
    # While the move is active, an unknown sender on another address tries to add an image.
    stranger = AE(ae_title="STRANGER")
    stranger.add_requested_context(sop.CTImageStorage, ExplicitVRLittleEndian)
    association = stranger.associate("127.0.0.1", LISTENER_PORT[0], ae_title="RADIANT",
                                     bind_address=("127.0.0.2", 0))
    ROGUE.append(association.send_c_store(instance(study, 1, 99)).Status)
    association.release()
    for ds in selected:
        yield 0xFF00, ds


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pacs = AE(ae_title="DEMO_PACS")
        for context in (sop.StudyRootQueryRetrieveInformationModelFind, sop.StudyRootQueryRetrieveInformationModelGet,
                        sop.StudyRootQueryRetrieveInformationModelMove):
            pacs.add_supported_context(context)
        for storage in (sop.CTImageStorage, sop.BasicTextSRStorage):
            pacs.add_supported_context(storage, ExplicitVRLittleEndian, scu_role=False, scp_role=True)
        port = free_port()
        cls.pacs = pacs.start_server(("127.0.0.1", port), block=False,
                                     evt_handlers=[(evt.EVT_C_FIND, find), (evt.EVT_C_GET, get),
                                                   (evt.EVT_C_MOVE, move)])
        cls.folder = Path(tempfile.mkdtemp())
        for name in ("data", "session", "temp"):
            (cls.folder / name).mkdir()
        LISTENER_PORT.append(free_port())
        (cls.folder / "data" / "pacs.json").write_text(json.dumps({
            "local": {"ae_title": "RADIANT", "listener_port": LISTENER_PORT[0]},
            "servers": [{"id": "demo", "host": "127.0.0.1", "port": port, "ae_title": "DEMO_PACS",
                         "retrieve": "C-GET", "description": ""},
                        {"id": "move", "host": "127.0.0.1", "port": port, "ae_title": "DEMO_PACS",
                         "retrieve": "C-MOVE", "description": ""}],
            "selected": "demo", "model": "study"}))
        temp = str(cls.folder / "temp")
        environment = dict(os.environ, PACSMAN_DATA=str(cls.folder / "data"), PACSMAN_GATEWAY_TOKEN=TOKEN,
                           PACSMAN_EXPORT_TOKEN=EXPORT_TOKEN,
                           PACSMAN_SESSION_CACHE=str(cls.folder / "session"), PACSMAN_TAURI="1",
                           LOCALAPPDATA=temp, TMPDIR=temp, TEMP=temp, TMP=temp)
        cls.gateway = subprocess.Popen([sys.executable, str(GATEWAY)], env=environment,
                                       stdout=subprocess.PIPE, text=True)
        cls.origin = cls.gateway.stdout.readline().split()[1]

    @classmethod
    def tearDownClass(cls):
        cls.gateway.terminate()
        cls.gateway.wait()
        cls.gateway.stdout.close()
        cls.pacs.shutdown()
        shutil.rmtree(cls.folder, ignore_errors=True)

    def call(self, path, body=None):
        request = urllib.request.Request(
            self.origin + path, data=json.dumps(body).encode() if body else None,
            headers={"X-PACSman-Session": TOKEN, "X-PACSman-Export": EXPORT_TOKEN, "Origin": "https://tauri.localhost",
                     "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()

    def retrieve(self, study, temporary=True, server="demo"):
        output = self.call("/api/retrieve", {"server": server, "temporary": temporary,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        events = [json.loads(line) for line in output.splitlines()]
        final = [event for event in events if "instances" in event or "error" in event][-1]
        return final, [event["warning"] for event in events if "warning" in event]

    def images(self, study, cache):
        return len(json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/metadata?viewer=1")))

    def test_report_in_a_study_does_not_block_it(self):
        study = ROOT_UID + ".1"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        STUDIES[study].append(instance(study, 9, 1, sop.BasicTextSRStorage))
        for temporary in (True, False):
            final, _ = self.retrieve(study, temporary)
            self.assertEqual(final.get("instances"), 3, final)
            self.assertEqual(self.images(study, final["cache"]), 3)
            entries = {"entries": [{"study": study, "cache": final["cache"]}]}
            self.assertEqual(json.loads(self.call("/api/downloads/newer", entries)), [])
        self.assertFalse([path for name in ("session", "temp") for path in (self.folder / name).rglob("*.dcm")
                          if dcmread(path, specific_tags=["Modality", "StudyInstanceUID"]).Modality == "SR"
                          and study == dcmread(path).StudyInstanceUID])

    def test_a_viewer_can_follow_a_study_whose_report_is_removed(self):
        study = ROOT_UID + ".90"
        STUDIES[study] = [instance(study, 9, 1, sop.BasicTextSRStorage)] + [instance(study, 1, n) for n in range(1, 4)]
        cache, first = self.open_progressively(study)
        again = json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/progress?offset=0"))
        for snapshot in (first, again):  # The position in the list stays the same, which the viewer asks by.
            self.assertEqual((snapshot["finished"], snapshot["error"], len(snapshot["items"])), (True, None, 4))
            self.assertEqual(sum("0020000E" in item for item in snapshot["items"]), 3)

    def test_a_study_of_only_reports_is_kept(self):
        study = ROOT_UID + ".91"
        STUDIES[study] = [instance(study, 9, 1, sop.BasicTextSRStorage)]
        final, _ = self.retrieve(study, False)
        self.assertEqual(final.get("instances"), 1, final)

    def test_video_export_uses_the_chosen_frame_rate(self):
        study = ROOT_UID + ".160"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 31)]
        final, _ = self.retrieve(study)
        for fps in (5, 12, 30, 60):
            with self.subTest(fps=fps), tempfile.TemporaryDirectory() as folder:
                body = {"entries": [{"study": study, "cache": final["cache"]}], "folder": folder, "zip": False,
                        "format": "mp4", "fps": fps, "id": str(uuid4())}
                self.call("/api/downloads/export", body)
                video, = Path(folder).rglob("*.mp4")
                reader = read_frames(str(video))
                self.assertEqual(next(reader)["fps"], fps)
                # Every slice is in the video, whatever the speed.
                self.assertEqual(sum(1 for _ in reader), 30)
        for fps in (0, 61, "12", True):
            with self.subTest(fps=fps), self.assertRaises(urllib.error.HTTPError) as caught:
                self.call("/api/downloads/export", {**body, "fps": fps, "id": str(uuid4())})
            self.assertEqual(json.load(caught.exception)["error"], "Choose 1 to 60 frames per second.")

    def test_export_tells_how_far_it_is_and_can_be_canceled(self):
        study, count = ROOT_UID + ".161", 150
        STUDIES[study] = [instance(study, 1, n) for n in range(1, count + 1)]
        final, _ = self.retrieve(study)
        for export_format, zipped, cancel in (("dicom", False, False), ("dicom", True, False), ("dicom", True, True),
                                              ("jpeg", False, False), ("jpeg", True, True), ("mp4", False, True)):
            with self.subTest(format=export_format, zip=zipped, cancel=cancel), \
                    tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(1) as pool:
                key = str(uuid4())
                export = pool.submit(self.call, "/api/downloads/export", {
                    "entries": [{"study": study, "cache": final["cache"]}], "folder": folder, "zip": zipped,
                    "format": export_format, "fps": 12, "id": key})
                seen = []
                while not export.done():
                    state = json.loads(self.call("/api/downloads/export?id=" + key))
                    if state.get("stage") == "exporting":
                        self.assertEqual(state["total"], count)
                        seen.append(state["done"])
                        if cancel and state["done"]:
                            self.call("/api/downloads/export/cancel", {"id": key})
                self.assertTrue(any(0 < done < count for done in seen), seen)
                self.assertEqual(seen, sorted(seen))
                result = json.loads(export.result())
                if cancel:
                    self.assertEqual(result, {"canceled": True})
                    self.assertEqual(list(Path(folder).iterdir()), [])
                else:
                    self.assertEqual(result["instances"], count)
                    self.assertEqual(len([file for file in Path(folder).rglob("*") if file.is_file()]),
                                     1 if zipped else count)
                self.assertEqual(json.loads(self.call("/api/downloads/export?id=" + key)), {})

    def check_grown_study(self, study, temporary):
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        first, _ = self.retrieve(study, temporary)
        self.assertEqual(first.get("instances"), 3, first)
        STUDIES[study] += [instance(study, 1, n) for n in range(4, 7)]
        second, warnings = self.retrieve(study, temporary)
        self.assertEqual((second.get("instances"), warnings), (6, []), second)
        self.assertEqual(self.images(study, second["cache"]), 6)

    def test_opened_study_is_refreshed_when_it_grows(self):
        self.check_grown_study(ROOT_UID + ".2", True)

    def test_downloaded_study_is_refreshed_when_it_grows(self):
        self.check_grown_study(ROOT_UID + ".3", False)

    def test_failed_refresh_keeps_the_old_copy_and_says_so(self):
        study = ROOT_UID + ".4"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        self.retrieve(study)
        STUDIES[study].append(instance(study, 1, 4))
        FAILING.add(study)
        final, warnings = self.retrieve(study)
        self.assertEqual(final.get("instances"), 3, final)
        self.assertTrue(warnings and "now has 4" in warnings[-1], warnings)
        self.assertEqual(self.images(study, final["cache"]), 3)

    def test_background_download_refreshes_a_saved_study(self):
        study = ROOT_UID + ".5"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        self.retrieve(study, False)
        STUDIES[study] += [instance(study, 1, n) for n in range(4, 7)]
        self.call("/api/download-jobs", {"server": "demo", "studies": [{"study": study, "patient": "DEMO"}]})
        for _ in range(100):
            job = next(job for job in json.loads(self.call("/api/download-jobs")) if job["study"] == study)
            if job["state"] in ("finished", "failed"):
                break
            time.sleep(0.1)
        self.assertEqual((job["state"], job["completed"]), ("finished", 6), job)
        self.assertEqual(self.images(study, job["cache"]), 6)

    def test_failed_and_waiting_downloads_leave_the_list_separately(self):
        slow, failing = ROOT_UID + ".12", ROOT_UID + ".13"
        STUDIES[slow] = [instance(slow, 1, n) for n in range(1, 61)]
        STUDIES[failing] = [instance(failing, 1, 1)]
        SLOW[slow] = 0.1
        FAILING.add(failing)
        self.addCleanup(FAILING.discard, failing)

        def job(study):
            return next((job for job in json.loads(self.call("/api/download-jobs")) if job["study"] == study), None)

        def wait(study, state):
            for _ in range(150):
                if job(study)["state"] == state:
                    return
                time.sleep(0.1)
            self.fail(f"{state} expected: {job(study)}")

        def control(action, study=None):
            body = {"action": action, **({"id": job(study)["id"]} if study else {})}
            return json.loads(self.call("/api/download-jobs/control", body))

        self.call("/api/download-jobs", {"server": "demo", "studies": [
            {"study": study, "patient": "DEMO"} for study in (slow, failing)]})
        wait(slow, "running")
        self.assertEqual(control("remove", slow), {"cleared": 0})
        control("pause", slow)
        wait(slow, "paused")
        wait(failing, "failed")
        self.assertEqual(control("clear-failed"), {"cleared": 1})
        self.assertIsNone(job(failing))
        self.assertEqual(job(slow)["state"], "paused")
        self.assertEqual(control("remove", slow), {"cleared": 1})
        self.assertIsNone(job(slow))

    def test_move_accepts_the_pacs_and_refuses_strangers(self):
        study = ROOT_UID + ".6"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        final, _ = self.retrieve(study, server="move")
        self.assertEqual(final.get("instances"), 3, final)
        self.assertEqual(set(ROGUE), {0x0124})

    def test_newer_images_of_a_download(self):
        study = ROOT_UID + ".7"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        first, _ = self.retrieve(study, False)
        entries = [{"study": study, "cache": first["cache"]}]
        self.assertEqual(json.loads(self.call("/api/downloads/newer", {"entries": entries})), [])
        STUDIES[study] += [instance(study, 1, n) for n in range(4, 7)]
        newer = json.loads(self.call("/api/downloads/newer", {"entries": entries}))
        self.assertEqual(newer, [{"study": study, "server": "demo", "images": 3}])
        final, warnings = self.retrieve(study)
        self.assertEqual((final["instances"], final["cache"], warnings), (6, first["cache"], []))
        self.assertEqual(self.images(study, first["cache"]), 6)

    def test_saved_study_opens_without_waiting_for_the_pacs(self):
        for number, temporary in ((20, False), (21, True)):
            study = f"{ROOT_UID}.{number}"
            STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
            first, _ = self.retrieve(study, temporary)
            STUDIES[study].append(instance(study, 1, 4))
            FIND_DELAY[study] = 3
            started = time.monotonic()
            events = [json.loads(line) for line in self.call("/api/retrieve", {
                "server": "demo", "temporary": True, "progressive": True,
                "studies": [{"study": study, "patient": "DEMO"}]}).splitlines()]
            self.assertLess(time.monotonic() - started, 2)
            self.assertIn({"instances": 3, "cache": first["cache"], "index": 0}, events)
            self.assertFalse(any("preview" in event for event in events), events)
            del FIND_DELAY[study]
            newer = json.loads(self.call("/api/downloads/newer", {"entries": [{"study": study, "cache": first["cache"]}]}))
            self.assertEqual(newer, [{"study": study, "server": "demo", "images": 1}])

    def test_saved_images_can_be_read_while_newer_ones_arrive(self):
        for number, temporary in ((22, False), (23, True)):
            study = f"{ROOT_UID}.{number}"
            STUDIES[study] = [instance(study, 1, n) for n in range(1, 21)]
            first, _ = self.retrieve(study, temporary)
            STUDIES[study].append(instance(study, 1, 21))
            SLOW[study] = 0.03
            with ThreadPoolExecutor(1) as pool:
                update = pool.submit(self.retrieve, study)
                reads = 0
                while not update.done():
                    self.assertGreater(len(self.image(study, first["cache"], reads % 20 + 1)), 512)
                    reads += 1
            self.assertEqual(update.result()[0]["instances"], 21)
            self.assertGreater(reads, 20)
            self.assertGreater(len(self.image(study, first["cache"], 21)), 512)
        self.assertEqual(list((self.folder / "session").rglob("replaced-*")), [])

    def test_only_downloaded_studies_are_kept_until_space_is_needed(self):
        folder = self.folder / "temp" / "PACSman Desktop"
        limit = self.folder / "data" / "download-limit.json"
        saved = lambda: {item["study"] for item in json.loads(self.call("/api/downloads"))}

        def summary(study):
            return next(path for path in folder.rglob("download-summary-v1.json") if json.loads(path.read_text())["study"] == study)

        self.call("/api/downloads/delete", {"all": True})
        studies = [f"{ROOT_UID}.{number}" for number in range(40, 44)]
        for study in studies:
            STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
            self.retrieve(study, temporary=False)
        only_opened = ROOT_UID + ".44"
        STUDIES[only_opened] = [instance(only_opened, 1, 1)]
        for study in (only_opened, studies[0]):
            self.retrieve(study)
        for path in (self.folder / "session").glob("*/*"):
            shutil.rmtree(path)  # The app does this when the studies are closed.
        self.assertEqual(saved(), set(studies))
        self.assertFalse(any(only_opened in path.read_text() for path in folder.rglob("download-summary-v1.json")))
        # The downloaded ones open again without the PACS, also when the PACS no longer has them.
        del STUDIES[studies[0]]
        self.assertEqual(self.retrieve(studies[0])[0]["instances"], 3)
        self.assertEqual(json.loads(self.call("/api/download-location"))["limit"], 50)
        hour = 3600
        for age, study in enumerate(reversed(studies), 2):
            os.utime(summary(study), (time.time() - age * hour,) * 2)
        kept = self.retrieve(studies[0])[0]["cache"]
        self.image(studies[0], kept, 1)
        self.assertLess(time.time() - summary(studies[0]).stat().st_mtime, hour)
        # Room for two of the four: the two that were not used for the longest time go, also from disk.
        size = json.loads(summary(studies[1]).read_text())["size"]
        padding = summary(studies[3])
        padding.write_text(json.dumps({**json.loads(padding.read_text()), "size": 1024 ** 3 - size}))
        os.utime(padding, (time.time() - 2 * hour,) * 2)
        patient = summary(studies[1]).parent
        self.call("/api/download-limit", {"gigabytes": 1})
        self.assertEqual(saved(), {studies[0], studies[3]})
        self.assertFalse(patient.exists())
        for wrong in (0, 1.5, "20", None):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                self.call("/api/download-limit", {"gigabytes": wrong})
            caught.exception.close()
        limit.unlink()

    def test_added_studies_stay_as_long_as_their_main_study(self):
        saved = lambda: {item["study"] for item in json.loads(self.call("/api/downloads"))}
        caches = lambda: {item["study"]: item["cache"] for item in json.loads(self.call("/api/downloads"))}

        def wait(expected):
            deadline = time.monotonic() + 10
            while saved() != expected:
                self.assertLess(time.monotonic(), deadline, saved())
                time.sleep(.05)

        def add(study, *mains):
            events = [json.loads(line) for line in self.call("/api/retrieve", {
                "server": "demo", "temporary": True, "with": mains,
                "studies": [{"study": study, "patient": "DEMO"}]}).splitlines()]
            return next(event["cache"] for event in events if "cache" in event)

        def delete(study):
            return {item["study"] for item in json.loads(self.call("/api/downloads/delete", {
                "study": study, "cache": caches()[study]}))["deleted"]}

        def close():
            for path in (self.folder / "session").glob("*/*"):
                shutil.rmtree(path)

        self.call("/api/downloads/delete", {"all": True})
        main, other, prior, second, own = studies = [f"{ROOT_UID}.{number}" for number in range(60, 65)]
        for study in studies:
            STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        # Both were only opened, so both go when they are closed.
        self.retrieve(main)
        add(prior, main)
        time.sleep(.3)
        self.assertEqual(saved(), set())
        # Downloading the main study while they are open keeps both.
        self.retrieve(main, temporary=False)
        wait({main, prior})
        image = next(path for path in (self.folder / "session").rglob("*.dcm") if prior in str(path))
        self.assertEqual(image.stat().st_nlink, 2)
        close()
        # A study added to a study that was added, one that was also downloaded, and one with two main studies.
        self.retrieve(other, temporary=False)
        self.retrieve(own, temporary=False)
        add(second, prior)
        add(own, main)
        wait({main, prior, other, own, second})
        add(prior, other)
        time.sleep(.3)
        close()
        self.assertEqual(delete(main), {main})
        self.assertEqual(saved(), {prior, other, own, second})
        # The prior is on screen when its last main study goes. It stays readable until it is closed.
        cache = caches()[prior]
        self.image(prior, cache, 1)
        self.assertEqual(delete(other), {other, prior, second})
        self.assertEqual(saved(), {own})
        self.assertGreater(len(self.image(prior, cache, 2)), 512)
        close()
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.image(prior, cache, 2)
        caught.exception.close()
        # Downloading an added study makes it stay for itself.
        self.retrieve(main, temporary=False)
        add(prior, main)
        wait({own, main, prior})
        self.retrieve(prior, temporary=False)
        time.sleep(.3)
        self.assertEqual(delete(main), {main})
        self.assertEqual(saved(), {own, prior})
        # A full disk clears an added study with its main study, and using either one counts for both.
        self.call("/api/downloads/delete", {"all": True})
        for study in (main, other):
            self.retrieve(study, temporary=False)
        add(prior, main)
        wait({main, other, prior})
        close()
        folder = self.folder / "temp" / "PACSman Desktop"
        for path in folder.rglob("download-summary-v1.json"):
            item = json.loads(path.read_text())
            hours = {main: 9, prior: 2, other: 5}.get(item["study"])
            if hours:
                path.write_text(json.dumps({**item, "size": 2 ** 29}))
                os.utime(path, (time.time() - hours * 3600,) * 2)
        self.call("/api/download-limit", {"gigabytes": 1})
        self.assertEqual(saved(), {main, prior})
        for path in folder.rglob("download-summary-v1.json"):
            item = json.loads(path.read_text())
            path.write_text(json.dumps({**item, "size": 2 ** 30}))
            os.utime(path, (time.time() - 5 * 3600,) * 2)
        self.call("/api/download-limit", {"gigabytes": 1})
        self.assertEqual(saved(), set())
        (self.folder / "data" / "download-limit.json").unlink()

    def test_progressive_open_serves_every_image(self):
        study = ROOT_UID + ".8"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        output = self.call("/api/retrieve", {"server": "demo", "temporary": True, "progressive": True,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        cache = json.loads(output.splitlines()[0])["preview"][0]["cache"]
        snapshot = json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/progress?offset=0"))
        self.assertTrue(snapshot["finished"])
        self.assertEqual(len(snapshot["items"]), 3)

    def open_progressively(self, study):
        output = self.call("/api/retrieve", {"server": "demo", "temporary": True, "progressive": True,
                                             "studies": [{"study": study, "patient": "DEMO"}]})
        cache = json.loads(output.splitlines()[0])["preview"][0]["cache"]
        return cache, json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/progress?offset=0"))

    def image(self, study, cache, number):
        return self.call(f"/dicomweb/cache/{cache}/studies/{study}/series/{study}.1/instances/{study}.1.{number}/file")

    def test_failed_open_keeps_received_images_until_a_retry_succeeds(self):
        study = ROOT_UID + ".9"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 6)]
        PARTIAL[study] = 3
        cache, snapshot = self.open_progressively(study)
        self.assertTrue(snapshot["finished"] and snapshot["partial"], snapshot)
        self.assertIn("0xC000", snapshot["error"])
        self.assertEqual((len(snapshot["items"]), snapshot["received"], snapshot["server"]), (3, 3, "demo"))
        self.assertGreater(len(self.image(study, cache, 3)), 512)
        # The incomplete copy must not count as a saved study.
        with self.assertRaises(urllib.error.HTTPError) as missing:
            self.images(study, cache)
        missing.exception.close()

        # A retry that receives less does not lose what arrived before.
        PARTIAL[study] = 1
        _, snapshot = self.open_progressively(study)
        self.assertEqual((snapshot["partial"], snapshot["received"]), (True, 3), snapshot)
        self.assertGreater(len(self.image(study, cache, 3)), 512)

        del PARTIAL[study]
        _, snapshot = self.open_progressively(study)
        self.assertEqual((snapshot["error"], snapshot["partial"], len(snapshot["items"])), (None, False, 5))
        self.assertGreater(len(self.image(study, cache, 5)), 512)
        self.assertEqual(list((self.folder / "session").rglob("incomplete-study")), [])

    def test_failed_download_is_not_kept(self):
        study = ROOT_UID + ".10"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 6)]
        PARTIAL[study] = 3
        final, _ = self.retrieve(study, False)
        self.assertIn("0xC000", final["error"])
        self.assertEqual(list((self.folder / "temp").rglob("incomplete-study")), [])

    def test_series_counts_arrive_before_the_study(self):
        study = ROOT_UID + ".12"
        STUDIES[study] = [instance(study, series, n) for series, count in ((1, 2), (2, 5)) for n in range(1, count + 1)]
        SLOW[study] = 0.4
        request = urllib.request.Request(
            self.origin + "/api/retrieve", headers={"X-PACSman-Session": TOKEN, "Origin": "https://tauri.localhost",
                                                          "Content-Type": "application/json"},
            data=json.dumps({"server": "demo", "temporary": True, "progressive": True,
                             "studies": [{"study": study, "patient": "DEMO"}]}).encode())
        with urllib.request.urlopen(request, timeout=60) as response:
            cache = json.loads(response.readline())["preview"][0]["cache"]
            seen = []
            while not seen or not seen[-1]["finished"]:
                time.sleep(0.1)
                seen.append(json.loads(self.call(f"/dicomweb/cache/{cache}/studies/{study}/progress?offset=0")))
            response.read()
        expected = {f"{study}.1": 2, f"{study}.2": 5}
        self.assertIn(expected, [snapshot["series"] for snapshot in seen if not snapshot["finished"]])
        self.assertEqual(len(seen[-1]["items"]), 7)

    def test_reads_reuse_a_connection_and_can_carry_the_token_in_accept(self):
        study = ROOT_UID + ".13"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        final, _ = self.retrieve(study)
        path = f"/dicomweb/cache/{final['cache']}/studies/{study}/series/{study}.1/instances/{study}.1.2/file"
        connection = http.client.HTTPConnection(self.origin.removeprefix("http://"), timeout=30)
        self.addCleanup(connection.close)

        def request(method, path, headers, body=None):
            connection.request(method, path, body, {"Origin": "https://tauri.localhost", **headers})
            response = connection.getresponse()
            return response.status, response.read()

        accept = "application/dicom;session="
        status, image = request("GET", path, {"Accept": accept + TOKEN})
        first = connection.sock
        self.assertEqual(status, 200)
        self.assertEqual(dcmread(BytesIO(image)).SOPInstanceUID, f"{study}.1.2")
        self.assertEqual(request("GET", path, {"Accept": accept + TOKEN}), (200, image))
        self.assertIs(connection.sock, first)
        for headers in ({}, {"Accept": accept}, {"Accept": accept + "x" * 64}):
            self.assertEqual(request("GET", path, headers)[0], 403, headers)
        # Anything that changes data still needs the header, which other pages cannot send.
        self.assertEqual(request("POST", "/api/retrieve", {"Accept": accept + TOKEN}, "{}")[0], 403)

    def open_study(self, study, **options):
        """Open a study as a viewer does. Return its events, once it has ended."""
        output = self.call("/api/retrieve", {"server": "demo", "temporary": True, "progressive": True,
                                             "studies": [{"study": study, "patient": "DEMO"}], **options})
        return [json.loads(line) for line in output.splitlines()]

    def test_the_newest_study_stops_the_one_it_replaces(self):
        given_up, other_window, wanted = ROOT_UID + ".81", ROOT_UID + ".82", ROOT_UID + ".83"
        for study, delay in ((given_up, .5), (other_window, .02), (wanted, 0)):
            STUDIES[study] = [instance(study, 1, n) for n in range(1, 61)]
            SLOW[study] = delay
        with ThreadPoolExecutor() as pool:
            first = pool.submit(self.open_study, given_up, viewer="viewer-1", replace=True)
            separate = pool.submit(self.open_study, other_window, viewer="")
            time.sleep(1)
            started = time.monotonic()
            events = self.open_study(wanted, viewer="viewer-1", replace=True)
            self.assertLess(time.monotonic() - started, 15)  # The one given up on takes 30 seconds.
            self.assertEqual([event["instances"] for event in events if "instances" in event], [60])
            self.assertTrue(any(event.get("stopped") for event in first.result(timeout=2)))
            self.assertIn(60, [event.get("instances") for event in separate.result()])
        # It can be opened again, and the same study is not stopped by asking for it twice.
        SLOW[given_up] = .01
        with ThreadPoolExecutor() as pool:
            twice = [pool.submit(self.open_study, given_up, viewer="viewer-1", replace=True) for _ in range(2)]
            for task in twice:
                self.assertIn(60, [event.get("instances") for event in task.result()])

    def test_a_viewer_can_stop_what_is_on_its_way(self):
        study = ROOT_UID + ".84"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 61)]
        SLOW[study] = .1
        with ThreadPoolExecutor() as pool:
            opening = pool.submit(self.open_study, study, viewer="viewer-3")
            time.sleep(.5)
            self.call("/api/retrieve/stop", {"viewer": "viewer-3", "studies": [study]})
            self.call("/api/retrieve/stop", {"viewer": "viewer-4", "studies": []})
            time.sleep(.5)
            self.assertFalse(opening.done())
            self.call("/api/retrieve/stop", {"viewer": "viewer-3", "studies": []})
            self.assertTrue(any(event.get("stopped") for event in opening.result(timeout=2)))
        # The images it had received stay readable, until it is opened again.
        SLOW[study] = 0
        self.assertIn(60, [event.get("instances") for event in self.open_study(study, viewer="viewer-3")])

    def test_a_download_gives_way_to_a_study_being_opened(self):
        background, wanted = ROOT_UID + ".85", ROOT_UID + ".86"
        for study, count in ((background, 100), (wanted, 40)):
            STUDIES[study] = [instance(study, 1, n) for n in range(1, count + 1)]
            SLOW[study] = .05
        job = lambda: next(job for job in json.loads(self.call("/api/download-jobs")) if job["study"] == background)
        self.call("/api/download-jobs", {"server": "demo", "studies": [{"study": background, "patient": "DEMO"}]})
        while not job()["completed"]:
            time.sleep(.05)
        with ThreadPoolExecutor() as pool:
            opening = pool.submit(self.open_study, wanted, viewer="viewer-1", replace=True)
            time.sleep(.5)
            before = job()["completed"]
            time.sleep(1)
            self.assertLessEqual(job()["completed"] - before, 2)
            self.assertIn(40, [event.get("instances") for event in opening.result()])
        for _ in range(150):
            if job()["state"] != "running":
                break
            time.sleep(.1)
        self.assertEqual((job()["state"], job()["completed"]), ("finished", 100))

    def test_transfer_errors_are_logged_without_patient_details(self):
        study = ROOT_UID + ".11"
        STUDIES[study] = [instance(study, 1, n) for n in range(1, 4)]
        PARTIAL[study] = 2
        self.open_progressively(study)
        log = (self.folder / "data" / "transfer-errors.log").read_text(encoding="utf-8")
        entry = json.loads(log.splitlines()[-1])
        self.assertEqual(entry["protocol"], "C-GET")
        self.assertIn("0xC000", entry["error"])
        for private in (study, "SYNTHETIC", '"DEMO"'):
            self.assertNotIn(private, log)


if __name__ == "__main__":
    unittest.main()
