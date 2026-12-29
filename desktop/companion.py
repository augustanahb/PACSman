"""Windows tray application for a rolling PACS study cache."""

import ctypes
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import socket
import sys
import tempfile
from threading import Event, RLock, Thread
import time
from uuid import uuid4

APP = "PACSman Companion"
APP_DATA = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "PACSman" / "Companion"
SETTINGS = APP_DATA / "settings.json"
UPDATE_INTERVAL_MS = 3 * 60 * 60 * 1000
FIRST_UPDATE_MS = 60 * 1000
FAILED_UPDATE_MS = 24 * 60 * 60 * 1000
SHARE_QUIET_SECONDS = 60
# Longer than an update of the service takes.
SERVICE_RESTART_SECONDS = 180
STARTUP_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
COUNTS = (50, 100, 200, 500, 1000)
MIB = 1024 ** 2
DEFAULTS = {
    # Replaces "automatically_update", which was off by default and is saved as off on PCs that never chose it.
    "auto_update": True,
    "count": 200, "storage": 50, "interval": 15, "speed": 0, "host": "",
    "port": 104, "ae_title": "", "local_ae": "", "listener_port": 11113,
    "retrieve": "C-GET", "model": "study", "share": False, "share_port": 11114,
    "folder": "", "previous_folders": [],
}


def tag(item, identifier):
    return str(next(iter(item.get(identifier, {}).get("Value", [])), ""))


def download_label(item):
    patient = next(iter(item.get("00100010", {}).get("Value", [])), "")
    if isinstance(patient, dict):
        patient = patient.get("Alphabetic") or patient.get("Ideographic") or patient.get("Phonetic") or ""
    patient = " ".join(str(patient).replace("^", " ").split())
    title = " ".join(tag(item, "00081030").split()) or "CT/MR study"
    return f"{patient} · {title}" if patient else title


def starts_on_login():
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_KEY) as key:
            return bool(winreg.QueryValueEx(key, APP)[0])
    except FileNotFoundError:
        return False


def set_start_on_login(enabled):
    import winreg

    if enabled:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, STARTUP_KEY) as key:
            winreg.SetValueEx(key, APP, 0, winreg.REG_SZ, f'"{sys.executable}"')
    else:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_KEY, 0, winreg.KEY_SET_VALUE) as key:
                winreg.DeleteValue(key, APP)
        except FileNotFoundError:
            pass


def recent_studies(gateway, server, count):
    today = date.today()
    yesterday = today - timedelta(days=1)
    period = f"{yesterday:%Y%m%d}-{today:%Y%m%d}"
    studies = {}
    for modality in ("CT", "MR"):
        for item in gateway.query({"ModalitiesInStudy": modality, "StudyDate": period},
                                  count, server, newest=True):
            if f"{yesterday:%Y%m%d}" <= tag(item, "00080020") <= f"{today:%Y%m%d}":
                studies[gateway.uid(tag(item, "0020000D"))] = item
    return studies


FOLDER_NAME = "PACSman Companion Studies"


