"""The background service that keeps recent PACS studies on this PC. PACSman installs it and changes its settings."""

from concurrent.futures import ThreadPoolExecutor, wait
from datetime import date, timedelta
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from threading import Event, RLock, Thread
import time
from uuid import uuid4

import browser_viewer
from companion_settings import (CHECK_REQUEST, MIB, SETTINGS_NAME, STATUS_FILE, UPDATE_REQUEST, claim, load_settings,
                                write_json)

UPDATE_SECONDS = 3 * 60 * 60
FIRST_UPDATE_SECONDS = 60
FAILED_UPDATE_SECONDS = 24 * 60 * 60
SHARE_QUIET_SECONDS = 60
# The storage limit decides how many studies are kept. This only bounds what one search asks of the PACS.
RECENT_LIMIT = 1000
# A PACS may leave studies out of a long answer without saying so. Then a day is also asked in parts.
LONG_ANSWER = 100
DAY_PARTS = ("000000-075959", "080000-115959", "120000-155959", "160000-235959")


def tag(item, identifier):
    return str(next(iter(item.get(identifier, {}).get("Value", [])), ""))


def download_label(item):
    patient = next(iter(item.get("00100010", {}).get("Value", [])), "")
    if isinstance(patient, dict):
        patient = patient.get("Alphabetic") or patient.get("Ideographic") or patient.get("Phonetic") or ""
    patient = " ".join(str(patient).replace("^", " ").split())
    title = " ".join(tag(item, "00081030").split()) or "CT/MR study"
    return f"{patient} · {title}" if patient else title


def recent_studies(gateway, server):
    today = date.today()
    yesterday = today - timedelta(days=1)
    studies = {}
    for day in (f"{today:%Y%m%d}", f"{yesterday:%Y%m%d}"):
        for modality in ("CT", "MR"):
            criteria = {"ModalitiesInStudy": modality, "StudyDate": day}
            found = gateway.query(criteria, RECENT_LIMIT, server, newest=True)
            if len(found) >= LONG_ANSWER:
                for part in DAY_PARTS:
                    found += gateway.query({**criteria, "StudyTime": part}, RECENT_LIMIT, server, newest=True)
            for item in found:
                if tag(item, "00080020") == day:
                    studies[gateway.uid(tag(item, "0020000D"))] = item
    return studies


def move_studies(gateway, source, target, interrupted, status, *, prepare=lambda _: None):
    """Move the cached studies out of an earlier folder. Can be interrupted, and continues the next time."""
    if source == target or not source.is_dir() or source.resolve() != source:
        return
    studies = [directory for directory in source.glob("*/*/") if directory.resolve() == directory
               and not directory.name.startswith("incoming-") and (
                   gateway.stored_study_key(directory)[0]
                   or re.fullmatch(gateway.UID_PATTERN, directory.name, re.ASCII))]
    for number, directory in enumerate(studies, 1):
        if interrupted():
            return
        status(f"Moving cached studies to the new folder · {number} of {len(studies)}")
        destination = target / directory.relative_to(source)
        destination.parent.mkdir(parents=True, exist_ok=True)
        marker = directory.parent / ".pacsman-patient"
        if marker.is_file() and not (destination.parent / marker.name).exists():
            shutil.copyfile(marker, destination.parent / marker.name)
        if not destination.exists():
            # Another drive needs a copy, which only gets its final name once it is complete.
            staging = target / ("0" * 16)
            staging.mkdir(exist_ok=True)
            stage = Path(tempfile.mkdtemp(prefix="incoming-", dir=staging)) / "study"
            try:
                prepare(stage.parent)
                shutil.copytree(directory, stage)
                stage.rename(destination)
            finally:
                shutil.rmtree(stage.parent, ignore_errors=True)
        with gateway.TRANSFER_LOCK:
            gateway.wait_for_stage_reads(directory)
            shutil.rmtree(directory)
        if marker.is_file() and list(directory.parent.iterdir()) == [marker]:
            marker.unlink()
            directory.parent.rmdir()
    # What is left of Companion's own folders is its queue and unfinished downloads.
    for root in [*source.glob("*/"), target / ("0" * 16)]:
        if re.fullmatch("[a-f0-9]{16}", root.name) and root.is_dir() and root.resolve() == root and all(
                entry.name in ("queue.json", "queue.tmp") or entry.name.startswith("incoming-") for entry in root.iterdir()):
            shutil.rmtree(root)
    if not any(source.iterdir()):
        source.rmdir()


def tree_bytes(directory):
    return sum(path.stat().st_size for path in directory.rglob("*") if path.is_file())


def reconcile(gateway, settings, interrupted, status, *, next_check=None, pausing=lambda: False,
              prepare=lambda _: None, claim_listener=lambda _: True):
    """Bring the cache up to date. Interrupting drops the current downloads, and pausing lets them finish first.

    prepare is called with the folder that holds each received or moved study before that study gets its final name.
    claim_listener waits until no browser tab receives images, and returns False if this was interrupted first.
    """
    server = gateway.clean_server(settings)
    gateway.CONFIG = {
        "local": {"ae_title": gateway.ae_title(settings["local_ae"], "Local AE"),
                  "listener_port": settings["listener_port"]},
        "model": settings["model"], "servers": [server], "selected": server["id"],
    }
    base = gateway.COMPANION_FOLDER = Path(settings["folder"] or gateway.COMPANION_DEFAULT)
    if base.resolve() != base:
        raise OSError("Companion study directory redirects to another location.")
    active_root = gateway.cache_root(server)
    if active_root.resolve() != active_root:
        raise OSError("Companion staging directory redirects to another location.")
    # Only this process owns these staging directories. A prior run can be interrupted mid-transfer.
    for stage in base.glob("*/incoming-*"):
        if stage.is_dir() and stage.resolve() == stage and re.fullmatch("[a-f0-9]{16}", stage.parent.name):
            # PACSman can be copying an opened study at this moment.
            if stage.parent.name != gateway.OPENED_ROOT or time.time() - stage.stat().st_mtime > 3600:
                shutil.rmtree(stage)
    for folder in settings["previous_folders"]:
        try:
            move_studies(gateway, Path(folder), base, lambda: interrupted() or pausing(), status,
                         prepare=prepare)
        except OSError as error:
            raise OSError(f"Could not move cached studies to the new folder: {error}") from error
        if interrupted() or pausing():
            return
    cached = {}
    empty = set()
    for directory in gateway.cache_study_directories(companion=True):
        if directory.resolve() != directory or directory.parent.name == gateway.OPENED_ROOT:
            continue
        study, cache = gateway.stored_study_key(directory)
        if study:
            try:
                cached[directory] = (study, cache, tree_bytes(directory))
                if not gateway.count_objects(directory):
                    empty.add(directory)
            except FileNotFoundError:
                continue
    limit = int(settings["storage"] * 1024 * MIB)
    total = sum(entry[2] for entry in cached.values())

    def delete(directory):
        nonlocal total
        if directory.resolve() != directory or not directory.is_relative_to(base):
            raise OSError("Companion cache path changed.")
        # Other computers can be reading this study. Holding the lock keeps new reads out until it is gone.
        with gateway.TRANSFER_LOCK:
            gateway.wait_for_stage_reads(directory)
            try:
                shutil.rmtree(directory)
            except FileNotFoundError:
                if directory.exists():
                    raise
        study, cache, size = cached.pop(directory)
        total -= size
        gateway.STUDY_LOCATIONS.pop((study, cache), None)
        gateway.STUDY_DIRS.pop(study, None)
        patient = directory.parent
        marker = patient / ".pacsman-patient"
        if marker.is_file() and list(patient.iterdir()) == [marker]:
            marker.unlink()
            patient.rmdir()

    queue_file = active_root / "queue.json"
    items = {}
    if settings["download"]:
        status("Checking CT and MR studies from the last two days")
        items = recent_studies(gateway, server)
    if interrupted():
        return
    eligible = set(items)
    # Keep older completed studies in the rolling cache, without requesting them again.
    for directory, (study, cache, _) in cached.items():
        if directory in empty or study in items or cache != active_root.name:
            continue
        summary = gateway.cache_download_summary(directory, study, cache) or {}
        items[study] = {**summary, "0020000D": {"Value": [study]}}
    order = sorted(items, key=lambda uid: (gateway.study_order(items[uid]), uid),
                   reverse=True)
    wanted = {uid: index for index, uid in enumerate(order)}
    existing = set()
    for directory, (study, cache, _) in list(cached.items()):
        if directory in empty or study not in wanted or cache != active_root.name or study in existing:
            delete(directory)
        else:
            existing.add(study)
    for directory in sorted(cached, key=lambda path: wanted[cached[path][0]], reverse=True):
        if total <= limit:
            break
        existing.discard(cached[directory][0])
        delete(directory)

    # A study cached during the scan has more images on the PACS now.
    outdated = {study for directory, (study, _, _) in cached.items() if study in existing and study in eligible
                and int(tag(items[study], "00201208") or 0) > gateway.fetched_count(directory)}

    def discard_opened(study):
        """Remove the copy that PACSman gave, once it is stored or not needed."""
        directory = base / gateway.OPENED_ROOT / study
        if directory.is_dir() and directory.resolve() == directory:
            shutil.rmtree(directory, ignore_errors=True)  # What PACSman is reading now goes the next time.

    for directory in (base / gateway.OPENED_ROOT).glob("*/"):
        if re.fullmatch(gateway.UID_PATTERN, directory.name, re.ASCII) and (
                directory.name not in eligible or directory.name in existing and directory.name not in outdated):
            discard_opened(directory.name)

    active_root.mkdir(parents=True, exist_ok=True)
    # Studies that did not fit last time, with the size that was already too much.
    try:
        needs = {entry["study"]: int(entry["needs"]) for entry in json.loads(queue_file.read_text(encoding="utf-8"))["entries"]
                 if "needs" in entry}
    except (OSError, ValueError, KeyError, TypeError):
        needs = {}
    queue = {study: {
        "study": study, "state": "missing",
        "item": {key: items[study][key] for key in ("0020000D", "00080020", "00080030", "00100010", "00100020", "00081030")
                 if key in items[study]},
    } for study in order}

    def save_queue():
        for study, entry in queue.items():
            if study in existing:
                entry.update(state="cached")
                entry.pop("error", None)
            elif entry["state"] == "cached":
                entry["state"] = "missing"
        temporary = queue_file.with_suffix(".tmp")
        temporary.write_text(json.dumps({"entries": list(queue.values())}), encoding="utf-8")
        temporary.replace(queue_file)

    save_queue()
    rate = settings["speed"] * MIB
    next_receipt = time.monotonic()
    failures = 0
    storage_blocked = 0
    lock = RLock()
    reservations = {}
    downloading = {}
    transfers = {}  # The same studies, to stop them with.

    def download(study):
        nonlocal total, failures, storage_blocked, next_receipt
        expected = 0
        committed = 0
        full = False

        def reserve(size):
            nonlocal full
            # Older studies that arrive at the same time give way to newer ones, and stop at their next image.
            used = sum(amount for uid, amount in reservations.items() if wanted[uid] < wanted[study])
            if size > limit or used + size > limit:
                full = True
                return False
            candidates = sorted(
                (path for path in cached if wanted[cached[path][0]] > wanted[study]),
                key=lambda path: wanted[cached[path][0]], reverse=True,
            )
            if total - sum(cached[path][2] for path in candidates) + used + size > limit:
                full = True
                return False
            for path in candidates:
                if total + used + size <= limit:
                    break
                existing.discard(cached[path][0])
                delete(path)
            reservations[study] = size
            return True

        def receive(size):
            nonlocal expected, next_receipt
            # Reserve room for a Part 10 header and the viewer indexes.
            expected += size + 4096
            with lock:
                if full or interrupted() or not reserve(expected):
                    return False
                ready = time.monotonic()
                if rate:
                    next_receipt = max(next_receipt, ready) + size / rate
                    ready = next_receipt
            while time.monotonic() < ready:
                if interrupted():
                    return False
                time.sleep(min(.1, max(0, ready - time.monotonic())))
            return True

        def before_commit(stage):
            nonlocal committed
            committed = tree_bytes(stage)
            with lock:
                if interrupted() or not reserve(committed):
                    raise gateway.Problem(409, "Companion cache is full or the transfer was interrupted.")
            prepare(stage)

        def show_downloads():
            if downloading:
                newest = min(downloading, key=wanted.__getitem__)
                prefix = f"{len(downloading)} active · " if len(downloading) > 1 else ""
                status(f"Downloading {prefix}{downloading[newest]}")

        with lock:
            if interrupted() or (study in existing and study not in outdated):
                return
            # Asking the PACS for it again would only end at the same limit.
            if study in needs and not reserve(needs[study]):
                queue[study].update(state="storage limit", needs=needs[study])
                storage_blocked += 1
                discard_opened(study)
                save_queue()
                return
            downloading[study] = download_label(items[study])
            queue[study]["state"] = "downloading"
            save_queue()
            show_downloads()
            transfers[study] = gateway.CURRENT_OPENING.opening = gateway.Opening("", [study])
        try:
            gateway.retrieve_study(study, tag(items[study], "00100020"), server, lambda _: None,
                                   False, None, receive_limit=receive, before_commit=before_commit)
            with lock:
                location = gateway.STUDY_LOCATIONS.get((study, active_root.name))
                if committed and location not in cached:
                    for replaced in [path for path, entry in cached.items() if entry[0] == study]:
                        total -= cached.pop(replaced)[2]
                    cached[location] = (study, active_root.name, committed)
                    total += committed
                reservations.pop(study, None)
                existing.add(study)
            discard_opened(study)
        except (gateway.Problem, OSError) as error:
            with lock:
                if interrupted():
                    queue[study]["state"] = "missing"
                elif full:
                    discard_opened(study)
                    queue[study].update(state="storage limit", needs=max(expected, committed))
                    storage_blocked += 1
                else:
                    queue[study].update(state="retry", error=str(error))
                    failures += 1
        finally:
            with lock:
                reservations.pop(study, None)
                downloading.pop(study)
                transfers.pop(study)
                save_queue()
                show_downloads()

    try:
        pending = [study for study in order if study in eligible and (study not in existing or study in outdated)]
        if pending and server["retrieve"] == "C-MOVE":
            if not claim_listener(interrupted):
                return
            gateway.start_listener()
        waiting = iter(pending)
        ended = False

        def work(first):
            """Download one study after another, so that a large one does not hold up the rest."""
            nonlocal ended
            while True:
                with lock:
                    # The newest studies come first. If one does not fit, older ones would not either.
                    if storage_blocked or ended:
                        return
                    if interrupted() or pausing() or (not first and next_check is not None and time.monotonic() >= next_check):
                        ended = True
                        return
                    study = next(waiting, None)
                if study is None:
                    return
                download(study)
                first = False

        with ThreadPoolExecutor(max_workers=4) as pool:
            workers = [pool.submit(work, True) for _ in range(4)]
            # An interrupted transfer stops here, also when the PACS has not sent anything yet.
            while wait(workers, timeout=.2).not_done:
                if interrupted():
                    with lock:
                        stopped = list(transfers.values())
                    for transfer in stopped:
                        transfer.stop()
            for worker in workers:
                worker.result()
        if ended:
            return
    finally:
        gateway.stop_listener()
    detail = f" · {failures} could not be downloaded" if failures else ""
    if storage_blocked:
        detail += " · storage limit reached"
    state = "Idle" if settings["download"] else "On · background downloads are off"
    status(f"{state} · {len(cached)} studies ready{detail}")