def choose_folder(gateway, settings, selection):
    """Check a new location for the studies and return the settings to save. An empty selection means the default."""
    current = Path(settings["folder"] or gateway.COMPANION_DEFAULT)
    if selection:
        parent = Path(selection)
        if not parent.is_absolute():
            raise ValueError("Choose a full folder path.")
        parent = parent.resolve(strict=True)
        # Selecting the study folder itself means that folder, not another one inside it.
        folder = parent if parent.name == FOLDER_NAME else (parent / FOLDER_NAME).resolve()
        if folder.name != FOLDER_NAME or "PACSman Studies" in folder.parts:
            raise ValueError("Choose a folder outside PACSman's other study folders.")
    else:
        folder = gateway.COMPANION_DEFAULT
    known = [current, *map(Path, settings["previous_folders"])]
    if any(folder != other and (folder.is_relative_to(other) or other.is_relative_to(folder)) for other in known):
        raise ValueError("Choose a folder outside the current study folder.")
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=folder) as probe:
        probe.write(b"pacsman")
        probe.flush()
    return {"folder": str(folder) if selection else "",
            "previous_folders": [str(path) for path in dict.fromkeys(known) if path != folder]}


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
              prepare=lambda _: None):
    """Bring the cache up to date. Interrupting drops the current downloads, and pausing lets them finish first.

    prepare is called with the folder that holds each received or moved study before that study gets its final name.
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
        if directory.resolve() != directory:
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
    status("Checking CT and MR studies from the last two days")
    items = recent_studies(gateway, server, settings["count"])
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
                   reverse=True)[:settings["count"]]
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

    active_root.mkdir(parents=True, exist_ok=True)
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
        temporary.write_text(json.dumps({"capacity": settings["count"],
                                         "entries": list(queue.values())}), encoding="utf-8")
        temporary.replace(queue_file)

    save_queue()
    rate = settings["speed"] * MIB
    next_receipt = time.monotonic()
    failures = 0
    storage_blocked = 0
    lock = RLock()
    reservations = {}
    downloading = {}

    def download(study):
        nonlocal total, failures, storage_blocked, next_receipt
        expected = 0
        committed = 0
        full = False

        def reserve(size):
            nonlocal full
            used = sum(amount for uid, amount in reservations.items() if uid != study)
            if size > limit or used + size > limit:
                full = True
                return False
            candidates = sorted(
                (path for path in cached if wanted[cached[path][0]] > wanted[study]),
                key=lambda path: wanted[cached[path][0]], reverse=True,
            )
            for path in candidates:
                if total + used + size <= limit:
                    break
                existing.discard(cached[path][0])
                delete(path)
            full = total + used + size > limit
            if not full:
                reservations[study] = size
            return not full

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
            downloading[study] = download_label(items[study])
            queue[study]["state"] = "downloading"
            save_queue()
            show_downloads()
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
        except (gateway.Problem, OSError) as error:
            with lock:
                if interrupted():
                    queue[study]["state"] = "missing"
                elif full:
                    queue[study]["state"] = "storage limit"
                    storage_blocked += 1
                else:
                    queue[study].update(state="retry", error=str(error))
                    failures += 1
        finally:
            with lock:
                reservations.pop(study, None)
                downloading.pop(study)
                save_queue()
                show_downloads()

    try:
        pending = [study for study in order if study in eligible and (study not in existing or study in outdated)]
        if pending and server["retrieve"] == "C-MOVE":
            gateway.start_listener()
        with ThreadPoolExecutor(max_workers=4) as pool:
            for offset in range(0, len(pending), 4):
                if interrupted() or pausing() or (offset and next_check is not None and time.monotonic() >= next_check):
                    return
                for _ in pool.map(download, pending[offset:offset + 4]):
                    pass
    finally:
        gateway.stop_listener()
    detail = f" · {failures} could not be downloaded" if failures else ""
    if storage_blocked:
        detail += f" · {storage_blocked} did not fit storage limit"
    status(f"Idle · {len(cached)} studies ready{detail}")


def load_settings(data):
    settings = DEFAULTS.copy()
    try:
        settings.update(json.loads((data / SETTINGS.name).read_text(encoding="utf-8")))
    except (OSError, ValueError, TypeError):
        pass
    return settings


def write_json(path, content):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(content, indent=2), encoding="utf-8")
    for attempt in range(20):
        try:
            temporary.replace(path)
            return
        except PermissionError:  # The service or the tray icon can be reading the file at this moment.
            if attempt == 19:
                raise
            time.sleep(.05)


def claim(lock):
    """Take the lock that lets only one process at a time work with the studies."""
    try:
        if os.name == "nt":
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


class Engine:
    """Caches and shares studies, without any window. The tray icon and the Windows service both use it."""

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

    def work(self):
        while not self.stopping.is_set():
            self.changed.clear()
            current = self.settings
            next_check = time.monotonic() + current["interval"] * 60
            # Set before looking for an update, so that an idle worker stays idle once one is waiting.
            self.syncing.set()
            if current["host"] and not self.update_ready.is_set():
                try:
                    reconcile(self.gateway, current, lambda: self.stopping.is_set() or self.changed.is_set(), self.status,
                              next_check=next_check, pausing=self.update_ready.is_set, prepare=self.prepare)
                except (self.gateway.Problem, OSError, ValueError) as error:
                    self.status(f"Stopped · PACS sync failed · {error}")
            self.syncing.clear()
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
# The tray icon and the service talk through files in Companion's data folder, which no other account may open.
STATUS_FILE = "service-status.json"
CHECK_REQUEST = "service-check"
UPDATE_REQUEST = "service-update"


def serve(data, stopping, arguments=(), *, prepare=lambda _: None, prepare_update=None, start_install=None, poll=1):
    """The work of the Windows service. It follows the settings file, which the tray icon writes."""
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
                pass  # Only the text in the tray icon is out of date then.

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

    seen = signature(SETTINGS.name), signature("share.pem")
    engine = Engine(gateway, data, load_settings(data), lambda text: show(sync=text), prepare=prepare)
    (data / STATUS_FILE).unlink(missing_ok=True)
    show(sync="Starting")
    if not engine.settings["host"]:
        show(sync=NOT_CONFIGURED)
    requested(CHECK_REQUEST)
    requested(UPDATE_REQUEST)
    engine.start(lambda problem: show(share=problem))
    next_update = time.monotonic() + FIRST_UPDATE_MS / 1000
    if len(arguments) == 4 and arguments[2] == "--companion-update-error":
        show(update=f"Update failed: {arguments[3]}")
        next_update = time.monotonic() + FAILED_UPDATE_MS / 1000
    stage = None
    installing = False
    asked = False
    try:
        while not stopping.wait(poll) and engine.thread.is_alive():
            now = signature(SETTINGS.name), signature("share.pem")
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
            if prepare_update is None:
                continue
            if requested(UPDATE_REQUEST):
                asked = True
            if stage is None and (asked or (engine.settings["auto_update"] and time.monotonic() >= next_update)):
                next_update = time.monotonic() + UPDATE_INTERVAL_MS / 1000
                try:
                    stage = prepare_update(lambda text: show(update=text))
                    show(update="")
                except (OSError, ValueError) as error:
                    show(update=f"Update failed: {error}")
                if stage is None:
                    asked = False
                    continue
                engine.update_ready.set()
            if stage is not None and engine.idle():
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
        engine.stop(timeout=25)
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
              start_install=lambda stage: companion_update.start_install(stage, target, "--service"))

    companion_service.host(work)


def run():
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk

    from PIL import Image
    import pystray
    import companion_service
    import companion_update
    import study_share

    kernel = ctypes.windll.kernel32
    kernel.CreateMutexW.restype = ctypes.c_void_p
    mutex = kernel.CreateMutexW(None, False, "Local\\PACSmanCompanion")
    if not mutex or kernel.GetLastError() == 183:
        return
    gateway = load_gateway(APP_DATA)
    settings = load_settings(APP_DATA)
    identity = APP_DATA / "share.pem"
    commands = Queue()
    stopping = Event()
    engine = None  # None while the Windows service does the work.
    changing_service = False
    service_stopped_at = None
    root = tk.Tk()
    root.withdraw()
    dialog = None
    updates = APP_DATA / "Updates"
    update_running = False
    staged = None
    update_timer = None
    update_status = ""
    sync_status = NOT_CONFIGURED
    activity = tk.StringVar(value=NOT_CONFIGURED)

    def refresh_status():
        text = update_status or sync_status
        activity.set(text)
        tooltip = f"{APP}\n{text}".encode("utf-16-le")[:254].decode("utf-16-le", errors="ignore")
        tray.title = tooltip

    def status(text):
        def apply_status():
            nonlocal sync_status
            sync_status = text
            refresh_status()
        commands.put(apply_status)

    def show_update_status(text):
        nonlocal update_status
        update_status = text
        refresh_status()

    def finish_update(text):
        nonlocal update_running
        update_running = False
        show_update_status(text)
        root.after(15000, lambda: show_update_status("") if not update_running and update_status == text else None)

    def check_updates(automatic=False):
        nonlocal update_running
        if update_running:
            return
        update_running = True
        show_update_status("Checking for updates")
        target = Path(sys.executable).resolve()

        def check():
            try:
                stage = companion_update.prepare_update(updates, target,
                    lambda text: commands.put(lambda: show_update_status(text)))
                if stage is None:
                    commands.put(lambda: finish_update(f"Companion {companion_update.VERSION} is up to date"))
                    return
                if stopping.is_set():
                    shutil.rmtree(stage, ignore_errors=True)
                    return

                def hold():
                    nonlocal staged
                    staged = stage
                    if engine:
                        engine.update_ready.set()
                    install_when_idle(target, automatic)
                commands.put(hold)
            except (OSError, ValueError) as error:
                message = f"Update failed: {error}"
                commands.put(lambda: finish_update(message))

        Thread(target=check, daemon=True).start()

    def install_when_idle(target, automatic):
        """Restart into the update once nothing is being downloaded, copied by another PC or edited in Settings."""
        nonlocal staged
        problem = ""
        if not automatic or settings["auto_update"]:
            if (changing_service or (engine and not engine.idle())
                    or (dialog and dialog.winfo_exists())):
                show_update_status("Update ready · installs when Companion is idle")
                root.after(2000, lambda: install_when_idle(target, automatic))
                return
            try:
                companion_update.start_install(staged, target)
            except OSError as error:
                problem = f"Could not start the update: {error}"
            else:
                staged = None
                quit_app()
                return
        shutil.rmtree(staged, ignore_errors=True)
        staged = None
        if engine:
            engine.update_ready.clear()
            engine.changed.set()
        finish_update(problem)

    def schedule_updates(delay=UPDATE_INTERVAL_MS):
        nonlocal update_timer
        if update_timer is not None:
            root.after_cancel(update_timer)
        update_timer = root.after(delay, automatic_check) if (
            getattr(sys, "frozen", False) and settings["auto_update"]) else None

    def automatic_check():
        nonlocal update_timer
        update_timer = None
        if settings["auto_update"]:
            check_updates(automatic=True)
            schedule_updates()

    def save_settings(updated):
        write_json(SETTINGS, updated)

    def toggle_automatic_updates():
        nonlocal settings
        updated = {**settings, "auto_update": not settings["auto_update"]}
        try:
            save_settings(updated)
        except OSError as error:
            messagebox.showerror(APP, str(error))
            return
        settings = updated
        if engine:
            engine.settings = settings
        schedule_updates(FIRST_UPDATE_MS)
        tray.update_menu()

    def start_engine():
        nonlocal engine
        engine = Engine(gateway, APP_DATA, settings, status)
        if staged:
            engine.update_ready.set()
        if not settings["host"]:
            status(NOT_CONFIGURED)
        engine.start(lambda problem: commands.put(lambda: messagebox.showerror(APP, problem)))

    def ask_service(request):
        try:
            (APP_DATA / request).touch()
        except OSError as error:
            messagebox.showerror(APP, str(error))

    def check_now():
        if engine:
            engine.changed.set()
        else:
            ask_service(CHECK_REQUEST)

    def ask_for_updates():
        if not engine:
            ask_service(UPDATE_REQUEST)
        check_updates()

    def follow_service():
        """Show what the service is doing. Start it if it has been stopped for a while, for example by a failed update."""
        nonlocal sync_status, service_stopped_at
        if engine is None and not changing_service:
            try:
                current = companion_service.state()
                if current is None:  # Removed without this program.
                    start_engine()
                elif current != companion_service.win32service.SERVICE_STOPPED:
                    service_stopped_at = None
                    sync_status = json.loads((APP_DATA / STATUS_FILE).read_text(encoding="utf-8"))["status"]
                else:
                    sync_status = "Stopped · The Companion service is not running"
                    if service_stopped_at is None:
                        service_stopped_at = time.monotonic()
                    elif time.monotonic() - service_stopped_at > SERVICE_RESTART_SECONDS:
                        service_stopped_at = None
                        companion_service.start()
                refresh_status()
            except (OSError, ValueError, KeyError, TypeError, companion_service.pywintypes.error):
                pass  # The file is being replaced, or Windows is starting or removing the service.
        root.after(1000, follow_service)

    def change_service(wanted):
        """Move the work between this program and the service. Windows asks for approval in between."""
        nonlocal engine, changing_service
        changing_service = True
        previous, engine = engine, None
        status("Setting up the Windows service" if wanted else "Removing the Windows service")

        def change():
            problem = ""
            try:
                if previous:
                    previous.stop(timeout=60)
                arguments = (("--install-service", APP_DATA, companion_service.user_sid_text()) if wanted
                             else ("--remove-service", APP_DATA))
                companion_service.run_as_administrator(*arguments)
            except (OSError, companion_service.pywintypes.error) as error:
                problem = str(error)
            commands.put(lambda: finish(problem))

        def finish(problem):
            nonlocal changing_service
            changing_service = False
            if not service_active():
                start_engine()
            if problem:
                messagebox.showerror(APP, problem)

        Thread(target=change, daemon=True).start()

    def service_active():
        try:
            return companion_service.data_folder() == APP_DATA
        except (OSError, companion_service.pywintypes.error):
            return False

    def open_settings():
        nonlocal dialog
        if dialog and dialog.winfo_exists():
            dialog.lift()
            dialog.focus_force()
            return
        dialog = tk.Toplevel(root)
        dialog.title(APP + " Settings")
        dialog.resizable(False, False)
        form = ttk.Frame(dialog, padding=16)
        form.grid()
        fields = {}
        rows = (
            ("count", "Cached studies", COUNTS), ("storage", "Maximum storage (GiB)", ()),
            ("interval", "Check interval (minutes)", ()), ("speed", "Download limit (MiB/s, 0 = unlimited)", ()),
            ("host", "PACS server address", ()), ("port", "PACS port", ()), ("ae_title", "PACS AE title", ()),
            ("local_ae", "Local AE title", ()), ("retrieve", "Retrieve protocol", ("C-GET", "C-MOVE")),
            ("listener_port", "Local listener port (C-MOVE)", ()),
            ("model", "Query model", ("study", "patient")),
        )
        for row, (key, label, choices) in enumerate(rows):
            ttk.Label(form, text=label).grid(row=row, column=0, sticky="w", padx=(0, 12), pady=3)
            value = fields[key] = tk.StringVar(value=settings[key])
            widget = (ttk.Combobox(form, values=choices, textvariable=value, state="readonly", width=21)
                      if choices else ttk.Entry(form, textvariable=value, width=24))
            widget.grid(row=row, column=1, sticky="ew")
        row = len(rows)
        ttk.Label(form, text="Cache folder").grid(row=row, column=0, sticky="w", padx=(0, 12), pady=3)
        default_folder = str(gateway.COMPANION_DEFAULT)
        folder = tk.StringVar(value=settings["folder"] or default_folder)
        ttk.Entry(form, textvariable=folder, state="readonly", width=24).grid(row=row, column=1, sticky="ew")
        folder_buttons = ttk.Frame(form)
        folder_buttons.grid(row=row + 1, column=1, sticky="e")
        ttk.Label(form, text="Cached studies move when you save.").grid(row=row + 1, column=0, sticky="w")

        def change_folder():
            selection = filedialog.askdirectory(parent=dialog, mustexist=True, title="Choose where to keep cached studies")
            if selection:
                folder.set(str(Path(selection)))

        ttk.Button(folder_buttons, text="Change folder…", command=change_folder).grid(row=0, column=0, padx=(0, 6))
        ttk.Button(folder_buttons, text="Use default", command=lambda: folder.set(default_folder)).grid(row=0, column=1)
        row += 2
        sharing = tk.BooleanVar(value=settings["share"])
        ttk.Checkbutton(form, text="Share cached studies with PACSman on this network", variable=sharing).grid(
            row=row, columnspan=2, sticky="w", pady=(10, 0))
        ttk.Label(form, text="Sharing port").grid(row=row + 1, column=0, sticky="w", padx=(0, 12), pady=3)
        fields["share_port"] = tk.StringVar(value=settings["share_port"])
        ttk.Entry(form, textvariable=fields["share_port"], width=24).grid(row=row + 1, column=1, sticky="ew")
        ttk.Label(form, text="This computer's name").grid(row=row + 2, column=0, sticky="w", padx=(0, 12), pady=3)
        name = ttk.Entry(form, width=24)
        name.insert(0, socket.gethostname())
        name.configure(state="readonly")
        name.grid(row=row + 2, column=1, sticky="ew")
        ttk.Label(form, text="Pairing code").grid(row=row + 3, column=0, sticky="w", padx=(0, 12), pady=3)
        code = tk.StringVar()
        ttk.Entry(form, textvariable=code, state="readonly", width=40, font="TkFixedFont").grid(row=row + 3, column=1, sticky="ew")
        code_buttons = ttk.Frame(form)
        code_buttons.grid(row=row + 4, column=1, sticky="e")

        def show_code():
            try:
                code.set(study_share.load_identity(identity))
            except (OSError, ValueError) as error:
                code.set(f"Unavailable: {error}")

        def copy_code():
            dialog.clipboard_clear()
            dialog.clipboard_append(code.get())

        def replace_code():
            if not messagebox.askyesno(APP, "Make a new pairing code? Every other computer then needs the new code.",
                                       parent=dialog):
                return
            try:
                study_share.create_identity(identity)
            except OSError as error:
                messagebox.showerror(APP, str(error), parent=dialog)
                return
            show_code()
            if engine and (problem := engine.apply_sharing()):
                messagebox.showerror(APP, problem, parent=dialog)

        ttk.Button(code_buttons, text="Copy code", command=copy_code).grid(row=0, column=0, padx=(0, 6))
        ttk.Button(code_buttons, text="New code", command=replace_code).grid(row=0, column=1)
        show_code()
        row += 5
        login = None
        service = tk.BooleanVar(value=engine is None)
        if getattr(sys, "frozen", False):
            try:
                login = tk.BooleanVar(value=starts_on_login())
                ttk.Checkbutton(form, text="Start on Windows sign-in", variable=login).grid(
                    row=row, columnspan=2, sticky="w", pady=(8, 0))
            except OSError as error:
                ttk.Label(form, text=f"Windows sign-in setting unavailable: {error}",
                          wraplength=390).grid(row=row, columnspan=2, sticky="w")
            ttk.Checkbutton(form, text="Keep running while nobody is signed in (Windows service)", variable=service).grid(
                row=row + 1, columnspan=2, sticky="w")
            ttk.Label(form, text="Windows asks for an administrator when you change this.").grid(
                row=row + 2, columnspan=2, sticky="w")
            row += 2
        ttk.Label(form, textvariable=activity, wraplength=390).grid(row=row + 1, columnspan=2,
                                                                  sticky="w", pady=10)

        def save():
            nonlocal settings
            try:
                updated = {key: value.get().strip() for key, value in fields.items()}
                gateway.clean_server(updated)
                gateway.ae_title(updated["local_ae"], "Local AE")
                for key in ("port", "listener_port", "share_port"):
                    updated[key] = gateway.port_number(updated[key], key)
                for key in ("interval", "count"):
                    updated[key] = int(updated[key])
                for key in ("storage", "speed"):
                    updated[key] = float(updated[key])
                if (updated["count"] not in COUNTS or not 1 <= updated["interval"] <= 1440
                        or not .1 <= updated["storage"] <= 100000 or not 0 <= updated["speed"] <= 10000):
                    raise ValueError("Use 1–1440 minutes, 0.1–100000 GiB, and 0–10000 MiB/s.")
                updated["share"] = sharing.get()
                if updated["share"] and updated["retrieve"] == "C-MOVE" and updated["share_port"] == updated["listener_port"]:
                    raise ValueError("The sharing port must differ from the local listener port.")
                change = service.get() != (engine is None)
                if change and service.get() and companion_service.data_folder() is not None:
                    raise ValueError("Another Windows account on this PC already runs Companion as a service.")
                if service.get():
                    companion_service.require_local(folder.get())
                if folder.get() != (settings["folder"] or default_folder):
                    updated.update(choose_folder(gateway, settings, "" if folder.get() == default_folder else folder.get()))
                    if engine is None:
                        companion_service.open_folder(Path(updated["folder"] or default_folder), [
                            companion_service.account_sid(), companion_service.user_sid()])
                if login is not None and (login.get() or starts_on_login()):
                    set_start_on_login(login.get())
                updated = {**settings, **updated}
                save_settings(updated)
            except (gateway.Problem, OSError, ValueError, companion_service.pywintypes.error) as error:
                messagebox.showerror(APP, str(error), parent=dialog)
                return
            settings = updated
            problem = None
            if engine:
                engine.settings = settings
                if not change:
                    engine.changed.set()
                    problem = engine.apply_sharing()
            dialog.destroy()
            if change:
                change_service(service.get())
            if problem:
                messagebox.showerror(APP, problem)

        ttk.Button(form, text="Save", command=save).grid(row=row + 2, column=1, sticky="e")
        dialog.focus_force()

    def quit_app():
        stopping.set()
        if engine:
            engine.stop()
        if staged:
            shutil.rmtree(staged, ignore_errors=True)
        tray.stop()
        root.destroy()

    def process_commands():
        try:
            while True:
                commands.get_nowait()()
                if stopping.is_set():
                    return
        except Empty:
            root.after(100, process_commands)

    assets = Path(__file__).resolve().parent
    with Image.open(assets / "icons" / "pacsman.ico") as image:
        tray = pystray.Icon("PACSmanCompanion", image.convert("RGBA"),
                            f"{APP}\n{activity.get()}", menu=pystray.Menu(
            pystray.MenuItem("Settings", lambda *_: commands.put(open_settings)),
            pystray.MenuItem("Check now", lambda *_: commands.put(check_now)),
            pystray.MenuItem("Check for updates", lambda *_: commands.put(ask_for_updates),
                             visible=getattr(sys, "frozen", False)),
            pystray.MenuItem("Automatically update", lambda *_: commands.put(toggle_automatic_updates),
                             checked=lambda _: bool(settings["auto_update"]),
                             visible=getattr(sys, "frozen", False)),
            pystray.MenuItem(lambda _: "Quit" if engine else "Hide this icon (the service keeps running)", lambda *_: commands.put(quit_app)),
        ))
    first_update = FIRST_UPDATE_MS
    if len(sys.argv) >= 3 and sys.argv[1] == "--cleanup-companion-update":
        Thread(target=companion_update.clean_stage, args=(updates, sys.argv[2]), daemon=True).start()
        if len(sys.argv) == 5 and sys.argv[3] == "--companion-update-error":
            commands.put(lambda: finish_update(f"Update failed: {sys.argv[4]}"))
            first_update = FAILED_UPDATE_MS  # Trying again at once would restart Companion over and over.
    Thread(target=tray.run, daemon=True).start()
    if not service_active():
        start_engine()
    schedule_updates(first_update)
    follow_service()
    root.after(100, process_commands)
    root.mainloop()


def main(arguments):
    if getattr(sys, "frozen", False) and arguments:
        action = arguments[0]
        if action == "--apply-companion-update" and len(arguments) in (3, 4):
            import companion_update
            start = companion_update.start_tray
            if arguments[3:] == ["--service"]:
                import companion_service
                start = companion_service.start_updated
            companion_update.apply_update(Path(arguments[1]), int(arguments[2]), start)
            return 0
        if (action, len(arguments)) in (("--install-service", 3), ("--remove-service", 2)):
            import companion_service
            return companion_service.administer(*arguments)
        if action == "--service" and len(arguments) == 2:
            run_service(Path(arguments[1]))
            return 0
    run()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