class Engine:
    """Caches and shares studies."""

    def __init__(self, gateway, data, settings, status, *, prepare=lambda _: None):
        import study_share

        self.gateway = gateway
        self.data = data
        self.settings = settings
        self.status = status
        self.prepare = prepare
        self.share = study_share.StudyShare(gateway, data / "share.pem")
        self.share_lock = RLock()
        self.claimed = False  # Until this is the only Companion at work, it must not share either.
        self.changed = Event()
        self.stopping = Event()
        self.syncing = Event()
        self.update_ready = Event()  # A downloaded update is waiting, so no new downloads start.
        self.receiving_for_tab = lambda: False  # Whether a browser tab needs the port that a C-MOVE sends to.
        self.listener_lock = None
        self.thread = None
        self.failure = None

    def start(self, report=lambda _: None):
        """Start working. report gets the reason if sharing could not start."""
        self.thread = Thread(target=self.run, args=(report,), daemon=True)
        self.thread.start()

    def stop(self, timeout=None):
        self.stopping.set()
        self.changed.set()
        with self.share_lock:
            self.share.stop()
        if timeout and self.thread:
            self.thread.join(timeout)

    def run(self, report):
        try:
            with open(self.data / "companion.lock", "ab") as lock:
                while not claim(lock):
                    self.status("Waiting for another Companion on this PC to stop")
                    if self.stopping.wait(1):
                        return
                self.claimed = True
                if problem := self.apply_sharing():
                    report(problem)
                self.work()
        except Exception as error:
            self.failure = error
            self.status(f"Stopped · {error}")

    def apply_sharing(self):
        """Start or stop sharing as the settings say, and return what went wrong."""
        with self.share_lock:
            self.share.stop()
            if not self.claimed or not self.settings["share"] or self.stopping.is_set():
                return None
            port = self.settings["share_port"]
            try:
                self.share.start(port)
            except (OSError, ValueError) as error:
                return f"Could not share studies on port {port}: {error}"
            return None

    def claim_listener(self, interrupted):
        self.listener_lock = open(self.data / browser_viewer.LISTENER_LOCK, "ab")
        while not claim(self.listener_lock):
            if interrupted() or self.stopping.wait(.2):
                return False
        return True

    def release_listener(self):
        if self.listener_lock:
            self.listener_lock.close()
            self.listener_lock = None

    def work(self):
        def giving_way():
            return current["retrieve"] == "C-MOVE" and self.receiving_for_tab()

        def interrupted():
            return self.stopping.is_set() or self.changed.is_set() or giving_way()

        while not self.stopping.is_set():
            self.changed.clear()
            current = self.settings
            next_check = time.monotonic() + current["interval"] * 60
            # Set before looking for an update, so that an idle worker stays idle once one is waiting.
            self.syncing.set()
            if current["host"] and not self.update_ready.is_set():
                try:
                    reconcile(self.gateway, current, interrupted, self.status, next_check=next_check,
                              pausing=self.update_ready.is_set, prepare=self.prepare, claim_listener=self.claim_listener)
                except (self.gateway.Problem, OSError, ValueError) as error:
                    self.status(f"Stopped · PACS sync failed · {error}")
                finally:
                    self.release_listener()
            self.syncing.clear()
            if giving_way():
                self.status("Waiting while a study opens in the browser")
                while giving_way() and not self.changed.wait(.5):
                    pass
                continue
            if not self.stopping.is_set():
                self.changed.wait(max(0, next_check - time.monotonic()))

    def idle(self):
        return not self.syncing.is_set() and not self.share.used_within(SHARE_QUIET_SECONDS)


def load_gateway(data):
    data.mkdir(parents=True, exist_ok=True)
    os.environ.update(PACSMAN_COMPANION="1", PACSMAN_DATA=str(data), LOCALAPPDATA=str(data.parent.parent),
                      PACSMAN_GATEWAY_TOKEN=uuid4().hex, PACSMAN_SESSION_CACHE="")
    import gateway

    return gateway


NOT_CONFIGURED = "Stopped · PACS server not configured"


def serve(data, stopping, arguments=(), *, prepare=lambda _: None, prepare_update=None, start_install=None, poll=1):
    """The work of the Windows service. It follows the settings file, which PACSman writes."""
    gateway = load_gateway(data)
    lock = RLock()
    messages = {"sync": NOT_CONFIGURED, "share": "", "update": ""}

    def show(**changed):
        with lock:
            if all(messages[key] == text for key, text in changed.items()):
                return
            messages.update(changed)
            try:
                write_json(data / STATUS_FILE, {
                    "status": " · ".join(filter(None, (messages["update"] or messages["sync"], messages["share"])))})
            except OSError:
                pass  # Only the text in PACSman is out of date then.

    def signature(name):
        try:
            details = (data / name).stat()
            return details.st_mtime_ns, details.st_size
        except OSError:
            return None

    def requested(name):
        try:
            (data / name).unlink()
        except OSError:
            return False
        return True

    seen = signature(SETTINGS_NAME), signature("share.pem")
    engine = Engine(gateway, data, load_settings(data), lambda text: show(sync=text), prepare=prepare)
    (data / STATUS_FILE).unlink(missing_ok=True)
    show(sync="Starting")
    if not engine.settings["host"]:
        show(sync=NOT_CONFIGURED)
    requested(CHECK_REQUEST)
    requested(UPDATE_REQUEST)
    requested(browser_viewer.REQUEST)
    viewer = browser_viewer.Viewer(data)
    engine.receiving_for_tab = viewer.receiving
    engine.start(lambda problem: show(share=problem))
    next_update = time.monotonic() + FIRST_UPDATE_SECONDS
    if len(arguments) == 4 and arguments[2] == "--companion-update-error":
        show(update=f"Update failed: {arguments[3]}")
        next_update = time.monotonic() + FAILED_UPDATE_SECONDS
    stage = None
    installing = False
    asked = False
    try:
        while not stopping.wait(poll) and engine.thread.is_alive():
            now = signature(SETTINGS_NAME), signature("share.pem")
            if now != seen and now[0] is not None:
                settings = load_settings(data)
                sharing = settings["share"], settings["share_port"], now[1]
                before = engine.settings["share"], engine.settings["share_port"], seen[1]
                seen = now
                if settings != engine.settings:
                    engine.settings = settings
                    engine.changed.set()
                if sharing != before:
                    show(share=engine.apply_sharing() or "")
                    # Sharing writes the pairing code itself the first time.
                    seen = seen[0], signature("share.pem")
            if requested(CHECK_REQUEST):
                engine.changed.set()
            if requested(browser_viewer.REQUEST):
                try:
                    viewer.start()
                except OSError:
                    pass  # The browser extension then says that Companion did not answer.
            if prepare_update is None:
                continue
            if requested(UPDATE_REQUEST):
                asked = True
            if stage is None and (asked or (engine.settings["auto_update"] and time.monotonic() >= next_update)):
                next_update = time.monotonic() + UPDATE_SECONDS
                try:
                    stage = prepare_update(lambda text: show(update=text))
                    show(update="")
                except (OSError, ValueError) as error:
                    show(update=f"Update failed: {error}")
                if stage is None:
                    asked = False
                    continue
                engine.update_ready.set()
            if stage is not None and engine.idle() and not viewer.in_use():
                try:
                    start_install(stage)
                except OSError as error:
                    show(update=f"Could not start the update: {error}")
                    shutil.rmtree(stage, ignore_errors=True)
                    stage = None
                    asked = False
                    engine.update_ready.clear()
                    engine.changed.set()
                else:
                    installing = True
                    return
    finally:
        viewer.stop()
        engine.stop(timeout=20)
        if stage is not None and not installing:
            shutil.rmtree(stage, ignore_errors=True)
        show(update="Installing an update" if installing else "", sync="Stopped", share="")
    if engine.failure and not stopping.is_set():
        raise engine.failure  # Windows starts the service again after a minute.


def run_service(data):
    import companion_service
    import companion_update

    target = Path(sys.executable).resolve()
    updates = target.parent / "Updates"

    def work(stopping, arguments):
        if len(arguments) >= 2 and arguments[0] == "--cleanup-companion-update":
            Thread(target=companion_update.clean_stage, args=(updates, arguments[1]), daemon=True).start()
        serve(data, stopping, arguments, prepare=companion_service.inherit_access,
              prepare_update=lambda status: companion_update.prepare_update(updates, target, status),
              start_install=lambda stage: companion_update.start_install(stage, target))

    companion_service.host(work)


def main(arguments):
    """PACSman starts the first two as administrator, Windows starts the service, and an update starts the next.

    The service itself starts the last one, when a study is opened in a browser tab."""
    action, *values = arguments or [""]
    if (action, len(values)) in (("--install-service", 2), ("--remove-service", 1)):
        import companion_service
        return companion_service.administer(action, *values)
    if (action, len(values)) == ("--service", 1):
        run_service(Path(values[0]))
        return 0
    if (action, len(values)) == (browser_viewer.ACTION, 2):
        browser_viewer.serve(Path(values[0]), int(values[1]))
        return 0
    if (action, len(values)) == ("--apply-companion-update", 2):
        import companion_service
        import companion_update
        companion_update.apply_update(Path(values[0]), int(values[1]), companion_service.start_updated)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
