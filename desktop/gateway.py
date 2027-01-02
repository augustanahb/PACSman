"""Loopback-only DIMSE to DICOMweb demo gateway with configurable PACS servers."""
import ctypes
import errno
from hmac import compare_digest
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import webbrowser
from collections import Counter, OrderedDict, deque
from contextlib import closing, contextmanager, nullcontext
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from datetime import date, datetime, timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from itertools import batched, groupby
from pathlib import Path
from queue import Empty
from threading import Barrier, BoundedSemaphore, BrokenBarrierError, Condition, Event, Lock, RLock, Thread, local as ThreadLocal
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

# numpy's math library reserves 32 MB for each processor thread, over 200 MB in all, for work PACSman never does.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

from pydicom import Dataset, dcmread
from pydicom.errors import InvalidDicomError
from pydicom.uid import ExplicitVRLittleEndian, ImplicitVRLittleEndian
from pynetdicom import AE, build_role, evt
from pynetdicom import sop_class as sop
from pynetdicom.transport import AssociationSocket

import companion_settings
import shared_cache

ROOT = Path(os.environ.get("PACSMAN_ASSETS", Path(__file__).resolve().parent.parent))
DATA = Path(os.environ["PACSMAN_DATA"])
SESSION_TOKEN = os.environ["PACSMAN_GATEWAY_TOKEN"]
EXPORT_TOKEN = os.environ.get("PACSMAN_EXPORT_TOKEN")
SESSION_ACCEPT = "application/dicom;session="
RUST_VIEWER = os.environ.get("PACSMAN_TAURI") == "1"
STORAGE = [sop.CTImageStorage, sop.MRImageStorage, sop.SecondaryCaptureImageStorage,
           sop.ComputedRadiographyImageStorage, sop.DigitalXRayImageStorageForPresentation,
           sop.UltrasoundImageStorage, sop.EnhancedCTImageStorage, sop.EnhancedMRImageStorage,
           sop.EnhancedMRColorImageStorage, sop.MRSpectroscopyStorage,
           sop.PositronEmissionTomographyImageStorage, sop.EnhancedPETImageStorage,
           sop.NuclearMedicineImageStorage, sop.UltrasoundMultiFrameImageStorage,
           sop.XRayAngiographicImageStorage, sop.XRayRadiofluoroscopicImageStorage,
           sop.DigitalXRayImageStorageForProcessing, sop.DigitalMammographyXRayImageStorageForPresentation,
           sop.DigitalMammographyXRayImageStorageForProcessing, sop.BreastTomosynthesisImageStorage,
           sop.MultiFrameGrayscaleByteSecondaryCaptureImageStorage,
           sop.MultiFrameGrayscaleWordSecondaryCaptureImageStorage,
           sop.MultiFrameTrueColorSecondaryCaptureImageStorage,
           # Reports, dose sheets and annotations that are often filed with a study.
           sop.BasicTextSRStorage, sop.EnhancedSRStorage, sop.ComprehensiveSRStorage,
           sop.Comprehensive3DSRStorage, sop.XRayRadiationDoseSRStorage,
           sop.KeyObjectSelectionDocumentStorage, sop.GrayscaleSoftcopyPresentationStateStorage,
           sop.ColorSoftcopyPresentationStateStorage, sop.EncapsulatedPDFStorage,
           sop.SegmentationStorage, sop.RawDataStorage, sop.SpatialRegistrationStorage,
           sop.RTStructureSetStorage, sop.RTPlanStorage, sop.RTDoseStorage, sop.RTImageStorage]
SYNTAXES = [ExplicitVRLittleEndian, ImplicitVRLittleEndian]
# The library's default of 16 KB splits one CT image into 33 packets, and each packet costs CPU time.
RECEIVE_PDU_SIZE = 128 * 1024


def receive_exactly(self, count):
    """Read count bytes, or fewer if the connection ends. The library reads 4 KB at a time, 130 reads for a CT image."""
    data = bytearray(count)
    view, received = memoryview(data), 0
    while received < count:
        size = self.socket.recv_into(view[received:])
        if not size:
            return data[:received]
        received += size
    return data


AssociationSocket.recv = receive_exactly
MODELS = {
    "study": (sop.StudyRootQueryRetrieveInformationModelFind, sop.StudyRootQueryRetrieveInformationModelGet,
              sop.StudyRootQueryRetrieveInformationModelMove),
    "patient": (sop.PatientRootQueryRetrieveInformationModelFind, sop.PatientRootQueryRetrieveInformationModelGet,
                sop.PatientRootQueryRetrieveInformationModelMove),
}
KEYS = ("StudyInstanceUID", "PatientID", "PatientName", "StudyDate", "StudyTime",
        "AccessionNumber", "StudyDescription", "ModalitiesInStudy", "StudyID")
# Asked for in every search, but not searched by.
RETURN_KEYS = ("PatientBirthDate", "PatientSex")
UID_PATTERN = r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+"
LEGACY_CACHE_BASE = Path(tempfile.gettempdir()).resolve() / "PACSman Desktop" / sha256(str(DATA).encode()).hexdigest()[:16] / "cache"
CACHE_BASE = (Path(os.environ.get("LOCALAPPDATA", DATA.parent)) / "PACSman" / "Studies").resolve() if sys.platform == "win32" else LEGACY_CACHE_BASE
COMPANION_DEFAULT = CACHE_BASE.parent / "Companion" / "Studies" if sys.platform == "win32" else (
    DATA / "Companion" / "Studies" if sys.platform.startswith("linux") else None
)
# The folder chosen in Companion's settings. Companion sets it; PACSman reads it from Companion's settings file.
COMPANION_FOLDER = None
COMPANION_FOLDER_READ = None
# Companion's browser viewer reads the studies that PACSman downloaded from here. It never changes or removes them.
READ_ONLY_ROOTS = ()
COMPANION_MODE = os.environ.get("PACSMAN_COMPANION") == "1"
SESSION_CACHE = Path(os.environ["PACSMAN_SESSION_CACHE"]).resolve() if os.environ.get("PACSMAN_SESSION_CACHE") else None
SETTINGS_FILE = DATA / "pacs.json"
DOWNLOAD_LOCATION_FILE = DATA / "download-location.json"
DOWNLOAD_LOCATION = (None, ())
DOWNLOAD_LIMIT_FILE = DATA / "download-limit.json"
LINKS_FILE = DATA / "added-studies.json"
GIB = 1024 ** 3
DEFAULT_DOWNLOAD_LIMIT = 50
# Opened studies are only kept while the drive has this much room left.
KEEP_FREE_SPACE = 5 * GIB
PROTOCOLS = ("C-GET", "C-MOVE")
MAX_SERVERS = 30
HOSTNAME = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?")

CONFIG = {}
# The cache that Companion shares on another computer, or None.
SHARED_CACHE = None
SHARED_CACHE_CONNECTIONS = 4
SHARED_COPY_PAUSE = .3
FILES_PER_REPLY = 32
# How long an image request waits for an image that is listed but has not arrived, in seconds.
LISTED_IMAGE_TIMEOUT = 60
# Where each study was last cached, so cached routes find it whichever server it came from.
STUDY_DIRS = {}
STUDY_LOCATIONS = {}
STUDY_FOLDER_IDS = {}
# Saved studies that a viewer has read since PACSman started, with the time that was last recorded. These are never cleared.
READ_STUDIES = {}
READ_RECORD_SECONDS = 600
# Studies opened from Companion's folder, which PACSman holds in the session cache because Companion can clear them.
HELD_STUDIES = set()
# Studies added from Other Studies since PACSman started: the main studies they were added to, and where they were opened.
ADDED_STUDIES = {}
CLEAR_LOCK = Lock()
# Active C-MOVE destinations keyed by the incoming study UID.
ACTIVE = {}
ACTIVE_LOCK = Lock()
POST_LOCK = Lock()
CACHE_MUTATION_LOCK = Lock()
STUDY_LOCKS = {}
TRANSFER_LOCK = RLock()
STAGE_READS = {}
STAGE_READ_DONE = Condition(TRANSFER_LOCK)
TRANSFERS = {}
# Folders kept from failed transfers, newest first, so that the received images stay viewable.
PARTIAL_STAGES = {}
PARTIAL_MARKER = "incomplete-study"
VIEWER_INDEX_LIMIT = 10000
DOWNLOAD_LOCK = RLock()
DOWNLOAD_JOBS = {}
DOWNLOAD_LIMIT = 4
DOWNLOAD_SPEED_IDLE = 3
DOWNLOAD_WAITING_IDLE = 10
DOWNLOAD_SLOTS = BoundedSemaphore(DOWNLOAD_LIMIT)
# Background downloads leave one transfer slot free for the study being opened.
JOB_SLOTS = BoundedSemaphore(DOWNLOAD_LIMIT - 1)
DOWNLOAD_RETRY_LOCK = Lock()
# Studies being fetched for a viewer. A study that replaces them stops them, and downloads give way to them.
OPENINGS = []
OPENINGS_LOCK = Lock()
CURRENT_OPENING = ThreadLocal()
# While a study is being opened, a download takes one image in this many seconds, so that the PACS does not give up on it.
GIVE_WAY_SECONDS = 2
LISTENER = {"server": None, "state": "off", "message": "Not started."}
TRANSFER_LOG_NAME = "transfer-errors.log"
SHARED_LOG_NAME = "shared-cache.log"
TRANSFER_LOG_LINES = 200
TRANSFER_LOG_LOCK = Lock()


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class OpeningStopped(Problem):
    """The person chose another study while this one was still on its way."""
    def __init__(self):
        super().__init__(409, "Stopped, because another study was opened.")


class TransferUnavailable(Problem):
    """The PACS refused the connection or stopped responding."""


def uid(value):
    if len(value) > 64 or not re.fullmatch(UID_PATTERN, value, re.ASCII):
        raise Problem(400, "Invalid DICOM UID.")
    return value


def load_download_location():
    try:
        saved = json.loads(DOWNLOAD_LOCATION_FILE.read_text(encoding="utf-8"))
        current = Path(saved["current"]) if saved["current"] else None
        previous = tuple(Path(path) for path in saved["previous"])
        if all(path.is_absolute() for path in (*previous, *((current,) if current else ()))):
            return current, previous
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return None, ()


def companion_root():
    """The folder that Companion keeps its studies in, or None where there is no Companion."""
    global COMPANION_FOLDER, COMPANION_FOLDER_READ
    if COMPANION_DEFAULT is not None and not COMPANION_MODE:
        settings = COMPANION_DEFAULT.parent / "settings.json"
        try:
            details = settings.stat()
            version = details.st_mtime_ns, details.st_size
            if version != COMPANION_FOLDER_READ:
                folder = json.loads(settings.read_text(encoding="utf-8")).get("folder")
                COMPANION_FOLDER = Path(folder) if folder and Path(folder).is_absolute() else None
                COMPANION_FOLDER_READ = version
        except FileNotFoundError:
            COMPANION_FOLDER = COMPANION_FOLDER_READ = None
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    return COMPANION_FOLDER or COMPANION_DEFAULT


def foreign_roots():
    """The folders with studies that another program keeps and can clear at any moment."""
    return (*((companion_root(),) if companion_root() is not None else ()), *READ_ONLY_ROOTS)


def own_roots():
    current, previous = DOWNLOAD_LOCATION
    return tuple(dict.fromkeys((current or CACHE_BASE, CACHE_BASE, *previous, LEGACY_CACHE_BASE)))


def download_roots():
    if COMPANION_MODE:
        return (companion_root(),)
    return tuple(dict.fromkeys((*own_roots(), *foreign_roots())))


def download_location():
    used = sum(size for _, size, _ in saved_studies())
    return {"path": str(download_roots()[0]), "custom": DOWNLOAD_LOCATION[0] is not None,
            "limit": download_limit(used), "used": used}


def download_limit(used):
    """The most space for saved studies, in GiB. Studies from before there was a limit all fit in the first one."""
    try:
        limit = json.loads(DOWNLOAD_LIMIT_FILE.read_text(encoding="utf-8"))["gigabytes"]
        if type(limit) is int and limit >= 1:
            return limit
    except (OSError, ValueError, TypeError, KeyError):
        pass
    limit = max(DEFAULT_DOWNLOAD_LIMIT, used // GIB + 10)
    save_download_limit(limit)
    return limit


def save_download_limit(limit):
    try:
        temporary = DOWNLOAD_LIMIT_FILE.with_suffix("." + uuid4().hex + ".tmp")
        temporary.write_text(json.dumps({"gigabytes": limit}), encoding="utf-8")
        os.replace(temporary, DOWNLOAD_LIMIT_FILE)
    except OSError:
        return False
    return True


def set_download_limit(limit):
    if type(limit) is not int or not 1 <= limit <= 100000:
        raise Problem(400, "Enter a storage limit from 1 to 100000 GB.")
    if not save_download_limit(limit):
        raise Problem(400, "PACSman could not save the storage limit.")
    clear_unused_studies()
    return download_location()


def set_download_location(folder):
    global DOWNLOAD_LOCATION
    if folder is not None and (not isinstance(folder, str) or not Path(folder).is_absolute()):
        raise Problem(400, "Choose an absolute download folder.")
    acquired = 0
    try:
        for _ in range(DOWNLOAD_LIMIT):
            if not DOWNLOAD_SLOTS.acquire(blocking=False):
                raise Problem(409, "Wait for active transfers to finish before changing the download folder.")
            acquired += 1
        with DOWNLOAD_LOCK:
            if any(job.get("stage") for job in DOWNLOAD_JOBS.values()):
                raise Problem(409, "Finish or cancel paused downloads before changing the download folder.")
            try:
                current = None
                if folder is not None:
                    selection = Path(folder).resolve(strict=True)
                    current = (selection / "PACSman Studies").resolve()
                    if current.parent != selection:
                        raise Problem(400, "The PACSman Studies folder redirects to another location.")
                    if current == companion_root() or any(current != root and (current.is_relative_to(root) or root.is_relative_to(current))
                           for root in download_roots()):
                        raise Problem(400, "Choose a folder outside the existing PACSman study directories.")
                target = extended_io_path(current or CACHE_BASE)
                target.mkdir(parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile(dir=target) as probe:
                    probe.write(b"pacsman")
                    probe.flush()
                previous = tuple(path for path in download_roots()
                                 if path not in (current, CACHE_BASE, LEGACY_CACHE_BASE, companion_root()))
                temporary = DOWNLOAD_LOCATION_FILE.with_suffix(".tmp")
                temporary.write_text(json.dumps({"current": str(current) if current else None,
                                                 "previous": [str(path) for path in previous]}), encoding="utf-8")
                os.replace(temporary, DOWNLOAD_LOCATION_FILE)
                DOWNLOAD_LOCATION = current, previous
                STUDY_LOCATIONS.clear()
                companion_settings.follow_downloads(sys.modules[__name__])
            except OSError:
                raise Problem(400, "PACSman could not save the download folder. Choose a folder it can write to.") from None
    finally:
        for _ in range(acquired):
            DOWNLOAD_SLOTS.release()
    return download_location()


# ---------------------------------------------------------------- settings

DEFAULTS = {
    "local": {"ae_title": "RADIANT", "listener_port": 11112},
    "servers": [],
    "selected": "",
    "model": "study",
    "http_port": 8080,
}


def migrate(raw):
    """Accept the original single-server pacs.json and turn it into the multi-server layout."""
    if "servers" in raw:
        return raw
    server = {"id": "default", "description": "PACS", "host": raw.get("host", "127.0.0.1"),
              "port": raw.get("port", 104), "ae_title": raw.get("called_ae", "PACS"), "retrieve": "C-GET"}
    return {"local": {"ae_title": raw.get("calling_ae", "RADIANT"), "listener_port": 11112},
            "servers": [server], "selected": "default",
            "model": raw.get("model", "study"), "http_port": raw.get("http_port", 8080)}


def ae_title(value, label):
    if not isinstance(value, str):
        raise Problem(400, f"{label}: AE Title is required.")
    value = value.strip()
    if not 1 <= len(value) <= 16 or not all(32 <= ord(c) <= 126 and c != "\\" for c in value):
        raise Problem(400, f"{label}: AE Title must be 1-16 printable ASCII characters, without backslashes.")
    return value


def port_number(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, str)) or not str(value).strip().isdecimal():
        raise Problem(400, f"{label}: port must be a number from 1 to 65535.")
    number = int(str(value).strip())
    if not 1 <= number <= 65535:
        raise Problem(400, f"{label}: port must be a number from 1 to 65535.")
    return number


def host_name(value, label):
    if not isinstance(value, str):
        raise Problem(400, f"{label}: IP address or host name is required.")
    value = value.strip()
    try:
        ipaddress.ip_address(value)
        return value
    except ValueError:
        pass
    if not HOSTNAME.fullmatch(value):
        raise Problem(400, f"{label}: enter a valid IP address or host name.")
    return value


def clean_server(raw, http_port=None):
    if not isinstance(raw, dict):
        raise Problem(400, "Invalid PACS server entry.")
    description = raw.get("description", "")
    if not isinstance(description, str) or len(description.strip()) > 64:
        raise Problem(400, "PACS description must be 64 characters or fewer.")
    label = description.strip() or "PACS server"
    server_id = raw.get("id")
    if not isinstance(server_id, str) or not re.fullmatch(r"[a-z0-9-]{1,32}", server_id):
        server_id = uuid4().hex[:8]
    retrieve = raw.get("retrieve", "C-GET")
    if retrieve not in PROTOCOLS:
        raise Problem(400, f"{label}: retrieve protocol must be C-GET or C-MOVE.")
    return {"id": server_id, "description": description.strip(),
            "host": host_name(raw.get("host"), label), "port": port_number(raw.get("port"), label),
            "ae_title": ae_title(raw.get("ae_title"), label), "retrieve": retrieve}


def clean_shared_cache(raw):
    label = "Cache PC"
    if raw is None:
        raw = {}
    if not isinstance(raw, dict) or not all(isinstance(raw.get(key, ""), str) for key in ("host", "code")):
        raise Problem(400, "Invalid cache PC settings.")
    if not raw.get("host", "").strip():
        return {"host": "", "port": shared_cache.DEFAULT_PORT, "code": ""}
    code = shared_cache.clean_code(raw.get("code"))
    if code is None:
        raise Problem(400, f"{label}: enter the 32-character pairing code shown under Settings > Companion there.")
    return {"host": host_name(raw["host"], label), "port": port_number(raw.get("port"), label), "code": code}


def use_shared_cache():
    global SHARED_CACHE
    saved = CONFIG.get("shared_cache") or {}
    SHARED_CACHE = shared_cache.SharedCache(**saved) if saved.get("host") and not COMPANION_MODE else None


SHARED_STUDY_FIELDS = ("00080020", "00080030", "00080050", "00081030", "00100010", "00100020", "00100030", "00100040",
                       "instances", "size", "modalities", "reports")


def shared_studies(retry=False):
    """List the studies on the cache PC, without the ones that Companion also keeps on this PC."""
    cache = SHARED_CACHE
    if cache is None:
        return {"configured": False, "studies": [], "error": None}
    if not cache.available() and not retry:
        return {"configured": True, "studies": [], "error": "Could not reach the cache PC."}
    try:
        with closing(cache.connection()) as connection:
            listed = cache.studies(connection)
        if listed is None:
            raise shared_cache.SharedCacheError("Update PACSman on the cache PC to see its studies here.")
        own = {stored_study_key(directory)[0] for directory in cache_study_directories(companion=True)}
        studies = [{"study": uid(str(item.get("study", ""))), "shared": True,
                    **{key: item[key] for key in SHARED_STUDY_FIELDS if key in item}}
                   for item in listed if item.get("study") not in own]
    except shared_cache.SharedCacheError as error:
        return {"configured": True, "studies": [], "error": str(error)}
    except Problem:
        return {"configured": True, "studies": [], "error": "The cache PC sent an unexpected answer."}
    return {"configured": True, "studies": studies, "error": None}


def link_speed(address):
    """The speed in Mbit/s of this PC's network connection toward an IPv4 address, or None if it is not known."""
    if sys.platform != "win32":
        return None
    try:
        network = ctypes.WinDLL("iphlpapi")
        interface = ctypes.c_uint32()
        # MIB_IFROW: a name of 512 bytes, then the index, type, MTU and speed.
        row = ctypes.create_string_buffer(860)
        if network.GetBestInterface(ctypes.c_uint32(int.from_bytes(socket.inet_aton(address), "little")),
                                    ctypes.byref(interface)):
            return None
        row[512:516] = interface.value.to_bytes(4, "little")
        if network.GetIfEntry(row):
            return None
        return int.from_bytes(row[524:528], "little") // 1_000_000 or None
    except (OSError, ValueError, AttributeError):
        return None


def shared_speed(cache, connection):
    """Copy images into memory for two seconds and describe the speed, or return nothing without a study to try."""
    study = max(cache.studies(connection) or [], key=lambda item: item.get("size") or 0, default={}).get("study")
    copies = SharedCopy(cache.files(connection, uid(study))[0] if study else [])
    if not copies.waiting:
        return ""
    ready = Barrier(SHARED_CACHE_CONNECTIONS)

    def copy():
        size = images = 0
        with closing(cache.connection()) as own:
            try:
                own.connect()
                ready.wait(10)  # Connecting is not part of the speed.
            except (OSError, BrokenBarrierError):
                ready.abort()
                return 0, 0, 0
            started = time.monotonic()
            while time.monotonic() - started < 2 and (file := copies.next()):
                size += len(cache.read(own, f"/v1/studies/{study}/{'/'.join(file)}") or b"")
                images += 1
            copies.count(own)
            return size, images, time.monotonic() - started

    with ThreadPoolExecutor(max_workers=SHARED_CACHE_CONNECTIONS) as pool:
        parts = list(pool.map(lambda _: copy(), range(SHARED_CACHE_CONNECTIONS)))
    size, images, seconds = sum(part[0] for part in parts), sum(part[1] for part in parts), max(part[2] for part in parts)
    if not size:
        return ""
    network = copies.network_bytes / 1e6 / seconds
    text = f" Copy speed: {size / 1e6 / seconds:.0f} MB/s of images, {network:.0f} MB/s on the network."
    link = link_speed(connection.sock.getpeername()[0])
    if link:
        text += (f" This PC's network connection is the limit: it runs at {link} Mbit/s." if network * 8 > link * .6
                 else f" This PC's network connection runs at {link} Mbit/s and is not the limit.")
    text += f" The cache PC needs {1000 * copies.disk_seconds / images:.0f} ms to read an image."
    pacs = pacs_speed()
    return text + (f" The last large study from the PACS came at {pacs:.0f} MB/s." if pacs else "")


def check_shared_cache(body):
    """Try a cache PC without saving it."""
    settings = clean_shared_cache(body)
    if not settings["host"]:
        raise Problem(400, "Enter the cache PC's name or IP address.")
    cache = shared_cache.SharedCache(**settings)
    try:
        with closing(cache.connection()) as connection:
            started = time.monotonic()
            status = cache.read_json(connection, "/v1/status")
            answered = time.monotonic() - started
            count = int(status["studies"])
            speed = shared_speed(cache, connection)
    except shared_cache.SharedCacheError as error:
        return {"ok": False, "message": str(error)}
    except (TypeError, KeyError, ValueError):
        return {"ok": False, "message": "That computer did not answer like PACSman Companion."}
    return {"ok": True, "message": f"Connected in {answered:.1f} s. {count} {'study is' if count == 1 else 'studies are'} ready." + speed}


def clean_settings(data, http_port):
    if not isinstance(data, dict) or not isinstance(data.get("local"), dict) \
            or not isinstance(data.get("servers"), list):
        raise Problem(400, "Invalid settings.")
    local = {"ae_title": ae_title(data["local"].get("ae_title"), "Local AE Title"),
             "listener_port": port_number(data["local"].get("listener_port"), "Listener")}
    if local["listener_port"] == http_port:
        raise Problem(400, f"Listener port must differ from the viewer's web port ({http_port}).")
    if len(data["servers"]) > MAX_SERVERS:
        raise Problem(400, f"At most {MAX_SERVERS} PACS servers can be saved.")
    servers = [clean_server(item) for item in data["servers"]]
    if len({s["id"] for s in servers}) != len(servers):
        raise Problem(400, "Duplicate PACS server id.")
    selected = data.get("selected", "")
    if selected not in {s["id"] for s in servers}:
        selected = servers[0]["id"] if servers else ""
    return {"local": local, "servers": servers, "selected": selected,
            "shared_cache": clean_shared_cache(data.get("shared_cache"))}


def load_config():
    raw = {}
    if SETTINGS_FILE.is_file():
        raw = migrate(json.loads(SETTINGS_FILE.read_text(encoding="utf-8")))
    model = raw.get("model", DEFAULTS["model"])
    if model not in MODELS:
        raise SystemExit('pacs.json model must be "study" or "patient".')
    http_port = port_number(raw.get("http_port", DEFAULTS["http_port"]), "Viewer web port")
    merged = {"local": raw.get("local", DEFAULTS["local"]), "servers": raw.get("servers", []),
              "selected": raw.get("selected", ""), "shared_cache": raw.get("shared_cache")}
    return {**clean_settings(merged, http_port), "model": model, "http_port": http_port}


def write_config(config):
    temporary = SETTINGS_FILE.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, SETTINGS_FILE)


def public_settings():
    return {"local": CONFIG["local"], "servers": CONFIG["servers"], "selected": CONFIG["selected"],
            "shared_cache": CONFIG["shared_cache"],
            "listener": {"state": LISTENER["state"], "message": LISTENER["message"]}}


def save_settings(data):
    global CONFIG
    with DOWNLOAD_LOCK:
        if any(job.get("started") for job in DOWNLOAD_JOBS.values()):
            raise Problem(409, "Pause or finish the current PACS downloads before changing the connection settings.")
        clean = clean_settings(data, CONFIG["http_port"])
        previous, updated = CONFIG, {**CONFIG, **clean}
        write_config(updated)
        CONFIG = updated
        if RUST_VIEWER:
            companion_settings.follow(sys.modules[__name__], previous, updated)
        use_shared_cache()
        start_listener()
    return public_settings()


def pick_server(server_id=None):
    servers = CONFIG["servers"]
    if not servers:
        raise Problem(400, "No PACS server is configured. Open PACS settings and add one.")
    wanted = server_id or CONFIG["selected"]
    for server in servers:
        if server["id"] == wanted:
            return server
    if server_id:
        raise Problem(404, "Unknown PACS server. Reload the page.")
    return servers[0]


# ------------------------------------------------------------ DICOM network

def association(context, server, storage_handler=None):
    ae = AE(ae_title=CONFIG["local"]["ae_title"])
    ae.acse_timeout = 8
    ae.dimse_timeout = 30
    # C-MOVE may receive images on a separate connection while its control connection is quiet.
    ae.network_timeout = 120 if any(context in models[1:] for models in MODELS.values()) else 30
    ae.maximum_pdu_size = RECEIVE_PDU_SIZE
    ae.add_requested_context(context)
    roles, handlers = [], []
    if storage_handler:
        for storage in STORAGE:
            ae.add_requested_context(storage, SYNTAXES)
            roles.append(build_role(storage, scp_role=True))
        handlers.append((evt.EVT_C_STORE, storage_handler))
    assoc = ae.associate(server["host"], server["port"], ae_title=server["ae_title"],
                         ext_neg=roles, evt_handlers=handlers)
    if not assoc.is_established:
        raise TransferUnavailable(502, f"Could not connect to {server['description'] or server['ae_title']} "
                           f"({server['host']}:{server['port']}). Check the address, port, AE Titles "
                           "and that the PACS accepts this workstation.")
    return assoc


def echo(server, local_ae):
    """C-ECHO a server definition without saving it."""
    ae = AE(ae_title=local_ae)
    ae.acse_timeout = 8
    ae.dimse_timeout = 10
    ae.network_timeout = 10
    ae.add_requested_context(sop.Verification)
    assoc = ae.associate(server["host"], server["port"], ae_title=server["ae_title"])
    if not assoc.is_established:
        return {"ok": False, "message": "No association. Check the address, port and AE Titles, and that "
                                        "the PACS has this workstation's AE Title registered."}
    try:
        status = assoc.send_c_echo()
        code = getattr(status, "Status", None)
        if code == 0:
            return {"ok": True, "message": "C-ECHO succeeded."}
        return {"ok": False, "message": f"PACS answered C-ECHO with status {status_text(code)}."}
    finally:
        if assoc.is_established:
            assoc.release()


def study_order(item):
    def first(tag):
        return (item.get(tag, {}).get("Value") or [""])[0] or ""
    return first("00080020"), first("00080030"), first("0020000D")


def query(filters, limit, server, weekdays=False, newest=False, replaced=lambda: False):
    request = Dataset()
    request.QueryRetrieveLevel = "STUDY"
    request.NumberOfStudyRelatedInstances = ""
    for key in KEYS + RETURN_KEYS:
        setattr(request, key, filters.get(key, ""))
    result = []
    recent = {}
    code = None
    cancelled = False
    find_model = MODELS[CONFIG["model"]][0]
    assoc = association(find_model, server)
    try:
        for status, ds in assoc.send_c_find(request, find_model):
            code = getattr(status, "Status", None)
            if code in (0xFF00, 0xFF01):
                if ds and ds.get("StudyInstanceUID") and not cancelled:
                    if not weekdays or is_weekday(str(ds.get("StudyDate", ""))):
                        item = ds.to_json_dict()
                        if newest:
                            recent[str(ds.StudyInstanceUID)] = item
                            if len(recent) > limit:
                                del recent[min(recent, key=lambda key: study_order(recent[key]))]
                        else:
                            result.append(item)
                if (len(result) == limit or replaced()) and not cancelled:
                    assoc.send_c_cancel(1, query_model=find_model)
                    cancelled = True
            elif code == 0 or (code == 0xFE00 and cancelled):
                return sorted(recent.values(), key=study_order, reverse=True) if newest else result
            else:
                break
        raise Problem(502, f"PACS C-FIND failed (status {status_text(code)}).")
    finally:
        if assoc.is_established:
            assoc.release()


FEW_STUDIES = 50  # No PACS is expected to cut off an answer this short.


SEARCH_TURNS = {}  # The newest search for the filter boxes of each patient list.


def search_replaced(turn):
    """Return a check for whether the same patient list has asked for something else since."""
    source, number = turn.split(".") if turn else ("", 0)
    number = int(number)
    if turn:
        SEARCH_TURNS[source] = max(number, SEARCH_TURNS.get(source, 0))
    return lambda: bool(turn) and SEARCH_TURNS[source] > number


def newest_studies(filters, limit, server, weekdays=False, replaced=lambda: False):
    """Find the newest studies, also when the PACS cuts off a long answer.

    A PACS may send only its first few hundred matches, in an order of its own, and does not say so. The newest
    studies can then be missing. So a search that can match many studies asks for the newest days first and goes
    back in time until there are enough.
    """
    def ask(criteria):
        found = [] if replaced() else query(criteria, limit, server, weekdays, True, replaced)
        if replaced():
            raise Problem(409, "A newer search replaced this one.")
        return {item["0020000D"]["Value"][0]: item for item in found}

    def newest(found):
        return sorted(found.values(), key=study_order, reverse=True)[:limit]

    first, last = date(1900, 1, 1), date(2099, 12, 31)
    if wanted := filters.get("StudyDate"):
        try:
            first, last = [datetime.strptime(day, "%Y%m%d").date() for day in wanted.split("-")]
        except ValueError:
            first = last  # One day, or a form that is left to the PACS.
        if last - first <= timedelta(days=1):
            return newest(ask(filters))
    whole = {}
    if any(filters.get(key) for key in KEYS if key not in ("StudyDate", "ModalitiesInStudy")):
        whole = ask(filters)
        if len(whole) < FEW_STUDIES:
            return newest(whole)
    found = {}
    day, days = min(date.today(), last), 1
    if day < first:
        return newest(ask(filters))
    until = last  # The first step includes studies with a date in the future.
    while True:
        since = max(first, day)
        part = ask({**filters, "StudyDate": f"{since:%Y%m%d}-{until:%Y%m%d}"})
        found.update(part)
        if len(found) >= limit or since == first:
            break
        # Longer steps where there are few studies, and shorter ones where an answer could get too long.
        days = days * 4 if len(part) < 10 else days * 2 if len(part) < FEW_STUDIES else days if len(part) < 100 else max(1, days // 2)
        until = since - timedelta(days=1)
        day = max(first, until - timedelta(days=min(days, (until - first).days + 1) - 1))
    if len(found) < limit and not wanted and not whole:
        whole = ask(filters)  # Studies without a date are in none of the steps.
    return newest({**whole, **found})


def status_text(code):
    return f"0x{code:04X}" if code is not None else "no response"


# ---------------------------------------------------------------- listener

def hold_stage(stage):
    """Call with TRANSFER_LOCK held so the folder stays in place after the lock is released."""
    STAGE_READS[stage] = STAGE_READS.get(stage, 0) + 1


def release_stage(stage):
    with TRANSFER_LOCK:
        STAGE_READS[stage] -= 1
        if not STAGE_READS[stage]:
            del STAGE_READS[stage]
            STAGE_READ_DONE.notify_all()


def wait_for_stage_reads(stage):
    """Call with TRANSFER_LOCK held, before moving or removing a staging folder."""
    STAGE_READ_DONE.wait_for(lambda: stage not in STAGE_READS, timeout=10)


def compact_uid(value):
    return sha256(uid(value).encode("ascii")).hexdigest()[:16]


def store_object(ds, encoded, study, stage, header=None):
    """Write one received object, as the PACS sent it, into the staging folder; return the C-STORE status."""
    try:
        if uid(ds.StudyInstanceUID) != study:
            return 0xA900
        directory = stage / compact_uid(ds.SeriesInstanceUID)
        directory.mkdir(exist_ok=True)
        path = directory / (compact_uid(ds.SOPInstanceUID) + ".dcm")
        temporary = path.with_suffix(".part")
        try:
            temporary.write_bytes(encoded)
            with TRANSFER_LOCK:
                new = not path.exists()
                temporary.replace(path)
                transfer = TRANSFERS.get((study, stage.parent.name))
                file = (directory.name, path.name)
                if transfer and transfer["stage"] == stage and file in transfer["awaited"]:
                    del transfer["awaited"][file]  # The viewer already lists it.
                elif new and transfer and transfer["stage"] == stage:
                    transfer["files"].append(file)
                    if header is not None and len(transfer["headers"]) < VIEWER_INDEX_LIMIT:
                        transfer["headers"][file] = header
        finally:
            temporary.unlink(missing_ok=True)
        return 0
    except Exception:
        return 0xA700


def trusted_sender(ae_title, address):
    """A sender counts when its AE Title or address matches any configured PACS server."""
    for server in CONFIG["servers"]:
        if str(ae_title).strip() == server["ae_title"].strip():
            return True
        try:
            if address in {info[4][0] for info in socket.getaddrinfo(server["host"], None)}:
                return True
        except OSError:
            continue
    return False


def listener_store(event):
    requestor = event.assoc.requestor
    trusted = getattr(event.assoc, "pacsman_trusted", None)
    if trusted is None:
        trusted = event.assoc.pacsman_trusted = trusted_sender(requestor.ae_title, requestor.address)
    if not trusted:
        LISTENER["rejected"] = f"{str(requestor.ae_title).strip()} at {requestor.address}"
        return 0x0124
    study = str(event.dataset.get("StudyInstanceUID", ""))
    with ACTIVE_LOCK:
        target = ACTIVE.get(study)
    if not target:
        return 0xC000
    stage, receipt = target
    return store_received(event, study, stage, receipt)


def store_received(event, study, stage, receipt):
    give_way(receipt)
    if receipt is not None:
        with receipt.store_lock:
            if receipt.stopped.is_set():
                return 0xA700
            return record_received(event, study, stage, receipt)
    return record_received(event, study, stage, receipt)


def record_received(event, study, stage, receipt):
    dataset = event.dataset
    if receipt is not None and receipt.receive_limit is not None:
        size = event.request.DataSet.getbuffer().nbytes
        if not receipt.receive_limit(size):
            return 0xA700
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, stage.parent.name))
        preview = (transfer is not None and transfer["stage"] == stage and
                   len(transfer["headers"]) < VIEWER_INDEX_LIMIT)
    header = viewer_header(dataset) if preview or (receipt is not None and receipt.image_index is not None) else None
    status = store_object(dataset, event.encoded_dataset(), study, stage, header)
    if status == 0 and receipt is not None:
        receipt.record(event.request.DataSet.getbuffer().nbytes, compact_uid(dataset.SOPInstanceUID))
        receipt.index_image(dataset, header)
    return status


class Opening:
    """The transfer of the studies that a person wants to see in one viewer."""
    def __init__(self, viewer, studies):
        self.viewer = viewer
        self.studies = set(studies)
        self.lock = Lock()
        self.stopped = Event()
        self.done = Event()
        self.transferring = False
        self.receipts = []
        self.associations = []

    def check(self):
        if self.stopped.is_set():
            raise OpeningStopped()

    def follow(self, receipt=None, assoc=None):
        with self.lock:
            if receipt is not None:
                self.receipts.append(receipt)
            if assoc is not None:
                self.associations.append(assoc)
            stopped = self.stopped.is_set()
        if stopped:
            self.stop()
            raise OpeningStopped()

    def stop(self):
        with self.lock:
            self.stopped.set()
            receipts, associations = list(self.receipts), list(self.associations)
        for receipt in receipts:
            receipt.stopped.set()
        for assoc in associations:
            if assoc.is_established:
                assoc.abort(block=False)


def stop_openings(viewer, studies):
    """Stop what is still on its way to this viewer, except these studies."""
    if not viewer:
        return
    with OPENINGS_LOCK:
        replaced = [opening for opening in OPENINGS
                    if opening.viewer == viewer and not opening.studies <= set(studies)]
    for opening in replaced:
        opening.stop()
    # A PACS can refuse a second connection until the first one has closed.
    deadline = time.monotonic() + 1
    for opening in replaced:
        opening.done.wait(max(0, deadline - time.monotonic()))


def give_way(receipt):
    """Let a download wait for the study that a person is opening now."""
    if receipt is None or not receipt.gives_way:
        return
    deadline = time.monotonic() + GIVE_WAY_SECONDS
    while any(opening.transferring for opening in list(OPENINGS)) and time.monotonic() < deadline:
        if receipt.stopped.wait(.05):
            return


class TransferStats:
    def __init__(self, progress, index_images=False, received_instances=None, receive_limit=None):
        self.progress = progress
        self.lock = Lock()
        self.samples = deque([(time.monotonic(), 0)])
        self.received = 0
        self.last_report = None
        self.last_received = None
        self.stopped = Event()
        self.gives_way = False
        self.store_lock = Lock()
        self.image_index = {} if index_images else None
        self.received_instances = received_instances
        self.receive_limit = receive_limit

    def index_image(self, dataset, header):
        with self.lock:
            if self.image_index is None:
                return
            if len(self.image_index) >= VIEWER_INDEX_LIMIT or header is None:
                self.image_index = None
                return
            key = (str(dataset.SeriesInstanceUID), str(dataset.SOPInstanceUID))
            self.image_index[key] = header

    def save_index(self, directory, count):
        with self.lock:
            if self.image_index and len(self.image_index) == count:
                write_viewer_index(directory, [self.image_index[key] for key in sorted(self.image_index)])

    def record(self, size, instance=None):
        with self.lock:
            self.received += size
            if self.received_instances is not None and instance is not None:
                self.received_instances.add(instance)
            now = time.monotonic()
            self.last_received = now
            if self.last_report is None or now - self.last_report >= .25:
                self.report(now)

    def report(self, now):
        while len(self.samples) > 1 and now - self.samples[1][0] >= 2:
            self.samples.popleft()
        start, previous = self.samples[0]
        speed = (self.received - previous) / max(now - start, .001)
        self.samples.append((now, self.received))
        self.last_report = now
        try:
            event = {"received_bytes": self.received, "bytes_per_second": round(speed)}
            if self.received_instances is not None:
                event["received_instances"] = len(self.received_instances)
            self.progress(event)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def finish(self):
        with self.lock:
            if self.received:
                self.report(time.monotonic())


def stop_listener():
    server = LISTENER["server"]
    LISTENER["server"] = None
    if server is not None:
        server.shutdown()


def start_listener():
    """(Re)start the Storage SCP that receives C-MOVE deliveries. Only runs when a server needs it."""
    stop_listener()
    if not any(s["retrieve"] == "C-MOVE" for s in CONFIG["servers"]):
        LISTENER.update(state="off", message="Not running: no PACS server uses C-MOVE.")
        return
    local = CONFIG["local"]
    ae = AE(ae_title=local["ae_title"])
    ae.require_called_aet = True
    ae.maximum_pdu_size = RECEIVE_PDU_SIZE
    ae.acse_timeout = 8
    ae.dimse_timeout = 30
    ae.network_timeout = 30
    for storage in STORAGE:
        ae.add_supported_context(storage, SYNTAXES)
    ae.add_supported_context(sop.Verification)
    try:
        LISTENER["server"] = ae.start_server(("0.0.0.0", local["listener_port"]), block=False,
                                             evt_handlers=[(evt.EVT_C_STORE, listener_store)])
    except OSError as error:
        LISTENER.update(state="error", message=f"Cannot listen on port {local['listener_port']}: "
                                               f"{error.strerror or error}. Choose another listener port.")
        return
    LISTENER.update(state="listening", message=f"Listening on port {local['listener_port']} "
                                               f"as {local['ae_title']}.")


# --------------------------------------------------------------- retrieval

def cache_root(server, temporary=False):
    # Same inputs as before multi-server support, so existing caches stay valid.
    endpoint = [server["host"], server["port"], server["ae_title"], CONFIG["local"]["ae_title"], CONFIG["model"]]
    if COMPANION_MODE:
        endpoint.append("companion")
    base = SESSION_CACHE if temporary and SESSION_CACHE is not None else download_roots()[0]
    key = sha256(json.dumps(endpoint + (["session"] if base == SESSION_CACHE else [])).encode()).hexdigest()[:16]
    return base / key


def count_objects(stage):
    return len(list(stage.glob("*/*.dcm")))


def is_weekday(value):
    try:
        return time.strptime(value, "%Y%m%d").tm_wday < 5
    except ValueError:
        return False


def retrieval_progress(status, progress):
    if status is None:
        return
    complete = getattr(status, "NumberOfCompletedSuboperations", None)
    remaining = getattr(status, "NumberOfRemainingSuboperations", None)
    failed = getattr(status, "NumberOfFailedSuboperations", 0) or 0
    warning = getattr(status, "NumberOfWarningSuboperations", 0) or 0
    if complete is not None:
        total = complete + remaining + failed + warning if remaining is not None else None
        progress({"completed": complete, "total": total})


def reverse_get_plan(study, patient, server):
    find_model = MODELS[CONFIG["model"]][0]
    assoc = association(find_model, server)
    try:
        def find(request):
            nonlocal assoc
            if not assoc.is_established:
                assoc = association(find_model, server)
            rows = []
            code = None
            for status, dataset in assoc.send_c_find(request, find_model):
                code = getattr(status, "Status", None)
                if code in (0xFF00, 0xFF01) and dataset is not None:
                    rows.append(dataset)
            if code != 0 or not rows:
                raise ValueError("PACS did not return an instance inventory.")
            return rows

        request = identifier(study, patient)
        request.QueryRetrieveLevel = "SERIES"
        request.SeriesInstanceUID = ""
        request.SeriesNumber = ""
        request.NumberOfSeriesRelatedInstances = ""
        series = [row for row in find(request) if getattr(row, "NumberOfSeriesRelatedInstances", None) != 0]
        series.sort(key=lambda row: (getattr(row, "NumberOfSeriesRelatedInstances", None) in (1, 2),
                                     int(getattr(row, "SeriesNumber", None) or 0), str(row.SeriesInstanceUID)))
        for row in series:
            request = identifier(study, patient)
            request.QueryRetrieveLevel = "IMAGE"
            request.SeriesInstanceUID = uid(str(row.SeriesInstanceUID))
            request.SOPInstanceUID = ""
            request.InstanceNumber = ""
            request.ImagePositionPatient = ""
            request.ImageOrientationPatient = ""
            images = find(request)
            instances = {uid(str(image.SOPInstanceUID)): image for image in images}
            expected = getattr(row, "NumberOfSeriesRelatedInstances", None)
            if expected and int(expected) != len(instances):
                raise ValueError("PACS returned an incomplete instance inventory.")
            def axial_position(image):
                orientation = getattr(image, "ImageOrientationPatient", None)
                position = getattr(image, "ImagePositionPatient", None)
                if orientation and len(orientation) == 6 and position and len(position) == 3:
                    if abs(orientation[0] * orientation[4] - orientation[1] * orientation[3]) >= .5:
                        return float(position[2])
                return None

            positions = {instance: axial_position(image) for instance, image in instances.items()}
            if None in positions.values() or len(set(positions.values())) < 2:
                positions = {instance: int(getattr(image, "InstanceNumber", None) or 0)
                             for instance, image in instances.items()}
            for instance in sorted(instances, key=lambda instance: (positions[instance], instance), reverse=True):
                yield request.SeriesInstanceUID, instance
    finally:
        if assoc.is_established:
            assoc.release()


def series_counts(study, patient, server):
    """The number of images in each series, for the series whose count the PACS tells."""
    find_model = MODELS[CONFIG["model"]][0]
    request = identifier(study, patient)
    request.QueryRetrieveLevel = "SERIES"
    request.SeriesInstanceUID = ""
    request.NumberOfSeriesRelatedInstances = ""
    assoc = association(find_model, server)
    counts = {}
    try:
        for status, dataset in assoc.send_c_find(request, find_model):
            if getattr(status, "Status", None) in (0xFF00, 0xFF01) and dataset is not None:
                series, count = dataset.get("SeriesInstanceUID"), dataset.get("NumberOfSeriesRelatedInstances")
                if series and count:
                    counts[str(series)] = int(count)
    finally:
        if assoc.is_established:
            assoc.release()
    return counts


def count_series(study, patient, server, stage):
    """Ask how many images each series has, so the viewer can finish one before the whole study arrives."""
    def ask():
        try:
            counts = series_counts(study, patient, server)
        except Exception:
            return  # The viewer then waits for the whole study.
        with TRANSFER_LOCK:
            transfer = TRANSFERS.get((study, stage.parent.name))
            if transfer and transfer["stage"] == stage:
                transfer["series"] = {**transfer.get("series", {}), **counts}
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, stage.parent.name))
        if not transfer or transfer["stage"] != stage or transfer["finished"]:
            return
    Thread(target=ask, daemon=True).start()


def retrieve_get(study, patient, server, stage, progress, receipt, job=None):
    model = MODELS[CONFIG["model"]][1]
    assoc = association(model, server, lambda event: store_received(event, study, stage, receipt))
    try:
        bind_download_association(job, assoc)
        if not any(c.as_scp for c in assoc.accepted_contexts if c.abstract_syntax in STORAGE):
            raise Problem(502, "PACS did not accept a supported Storage SCP role for C-GET. "
                               "Try the C-MOVE protocol for this server.")
        progress({"phase": "downloading"})
        count_series(study, patient, server, stage)
        request = identifier(study, patient)
        code = None
        for status, _ in assoc.send_c_get(request, model):
            if receipt.stopped.is_set():
                raise Problem(409, "Download interrupted.")
            code = getattr(status, "Status", None)
            retrieval_progress(status, progress)
    finally:
        if assoc.is_established and not receipt.stopped.is_set():
            assoc.release()
    if receipt.stopped.is_set():
        raise Problem(409, "Download interrupted.")
    count = count_objects(stage)
    if code != 0 or not count:
        error = TransferUnavailable if code is None else Problem
        raise error(502, f"C-GET did not complete with images (status {status_text(code)}, "
                           f"{count} unique objects received). Check PACS storage classes and transfer syntaxes.")
    return count


def retrieve_move(study, patient, server, stage, progress, receipt, job=None):
    if LISTENER["state"] != "listening":
        raise Problem(502, f"C-MOVE needs the local listener. {LISTENER['message']}")
    local = CONFIG["local"]
    model = MODELS[CONFIG["model"]][2]
    LISTENER.pop("rejected", None)
    with ACTIVE_LOCK:
        ACTIVE[study] = (stage, receipt)
    try:
        assoc = association(model, server)
        try:
            bind_download_association(job, assoc)
            code = None
            progress({"phase": "downloading"})
            count_series(study, patient, server, stage)
            for status, _ in assoc.send_c_move(identifier(study, patient), local["ae_title"], model):
                if receipt.stopped.is_set():
                    raise Problem(409, "Download interrupted.")
                code = getattr(status, "Status", None)
                retrieval_progress(status, progress)
        finally:
            if assoc.is_established and not receipt.stopped.is_set():
                assoc.release()
        if receipt.stopped.is_set():
            raise Problem(409, "Download interrupted.")
        count = count_objects(stage)
        deadline = time.monotonic() + 5
        while code == 0 and not count and time.monotonic() < deadline and not receipt.stopped.wait(.25):
            count = count_objects(stage)
    finally:
        with ACTIVE_LOCK:
            ACTIVE.pop(study, None)
    if code == 0xA801:
        raise Problem(502, f"The PACS does not know the move destination \"{local['ae_title']}\". Register it "
                           f"in the PACS with this computer's IP address and listener port {local['listener_port']}.")
    if (code != 0 or not count) and LISTENER.get("rejected"):
        raise Problem(502, f"Images from {LISTENER['rejected']} were refused because no configured PACS server "
                           "has that AE Title or address. Add it in PACS settings if it belongs to your PACS.")
    if code != 0 or not count:
        error = TransferUnavailable if code is None else Problem
        raise error(502, f"C-MOVE did not deliver images (status {status_text(code)}, {count} unique objects "
                           f"received). The PACS must be able to reach this computer on port "
                           f"{local['listener_port']} as \"{local['ae_title']}\"; check the firewall.")
    return count


def identifier(study, patient):
    request = Dataset()
    request.QueryRetrieveLevel = "STUDY"
    request.StudyInstanceUID = study
    if CONFIG["model"] == "patient":
        request.PatientID = patient
    return request


def image_identifier(study, patient, series, instances):
    request = identifier(study, patient)
    request.QueryRetrieveLevel = "IMAGE"
    request.SeriesInstanceUID = series
    request.SOPInstanceUID = list(instances)
    return request


def retrieve_images(study, patient, server, stage, receipt, job, wanted, whole_series=False):
    """Get only these (series, instance) pairs from the PACS, or every image of their series.

    Return False if the PACS does not deliver them that way. Whole series count as delivered once the PACS
    says it has sent everything, as for a whole study.
    """
    moving = server["retrieve"] == "C-MOVE"
    if moving and LISTENER["state"] != "listening":
        return False
    model = MODELS[CONFIG["model"]][2 if moving else 1]
    if moving:
        with ACTIVE_LOCK:
            ACTIVE[study] = (stage, receipt)
    try:
        assoc = association(model, server, None if moving else
                            lambda event: store_received(event, study, stage, receipt))
        try:
            bind_download_association(job, assoc)
            for series, entries in groupby(wanted, key=lambda pair: pair[0]):
                for instances in ([None] if whole_series else batched((instance for _, instance in entries), 16)):
                    if whole_series:
                        request = identifier(study, patient)
                        request.QueryRetrieveLevel = "SERIES"
                        request.SeriesInstanceUID = series
                    else:
                        request = image_identifier(study, patient, series, instances)
                    statuses = (assoc.send_c_move(request, CONFIG["local"]["ae_title"], model) if moving
                                else assoc.send_c_get(request, model))
                    code = None
                    for status, _ in statuses:
                        if receipt.stopped.is_set():
                            raise Problem(409, "Download interrupted.")
                        code = getattr(status, "Status", None)
                    if code != 0:
                        return False
        finally:
            if assoc.is_established and not receipt.stopped.is_set():
                assoc.release()
        paths = [stage / compact_uid(series) / (compact_uid(instance) + ".dcm") for series, instance in wanted if instance]
        # After a C-MOVE the last images can still be arriving on the other connection.
        deadline = time.monotonic() + (5 if moving else 0)
        while not (complete := all(path.is_file() for path in paths)) and time.monotonic() < deadline:
            if receipt.stopped.wait(.1):
                raise Problem(409, "Download interrupted.")
        return complete or whole_series
    except (TransferUnavailable, ValueError, RuntimeError):
        return False
    finally:
        if moving:
            with ACTIVE_LOCK:
                ACTIVE.pop(study, None)


class SharedCopy:
    """The files still to copy from the cache PC.

    An image that the viewer asks for goes to the front, followed by the rest of its series, which MPR waits for.
    """
    def __init__(self, files):
        self.waiting = OrderedDict.fromkeys(files)
        self.copying = set()
        self.stopped = Event()
        self.changed = Condition()
        self.network_bytes = 0
        self.disk_seconds = 0
        self.headers = {}  # As the cache PC listed them, so they are not read from the images again
        self.wanted = None  # The series that the viewer reads
        self.wanted_at = 0

    def count(self, connection):
        with self.changed:
            self.network_bytes += connection.received
            self.disk_seconds += connection.disk_seconds

    def note_read(self, file):
        with self.changed:
            self.wanted, self.wanted_at = file[0], time.monotonic()

    def next(self, spare=False):
        """Take the next file, or None at the end. While the viewer reads one series, spare connections leave the
        others alone: on a slow PC, copying them would hold up those reads and MPR."""
        with self.changed:
            while spare and self.waiting and not self.stopped.is_set() and self.wanted not in (None, next(iter(self.waiting))[0]):
                idle = time.monotonic() - self.wanted_at
                if idle >= SHARED_COPY_PAUSE:
                    break
                self.changed.wait(SHARED_COPY_PAUSE - idle)
            if not self.waiting:
                return None
            file, _ = self.waiting.popitem(last=False)
            self.copying.add(file)
            return file

    def done(self, file):
        with self.changed:
            self.copying.discard(file)
            self.changed.notify_all()

    def stop(self):
        with self.changed:
            self.waiting.clear()
            self.changed.notify_all()

    def wait(self, file, timeout):
        with self.changed:
            if file in self.waiting:
                first = next(iter(self.waiting))
                if first[0] != file[0]:
                    for other in reversed([other for other in self.waiting if other[0] == file[0]]):
                        self.waiting.move_to_end(other, last=False)
                self.waiting.move_to_end(file, last=False)
            self.changed.wait_for(lambda: file not in self.waiting and file not in self.copying, timeout)


def copy_shared_files(cache, study, copies, stage, receipt):
    """Copy files from the cache PC into the staging folder. Files it no longer has are left out."""
    def copy_file(connection, series, name):
        if (stage / series / name).is_file():
            return  # A resumed download already has it.
        data = cache.read(connection, f"/v1/studies/{study}/{series}/{name}")
        if data is None:
            return
        header = copies.headers.get((series, name))
        try:
            dataset = dcmread(BytesIO(data), stop_before_pixels=True,
                              specific_tags=IDENTITY_TAGS if header else VIEWER_METADATA_TAGS)
            if (compact_uid(dataset.SeriesInstanceUID), compact_uid(dataset.SOPInstanceUID) + ".dcm") != (series, name):
                return
            header = header or viewer_header(dataset)
        except (InvalidDicomError, AttributeError, ValueError, Problem):
            return  # The PACS replaces a damaged file.
        with receipt.store_lock:
            if receipt.stopped.is_set():
                return
            if store_object(dataset, data, study, stage, header) == 0:
                receipt.record(len(data), name.removesuffix(".dcm"))
                receipt.index_image(dataset, header)

    def copy(spare):
        with closing(cache.connection(shared_cache.COPY_TIMEOUT)) as connection:
            try:
                while not receipt.stopped.is_set() and (file := copies.next(spare)):
                    try:
                        give_way(receipt)
                        copy_file(connection, *file)
                    finally:
                        copies.done(file)
            finally:
                copies.count(connection)

    copies.stopped = receipt.stopped
    try:
        with ThreadPoolExecutor(max_workers=SHARED_CACHE_CONNECTIONS) as pool:
            tasks = [pool.submit(copy, number > 0) for number in range(min(SHARED_CACHE_CONNECTIONS, len(copies.waiting)))]
            for task in tasks:
                try:
                    task.result()
                except shared_cache.SharedCacheError:
                    copies.stop()  # What has not arrived comes from the PACS.
    finally:
        copies.stop()


def list_shared_files(study, stage, files, index, copies):
    """Show the viewer the whole study at once. Each image it asks for is then copied first.

    Return the number of images in each series, or nothing if some files could not be listed.
    """
    headers, index_series = {}, {}
    for item in index:
        try:
            if item["0020000D"]["Value"][0] == study:
                file = compact_uid(item["0020000E"]["Value"][0]), compact_uid(item["00080018"]["Value"][0]) + ".dcm"
                index_series[file] = item["0020000E"]["Value"][0]
                headers[file] = json.dumps(item, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        except (KeyError, IndexError, TypeError, AttributeError, UnicodeError, Problem):
            continue
    copies.headers = headers
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, stage.parent.name))
        if not transfer or transfer["stage"] != stage:
            return {}
        transfer["copies"] = copies
        for file in files:
            if file in headers and len(transfer["headers"]) < VIEWER_INDEX_LIMIT:
                transfer["files"].append(file)
                transfer["headers"][file] = headers[file]
                transfer["awaited"][file] = index_series[file]
    return Counter(index_series[file] for file in files) if index_series.keys() >= set(files) else {}


def reuse_stored_images(study, stage, receipt):
    """Put the images that this PC already has into the staging folder, and return them as (series folder, file name)."""
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, stage.parent.name))
        if transfer and not transfer["finished"]:
            return set()  # The viewer follows what arrives. A study that was stored here opened without a transfer.
    copies = [directory for companion in (False, True) for directory in cache_study_directories(companion=companion)
              if study_key(directory)[0] == study]
    if SESSION_CACHE is not None:
        copies += [directory for directory in SESSION_CACHE.glob("*/" + study) if directory.is_dir()]
    reused, reports = set(), read_reports(stage)
    for directory in sorted(map(extended_io_path, copies), key=count_objects, reverse=True):
        headers = {}
        try:
            for item in json.loads(viewer_metadata(directory)):
                key = item["0020000E"]["Value"][0], item["00080018"]["Value"][0]
                if item["0020000D"]["Value"][0] == study:
                    headers[compact_uid(key[0]), compact_uid(key[1]) + ".dcm"] = (
                        key, json.dumps(item, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        except (OSError, InvalidDicomError, ValueError, KeyError, IndexError, TypeError, AttributeError, Problem):
            continue  # A damaged copy is replaced as a whole.
        reports |= read_reports(directory)
        for (series, name), (key, header) in headers.items():
            target = stage / series / name
            if target.is_file():
                continue
            try:
                target.parent.mkdir(exist_ok=True)
                link_or_copy(directory / series / name, target)
            except OSError:
                target.unlink(missing_ok=True)
                continue  # It was cleared meanwhile.
            reused.add((series, name))
            with receipt.lock:
                if receipt.image_index is not None:
                    receipt.image_index[key] = header
                if receipt.received_instances is not None:
                    receipt.received_instances.add(name.removesuffix(".dcm"))
    write_reports(stage, reports)
    return reused


def drop_images(stage, receipt, files):
    """Take reused images out of the staging folder again. The stored copy keeps them."""
    for series, name in files:
        (stage / series / name).unlink(missing_ok=True)
    with receipt.lock:
        if receipt.image_index is not None:
            for key in [key for key in receipt.image_index
                        if (compact_uid(key[0]), compact_uid(key[1]) + ".dcm") in files]:
                del receipt.image_index[key]
        if receipt.received_instances is not None:
            receipt.received_instances.difference_update(name.removesuffix(".dcm") for _, name in files)


REPORTS_NAME = "removed-reports-v1.json"
REPORT_CLASSES = "1.2.840.10008.5.1.4.1.1.88."


def read_reports(directory):
    """The structured reports that were removed from this copy, as (series folder, file name)."""
    try:
        return {(str(series), str(name)) for series, name in
                json.loads(extended_io_path(directory / REPORTS_NAME).read_bytes())}
    except (OSError, ValueError, TypeError):
        return set()


def write_reports(directory, reports):
    """Remember removed reports, so that a copy without them is not taken for an incomplete one."""
    path = extended_io_path(directory / REPORTS_NAME)
    if reports:
        path.write_text(json.dumps(sorted(reports)), encoding="ascii")
    else:
        path.unlink(missing_ok=True)


def remove_reports(directory, study, receipt=None):
    """Remove the structured reports (SR) from a received copy before it gets its final place. PACSman cannot show them.

    Images and every other kind of object stay. A study of nothing but reports is left as it is.
    """
    found, others = set(), False
    for folder in directory.glob("*/"):
        for path in folder.glob("*.dcm"):
            try:
                header = dcmread(path, stop_before_pixels=True, specific_tags=["Modality", "SOPClassUID"])
                report = header.get("Modality") == "SR" and str(header.get("SOPClassUID", "")).startswith(REPORT_CLASSES)
            except (OSError, ValueError, InvalidDicomError):
                report = False
            if not report:
                others = True
                break  # A series has one modality.
            found.add((folder.name, path.name))
    if not found or not others:
        return
    removed = set()
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, directory.parent.name))
        if transfer and transfer["stage"] == directory:
            transfer["removed"] = found
        wait_for_stage_reads(directory)
        for series, name in found:
            try:
                (directory / series / name).unlink()
                removed.add((series, name))
            except OSError:
                continue  # Another program has it open, so it stays in this copy.
    for series in {series for series, _ in removed}:
        try:
            (directory / series).rmdir()
        except OSError:
            pass
    write_reports(directory, read_reports(directory) | removed)
    if receipt is not None:
        drop_images(directory, receipt, removed)
    # A copy of a stored study brings its lists along. They are made again without the reports.
    for name in (VIEWER_INDEX_NAME, DOWNLOAD_SUMMARY_NAME):
        (directory / name).unlink(missing_ok=True)


def retrieve_missing(study, patient, server, stage, progress, receipt, job, expected=None):
    """Use the images on this PC, then those of the cache PC, and get only what both lack from the PACS.

    Return the image count, or None if the whole study has to come from the PACS. expected is the PACS's image count,
    if it was asked already.
    """
    reused = reuse_stored_images(study, stage, receipt)
    count = retrieve_shared(study, patient, server, stage, progress, receipt, job, reused, expected)
    if count is None:
        drop_images(stage, receipt, reused)  # The PACS may have replaced some of them.
        write_reports(stage, set())
    return count


def shared_files(study, with_index):
    """List the cache PC's files of a study, how many objects they account for, the reports that were removed from them,
    and their headers if wanted."""
    cache = SHARED_CACHE
    if cache is None or not cache.available():
        return [], 0, [], []
    try:
        with closing(cache.connection()) as connection:
            files, accounted, reports = cache.files(connection, study)
            return files, accounted, reports, cache.index(connection, study) if files and with_index else []
    except shared_cache.SharedCacheError:
        return [], 0, [], []


def retrieve_shared(study, patient, server, stage, progress, receipt, job, reused, known):
    """Copy what this PC lacks from the cache PC, and the rest from the PACS. Return as retrieve_missing() does."""
    cache, started = SHARED_CACHE, time.monotonic()
    files, accounted, removed, index = shared_files(study, job is None and not reused)
    reports = read_reports(stage)
    files = [file for file in files if file not in reports]
    write_reports(stage, reports | set(removed))
    if not files and not reused:
        return None
    progress({"phase": "downloading", **({"source": "cache"} if files else {})})
    copies = SharedCopy([file for file in files if file not in reused])
    listed_series = {} if reused else list_shared_files(study, stage, files, index, copies)
    count_series(study, patient, server, stage)

    def checked(task):
        expected = task.result()
        progress({"total": max(len(files), expected or 0)})
        # Not every PACS counts the images of a series. If the study's count matches the copy, the copy's counts
        # are right, so MPR of one series does not have to wait for the others.
        if expected is not None and expected <= max(len(files), accounted):
            with TRANSFER_LOCK:
                transfer = TRANSFERS.get((study, stage.parent.name))
                if transfer and transfer["stage"] == stage:
                    transfer["series"] = {**listed_series, **transfer.get("series", {})}

    # The PACS is asked while the images are copied, so the check adds little or no waiting.
    checker = ThreadPoolExecutor(max_workers=1)
    try:
        checking = checker.submit(lambda: pacs_instance_count(study, patient, server) if known is None else known)
        checking.add_done_callback(checked)
        if copies.waiting:
            copy_shared_files(cache, study, copies, stage, receipt)
        copied, copied_at = count_objects(stage), time.monotonic()
        while True:
            if receipt.stopped.is_set():
                raise Problem(409, "Download interrupted.")
            try:
                expected = checking.result(timeout=.1)
                break
            except FutureTimeout:
                continue
    finally:
        checker.shutdown(wait=False)
    count = complete_shared(study, patient, server, stage, progress, receipt, job, len(files), accounted, expected,
                            reused.difference(files))
    if files:
        log_shared_copy(copies, len(files), copied, receipt.received, copied_at - started, time.monotonic() - copied_at,
                        expected, count)
    return count


def complete_shared(study, patient, server, stage, progress, receipt, job, listed, accounted, expected, own):
    """Get what the copy lacks from the PACS. Return the image count, or None if the whole study has to come from it.

    own are the images that only this PC had. The PACS can have replaced some since, which the number of images does
    not show, so they are compared with the PACS's list.
    """
    count = count_objects(stage)
    if not count:
        return None
    reports = read_reports(stage)
    if not own and expected is not None and expected <= count:
        write_reports(stage, set())  # The PACS no longer has them.
        return count
    if not own and expected is not None and count >= listed and expected <= accounted:
        # The PACS also counts objects that it did not send to Companion.
        (stage / PACS_COUNT_NAME).write_text(str(expected), encoding="ascii")
        return count
    try:
        inventory = list(reverse_get_plan(study, patient, server))
    except (Problem, ValueError, TypeError, AttributeError, RuntimeError):
        inventory = None

    def absent():
        present = {(path.parent.name, path.name) for path in stage.glob("*/*.dcm")} | reports
        return [(series, instance) for series, instance in inventory
                if (compact_uid(series), compact_uid(instance) + ".dcm") not in present]

    if inventory is not None:
        listed_files = {(compact_uid(series), compact_uid(instance) + ".dcm") for series, instance in inventory}
        drop_images(stage, receipt, own - listed_files)
        reports &= listed_files
        write_reports(stage, reports)
        count = count_objects(stage)
        missing = absent()
        if not missing:
            return count
        progress({"phase": "downloading"})
        if retrieve_images(study, patient, server, stage, receipt, job, missing):
            return count_objects(stage)
        missing = absent()
    else:
        try:
            counts = series_counts(study, patient, server)
        except (Problem, ValueError, TypeError, AttributeError, RuntimeError):
            counts = {}
        stored = Counter(path.parent.name for path in stage.glob("*/*.dcm"))
        totals = {compact_uid(series): total for series, total in counts.items()}
        if counts:
            reports = {file for file in reports if file[0] in totals}
            write_reports(stage, reports)
        known = stored + Counter(series for series, _ in reports)
        missing = [(series, None) for series, total in counts.items() if total > known[compact_uid(series)]]
        if counts and any(stored[series] > totals.get(series, 0) for series, _ in own):
            return None  # Some images on this PC are no longer in the PACS.
        if expected is not None and sum(counts.values()) < expected:
            return None  # The series do not explain which images are missing.
        if not counts:
            if count < listed or not listed:
                return None
            progress({"warning": f"This is the cache PC's copy with {count} images. PACSman could not ask the PACS "
                                 "whether any images are missing."})
            return count
        if not missing:
            return count
        progress({"phase": "downloading"})
        whole = {compact_uid(series) for series, _ in missing}
        drop_images(stage, receipt, {file for file in own if file[0] in whole})  # These series are sent again.
        write_reports(stage, {file for file in reports if file[0] not in whole})
    if missing and not retrieve_images(study, patient, server, stage, receipt, job, missing, whole_series=True):
        return None
    count = count_objects(stage)
    if expected is not None and expected > count:
        (stage / PACS_COUNT_NAME).write_text(str(expected), encoding="ascii")
    return count


def retrieval_root(study, server, temporary):
    persistent = cache_root(server)
    return persistent if persistent_study_directory(study, persistent.name) else cache_root(server, temporary)


def cached_search_results(studies, server, *, prefer_companion=False):
    missing = set(studies)
    matches = {}
    preferred = cache_root(server).name
    for study in (() if prefer_companion else studies):
        directory = persistent_study_directory(study, preferred)
        if directory and (count := count_objects(directory)):
            matches[study] = (count, preferred)
            missing.discard(study)
    for companion in ((True, False) if prefer_companion else (False, True)):
        if not missing:
            break
        for directory in cache_study_directories(companion=companion):
            study, cache = (directory.name, directory.parent.name) if re.fullmatch(
                UID_PATTERN, directory.name, re.ASCII) else stored_study_key(directory)
            if study in missing and (count := count_objects(directory)):
                matches[study] = (count, cache)
                missing.remove(study)
                if not missing:
                    break
    return matches


@contextmanager
def study_access(study):
    with TRANSFER_LOCK:
        lock, users = STUDY_LOCKS.get(study, (RLock(), 0))
        STUDY_LOCKS[study] = lock, users + 1
    try:
        with lock:
            yield
    finally:
        with TRANSFER_LOCK:
            _, users = STUDY_LOCKS[study]
            if users == 1:
                del STUDY_LOCKS[study]
            else:
                STUDY_LOCKS[study] = lock, users - 1


def log_transfer_error(server, error, received, total):
    """Record why a transfer failed. Entries never name the patient or study."""
    # Only a Problem has a message written here; others can contain file paths.
    detail = str(error) if isinstance(error, Problem) else type(error).__name__
    write_log(TRANSFER_LOG_NAME, {"protocol": server["retrieve"], "received": received, "expected": total,
                                  "error": detail})


def log_shared_copy(copies, listed, copied, size, seconds, check_seconds, expected, count):
    """Record how fast the cache PC was, and whether the PACS had to send the study after all."""
    write_log(SHARED_LOG_NAME, {
        "source": "cache", "listed": listed, "copied": copied, "megabytes": round(size / 1e6, 1),
        "network_megabytes": round(copies.network_bytes / 1e6, 1), "seconds": round(seconds, 2),
        "disk_ms_per_image": round(1000 * copies.disk_seconds / max(copied, 1), 1),
        "pacs_seconds": round(check_seconds, 2), "expected": expected, "images": count, "whole_from_pacs": count is None})


def pacs_speed():
    """The speed in MB/s of the last study that came whole from the PACS, or None."""
    try:
        for line in reversed((DATA / SHARED_LOG_NAME).read_text(encoding="utf-8").splitlines()):
            entry = json.loads(line)
            if entry.get("source") == "pacs":
                return entry["megabytes"] / max(entry["seconds"], .01)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return None


def write_log(name, entry):
    entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S%z"), **entry}
    path = DATA / name
    try:
        with TRANSFER_LOG_LOCK:
            lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
            lines.append(json.dumps(entry, ensure_ascii=False))
            path.write_text("\n".join(lines[-TRANSFER_LOG_LINES:]) + "\n", encoding="utf-8")
    except (OSError, UnicodeError):
        pass


def keep_partial_stage(study, stage):
    """Call with TRANSFER_LOCK held. The marker lets the app remove the folder when the study closes."""
    try:
        if not count_objects(stage):
            return False
        (stage / PARTIAL_MARKER).write_text(study, encoding="ascii")
    except OSError:
        return False
    PARTIAL_STAGES.setdefault((study, stage.parent.name), []).insert(0, stage)
    return True


def discard_partial_stages(study, cache):
    with TRANSFER_LOCK:
        stages = PARTIAL_STAGES.pop((study, cache), [])
        for stage in stages:
            wait_for_stage_reads(stage)
    for stage in stages:
        shutil.rmtree(stage, ignore_errors=True)


def retrieve(study, patient, server, progress=lambda _: None, temporary=False, job=None):
    # Managed jobs take their slot before switching from Queued to Downloading.
    with (DOWNLOAD_SLOTS if job is None else nullcontext()), study_access(study):
        if job is not None and job["state"] != "running":
            raise Problem(409, "Download interrupted.")
        if opening := getattr(CURRENT_OPENING, "opening", None):
            opening.check()
        return retrieve_study(study, patient, server, progress, temporary, job)


PACS_COUNT_NAME = "pacs-count"


def pacs_instance_count(study, patient, server):
    """The number of objects the PACS now holds for a study, or None when it cannot say quickly."""
    assoc = None
    try:
        find_model = MODELS[CONFIG["model"]][0]
        ae = AE(ae_title=CONFIG["local"]["ae_title"])
        ae.connection_timeout = ae.acse_timeout = 4
        ae.dimse_timeout = ae.network_timeout = 6
        ae.add_requested_context(find_model)
        assoc = ae.associate(server["host"], server["port"], ae_title=server["ae_title"])
        if not assoc.is_established:
            return None
        request = identifier(study, patient)
        request.NumberOfStudyRelatedInstances = ""
        count = None
        for status, dataset in assoc.send_c_find(request, find_model):
            if getattr(status, "Status", None) in (0xFF00, 0xFF01) and dataset is not None:
                value = dataset.get("NumberOfStudyRelatedInstances")
                if value not in (None, ""):
                    count = int(value)
        return count
    except Exception:
        return None
    finally:
        if assoc is not None and assoc.is_established:
            assoc.release()


def fetched_count(directory):
    """How many objects this copy accounts for, including removed reports and any the PACS counted but did not send."""
    known = count_objects(directory)
    try:
        return max(known, int(extended_io_path(directory / PACS_COUNT_NAME).read_text(encoding="ascii")))
    except (OSError, ValueError):
        return known + len(read_reports(directory))


def newer_on_pacs(study, patient, server, directory):
    """Return the PACS count if it exceeds what this copy was fetched with, else None."""
    known = fetched_count(directory)
    count = pacs_instance_count(study, patient, server)
    return count if count is not None and count > known else None


def newer_studies(body):
    """List the saved studies for which the PACS now holds more images. The viewer asks after it has opened them."""
    entries = body.get("entries") if isinstance(body, dict) else None
    if not isinstance(entries, list) or not all(isinstance(entry, dict) for entry in entries):
        raise Problem(400, "Choose downloaded studies.")
    # Entries for one endpoint share a cache; the selected one is listed last so it wins.
    servers = {cache_root(server, temporary).name: server
               for server in sorted(CONFIG["servers"], key=lambda server: server["id"] == CONFIG["selected"])
               for temporary in (False, True)}
    unreachable, newer = set(), []
    for entry in entries:
        study, cache = uid(entry.get("study", "")), str(entry.get("cache", ""))
        if not re.fullmatch(r"[a-f0-9]{16}", cache):
            raise Problem(400, "Choose downloaded studies.")
        directory = cached_directory(study, cache)
        # Companion keeps its copies under a name of its own.
        companion = (cache not in servers and (study, cache) in HELD_STUDIES) or (
            any(directory.is_relative_to(root) for root in foreign_roots()))
        server = pick_server() if companion and CONFIG["servers"] else servers.get(cache)
        if not server or server["id"] in unreachable or not extended_io_path(directory).is_dir():
            continue
        count = pacs_instance_count(study, "", server)
        if count is None:
            unreachable.add(server["id"])  # Do not wait again for every opened study.
        elif count > (known := fetched_count(directory)):
            newer.append({"study": study, "server": server["id"], "images": count - known})
    return newer


def discard_replaced(directory):
    # Remove the summary first so a partly deleted folder is never listed or reopened.
    try:
        extended_io_path(directory / DOWNLOAD_SUMMARY_NAME).unlink(missing_ok=True)
    except OSError:
        pass
    shutil.rmtree(extended_io_path(directory), ignore_errors=True)


def retrieve_study(study, patient, server, progress, temporary, job, *, receive_limit=None, before_commit=None):
    persistent_root = cache_root(server)
    directory = persistent_study_directory(study, persistent_root.name)
    name = persistent_root.name
    if not directory:
        root = retrieval_root(study, server, temporary)
        directory, name = (root / study, root.name) if (root / study).is_dir() else (None, None)
    options = {"receive_limit": receive_limit, "before_commit": before_commit}
    if directory:
        expected = newer_on_pacs(study, patient, server, directory)
        if expected is None:
            STUDY_DIRS[study] = directory
            progress({"phase": "cached"})
            return count_objects(directory), name
        try:
            return fetch_study(study, patient, server, progress, temporary, job,
                               replacing=directory, expected=expected, **options)
        except (Problem, OSError):
            if opening := getattr(CURRENT_OPENING, "opening", None):
                opening.check()
            if job is not None:
                raise
            STUDY_DIRS[study] = directory
            count = count_objects(directory)
            progress({"warning": f"This is the saved copy with {count} images. The PACS now has {expected}, "
                                 "and fetching the newer copy failed."})
            return count, name
    return fetch_study(study, patient, server, progress, temporary, job, **options)


def fetch_study(study, patient, server, progress, temporary, job, *, receive_limit=None, before_commit=None,
                replacing=None, expected=None):
    persistent_root = cache_root(server)
    root = retrieval_root(study, server, temporary)
    destination = root / study
    session_study = cache_root(server, True) / study
    if replacing is None and job is not None and not temporary and not job.get("stage"):
        match = cached_search_results([study], server, prefer_companion=True).get(study)
        source = persistent_study_directory(study, match[1]) if match else session_study
        if source and source.is_dir() and source != destination:
            root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="copy-", dir=root) as temporary_dir:
                staged = Path(temporary_dir) / study
                try:
                    shutil.copytree(source, staged)
                    count = count_objects(staged)
                    if not count or (match and count != match[0]):
                        raise FileNotFoundError("The cached study changed during the copy.")
                    remove_reports(staged, study)
                    count = count_objects(staged)
                except (OSError, shutil.Error):
                    pass
                else:
                    with DOWNLOAD_LOCK, TRANSFER_LOCK:
                        if job["state"] != "running":
                            raise Problem(409, "Download interrupted.")
                        destination = commit_download(staged, study, root.name)
                        job.update(state="finished", cache=root.name)
                    STUDY_DIRS[study] = destination
                    progress({"phase": "cached"})
                    return count, root.name
    if replacing is None and root == persistent_root and session_study != destination and session_study.is_dir():
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="promote-", dir=root) as temporary_dir:
            staged = Path(temporary_dir) / study
            shutil.copytree(session_study, staged)
            remove_reports(staged, study)
            with TRANSFER_LOCK:
                destination = commit_download(staged, study, root.name)
        STUDY_DIRS[study] = destination
        progress({"phase": "cached"})
        return count_objects(destination), root.name
    if CONFIG["model"] == "patient" and (not patient or "*" in patient or "?" in patient or "\\" in patient):
        raise Problem(400, "Patient Root retrieval requires the exact Patient ID.")
    root.mkdir(parents=True, exist_ok=True)
    stage = job.get("stage") if job else None
    if stage is None:
        stage = Path(tempfile.mkdtemp(prefix="incoming-", dir=root))
        if job:
            job["stage"] = stage
    with TRANSFER_LOCK:
        transfer = TRANSFERS.get((study, root.name))
        if transfer:
            transfer["stage"] = stage
    receipt = replaced = None
    try:
        run = retrieve_move if server["retrieve"] == "C-MOVE" else retrieve_get
        received = {path.stem for path in stage.glob("*/*.dcm")}
        receipt = TransferStats(progress, index_images=True, received_instances=received,
                                receive_limit=receive_limit)
        receipt.gives_way = job is not None
        if opening := getattr(CURRENT_OPENING, "opening", None):
            CURRENT_OPENING.receipt = receipt
            opening.follow(receipt)
        if job is not None:
            with DOWNLOAD_LOCK:
                if job["state"] != "running":
                    raise Problem(409, "Download interrupted.")
                job["receipt"] = receipt
        count = retrieve_missing(study, patient, server, stage, progress, receipt, job, expected)
        if count is None:
            before, started = receipt.received, time.monotonic()
            count = run(study, patient, server, stage, progress, receipt, job) if job else run(study, patient, server, stage, progress, receipt)
            if SHARED_CACHE is not None and receipt.received - before > 5e6:
                # Kept so that Verify can compare the cache PC with it.
                write_log(SHARED_LOG_NAME, {"source": "pacs", "megabytes": round((receipt.received - before) / 1e6, 1),
                                            "seconds": round(time.monotonic() - started, 2)})
        if receipt.stopped.is_set():
            raise Problem(409, "Download interrupted.")
        receipt.finish()
        progress({"phase": "finalizing"})
        remove_reports(stage, study, receipt)
        count = count_objects(stage)
        receipt.save_index(stage, count)
        if root == persistent_root:
            cache_download_summary(stage, study, root.name)
        if before_commit is not None:
            before_commit(stage)
        with DOWNLOAD_LOCK, TRANSFER_LOCK:
            if job and job["state"] != "running":
                raise Problem(409, "Download interrupted.")
            wait_for_stage_reads(stage)
            if replacing is not None and root != persistent_root:
                wait_for_stage_reads(replacing)
            if expected is not None and expected > count:
                (stage / PACS_COUNT_NAME).write_text(str(expected), encoding="ascii")
            if root == persistent_root:
                destination = commit_download(stage, study, root.name)
                if replacing is not None and replacing != destination:
                    replaced = replacing
                    wait_for_stage_reads(replaced)  # The viewer can be reading it. New reads use the new copy.
            elif destination.is_dir():
                aside = root / ("replaced-" + uuid4().hex)
                destination.rename(aside)
                stage.rename(destination)
                replaced = aside
            else:
                stage.rename(destination)
            if job:
                job["state"] = "finished"
                job["cache"] = root.name
                job["stage"] = None
            if transfer:
                transfer["stage"] = destination
        STUDY_DIRS[study] = destination
        if replaced is not None:
            discard_replaced(replaced)  # Outside the locks, so that images can be read meanwhile.
        discard_partial_stages(study, root.name)
        return count, root.name
    finally:
        stage_to_remove = None
        with DOWNLOAD_LOCK, TRANSFER_LOCK:
            # Only a study being viewed is kept. A partial download must never look like a saved study.
            if (transfer and job is None and replacing is None and temporary and SESSION_CACHE is not None
                    and stage.exists() and keep_partial_stage(study, stage)):
                transfer["partial"] = True
            elif stage.exists() and (not job or job["state"] not in ("pausing", "paused")):
                if transfer:
                    transfer["stage"] = None
                if job:
                    job["stage"] = None
                stage_to_remove = stage
                wait_for_stage_reads(stage)
        if stage_to_remove:
            if job:
                discard_download_stage(stage_to_remove, receipt)
            else:
                shutil.rmtree(stage_to_remove)
        elif receipt is not None and receipt.stopped.is_set():
            # A resumed transfer can reuse the stage after the last write exits.
            with receipt.store_lock:
                pass


def discard_download_stage(stage, receipt=None):
    def discard():
        if receipt is None:
            shutil.rmtree(stage, ignore_errors=True)
        else:
            receipt.stopped.set()
            with receipt.store_lock:
                shutil.rmtree(stage, ignore_errors=True)
    Thread(target=discard, daemon=True).start()


def bind_download_association(job, assoc):
    opening = getattr(CURRENT_OPENING, "opening", None)
    if not job and not opening:
        return
    if opening:
        opening.follow(assoc=assoc)
    with DOWNLOAD_LOCK:
        if not job or job["state"] == "running":
            if job:
                job["association"] = assoc
            receipt = job["receipt"] if job else CURRENT_OPENING.receipt
            get_message = assoc.dimse.get_msg

            def get_until_stopped(block=False):
                if not block:
                    return get_message(block=False)
                requested_at = time.monotonic()
                while assoc.is_established and not receipt.stopped.is_set():
                    latest = max(requested_at, receipt.last_received or requested_at)
                    remaining = latest + assoc.dimse_timeout - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        return assoc.dimse.msg_queue.get(timeout=min(.1, remaining))
                    except Empty:
                        continue
                return None, None

            assoc.dimse.get_msg = get_until_stopped
            return
    assoc.abort(block=False)
    raise Problem(409, "Download interrupted.")


def download_snapshot():
    with DOWNLOAD_LOCK:
        rows = []
        now = time.monotonic()
        for job in DOWNLOAD_JOBS.values():
            row = {k: job.get(k) for k in (
                "id", "name", "patient_name", "date", "state", "completed", "total", "received_bytes",
                "bytes_per_second", "error", "study", "cache", "retrying",
            )}
            row["patient_id"] = job["patient"]
            if job["state"] == "running":
                if job.get("finalizing"):
                    row["activity"] = "Finalizing"
                    row["bytes_per_second"] = 0
                else:
                    receipt = job.get("receipt")
                    last_received = receipt.last_received if receipt else None
                    idle = now - (last_received or job.get("last_progress_at") or job["started"])
                    if idle >= DOWNLOAD_SPEED_IDLE:
                        row["bytes_per_second"] = 0
                    if idle >= DOWNLOAD_WAITING_IDLE and not job.get("retrying"):
                        row["activity"] = "Waiting for PACS"
            row["seconds"] = round(job.get("seconds", 0) +
                (time.monotonic() - job["started"] if job.get("started") else 0))
            rows.append(row)
        return rows


def queue_downloads(body):
    entries = body.get("studies")
    server_id = body.get("server", "")
    if not isinstance(entries, list) or not 1 <= len(entries) <= 30 or not isinstance(server_id, str):
        raise Problem(400, "Select between 1 and 30 studies.")
    server = pick_server(server_id)
    jobs = []
    for entry in entries:
        if not isinstance(entry, dict) or not all(isinstance(entry.get(key, ""), str) for key in ("study", "patient", "patient_name", "name", "date")):
            raise Problem(400, "Invalid study in the download list.")
        total = entry.get("total")
        jobs.append({
            "id": uuid4().hex, "study": uid(entry.get("study", "")), "patient": entry.get("patient", "")[:64],
            "name": entry.get("name", "")[:160] or "DICOM study",
            "patient_name": entry.get("patient_name", "")[:160], "date": entry.get("date", "")[:16],
            "server": server, "state": "queued", "completed": 0,
            "total": total if type(total) is int and 0 < total <= 2147483647 else None,
        })
    with DOWNLOAD_LOCK:
        if len([job for job in DOWNLOAD_JOBS.values() if job["state"] not in ("finished", "failed", "canceled")]) + len(jobs) > 60:
            raise Problem(409, "The download queue is full.")
        for job in jobs:
            DOWNLOAD_JOBS[job["id"]] = job
        finished = [key for key, job in DOWNLOAD_JOBS.items() if job["state"] in ("finished", "failed", "canceled")]
        for key in finished[:-60]:
            del DOWNLOAD_JOBS[key]
    for job in jobs:
        Thread(target=run_download_job, args=(job,), daemon=True).start()
    return {"queued": len(jobs)}


def run_download_job(job):
    with JOB_SLOTS, DOWNLOAD_SLOTS:
        with DOWNLOAD_LOCK:
            if job["state"] != "queued":
                return
            job.update(state="running", started=time.monotonic(), error=None, bytes_per_second=0)

        def progress(event):
            with DOWNLOAD_LOCK:
                if job["state"] == "running":
                    if event.get("total"):
                        job["total"] = event["total"]
                    if event.get("phase") == "downloading":
                        job["retrying"] = False
                        job["last_progress_at"] = time.monotonic()
                    if event.get("phase") == "finalizing":
                        job["finalizing"] = True
                    completed = event.get("completed")
                    if completed is not None:
                        job["completed"] = max(job["completed"], completed)
                    if "received_instances" in event:
                        job.update(completed=max(job["completed"], event["received_instances"]), received_bytes=event["received_bytes"],
                                   bytes_per_second=event["bytes_per_second"])

        try:
            def attempt():
                return retrieve(job["study"], job["patient"], job["server"], progress, job=job)

            try:
                count, cache = attempt()
            except TransferUnavailable:
                with DOWNLOAD_LOCK:
                    if job["state"] != "running":
                        return
                    job.update(retrying=True, completed=0, received_bytes=0, bytes_per_second=0)
                with DOWNLOAD_RETRY_LOCK:
                    for delay in (1, 3):
                        time.sleep(delay)
                        with DOWNLOAD_LOCK:
                            if job["state"] != "running":
                                return
                        try:
                            count, cache = attempt()
                            break
                        except TransferUnavailable:
                            if delay == 3:
                                raise
            with DOWNLOAD_LOCK:
                if job["state"] in ("running", "finished"):
                    job.update(state="finished", cache=cache, completed=count, total=count)
            Thread(target=study_downloaded, args=(job["study"], cache), daemon=True).start()
        except Exception as error:
            with DOWNLOAD_LOCK:
                if job["state"] == "running":
                    log_transfer_error(job["server"], error, job["completed"], job.get("total"))
                    job.update(state="failed", error=str(error) if isinstance(error, Problem) else "PACS transfer failed.")
        finally:
            with DOWNLOAD_LOCK:
                if job["state"] == "pausing":
                    job["state"] = "paused"
                job["seconds"] = job.get("seconds", 0) + time.monotonic() - job.pop("started")
                job["bytes_per_second"] = 0
                job.pop("association", None)
                job.pop("receipt", None)
                job.pop("retrying", None)
                job.pop("finalizing", None)
                job.pop("last_progress_at", None)


def control_download(body):
    id, action = body.get("id"), body.get("action")
    if action in ("clear-failed", "remove"):
        with DOWNLOAD_LOCK:
            # A download that still has "started" is on its way out, and can be removed a moment later.
            removable = [key for key, job in DOWNLOAD_JOBS.items() if "started" not in job and (
                job["state"] in ("failed", "canceled") if action == "clear-failed"
                else key == id and job["state"] in ("queued", "paused", "failed", "canceled"))]
            stages = []
            for key in removable:
                job = DOWNLOAD_JOBS.pop(key)
                job["state"] = "canceled"
                stages.append(job.get("stage"))
        for stage in stages:
            if stage:
                discard_download_stage(stage)
        return {"cleared": len(removable)}
    if not isinstance(id, str) or action not in ("pause", "resume", "cancel"):
        raise Problem(400, "Unknown download action.")
    association_to_abort = None
    stage_to_remove = None
    with DOWNLOAD_LOCK:
        job = DOWNLOAD_JOBS.get(id)
        if not job:
            raise Problem(404, "Download no longer exists.")
        state = job["state"]
        if action == "resume" and state in ("paused", "failed"):
            job.update(state="queued", error=None)
            Thread(target=run_download_job, args=(job,), daemon=True).start()
        elif action == "pause" and state in ("queued", "running"):
            job["state"] = "pausing" if state == "running" else "paused"
            association_to_abort = job.get("association")
        elif action == "cancel" and state in ("queued", "running", "paused", "failed"):
            job["state"] = "canceled"
            job["bytes_per_second"] = 0
            association_to_abort = job.get("association")
            if state != "running":
                stage_to_remove = job.pop("stage", None)
        else:
            raise Problem(409, "That download is no longer in a state for this action.")
        if action in ("pause", "cancel") and (receipt := job.get("receipt")) is not None:
            receipt.stopped.set()
    if association_to_abort and association_to_abort.is_established:
        association_to_abort.abort(block=False)
    if stage_to_remove:
        discard_download_stage(stage_to_remove)
    return {"ok": True}


def study_directory(study):
    known = STUDY_DIRS.get(study)
    if known and known.is_dir():
        return known
    for base in download_roots():
        for root in sorted(base.glob("*/")):
            if (root / study).is_dir():
                return root / study
        for directory in base.glob("*/*/" + DOWNLOAD_SUMMARY_NAME):
            if stored_study_key(directory.parent)[0] == study:
                return directory.parent
    return CACHE_BASE / "none" / study


def folder_id(directory):
    """Tell a folder from a later one with the same path. A removed study's name can go to another study."""
    try:
        return extended_io_path(directory).stat().st_ino
    except OSError:
        return None


def remember_study(study, cache_key, directory):
    STUDY_FOLDER_IDS[study, cache_key] = folder_id(directory)
    STUDY_LOCATIONS[study, cache_key] = directory


def persistent_study_directory(study, cache_key):
    key = (study, cache_key)
    known = STUDY_LOCATIONS.get(key)
    if known and (found := folder_id(known)) is not None and found == STUDY_FOLDER_IDS.get(key):
        return known
    for base in download_roots():
        path = base / cache_key / study
        if extended_io_path(path).is_dir():
            remember_study(study, cache_key, path)
            return path
        for marker in base.glob("*/*/" + DOWNLOAD_SUMMARY_NAME):
            directory = marker.parent
            if stored_study_key(directory) == (study, cache_key) and directory.resolve() == directory:
                remember_study(study, cache_key, directory)
                return directory
    return None


def cached_directory(study, cache_key):
    if SESSION_CACHE is not None and (session := SESSION_CACHE / cache_key / study).is_dir():
        return session
    return persistent_study_directory(study, cache_key) or (SESSION_CACHE or download_roots()[0]) / cache_key / study


def arriving_file(study, series, instance, cache_key):
    """Read an image of a study that is arriving or arrived in part. Also tell whether the study is still arriving."""
    if not series:
        return None, False
    file = compact_uid(series), compact_uid(instance) + ".dcm"
    deadline = time.monotonic() + LISTED_IMAGE_TIMEOUT
    while True:
        with TRANSFER_LOCK:
            transfer = TRANSFERS.get((study, cache_key))
            active = transfer["stage"] if transfer and not transfer["finished"] else None
            awaited = active is not None and file in transfer["awaited"]
            copies = transfer.get("copies") if active else None
            stages = [active] if active else []
            stages += [stage for stage in PARTIAL_STAGES.get((study, cache_key), []) if stage != active]
            for stage in stages:
                hold_stage(stage)
        if copies:
            copies.note_read(file)
        try:
            for stage in stages:
                preview = stage.joinpath(*file)
                if not extended_io_path(preview).is_file():
                    preview = stage / uid(series) / (uid(instance) + ".dcm")
                if extended_io_path(preview).is_file():
                    return extended_io_path(preview).read_bytes(), active is not None
        finally:
            for stage in stages:
                release_stage(stage)
        # The stage is not held here, or a finished study could not be moved into place.
        if not awaited or time.monotonic() >= deadline:
            return None, active is not None
        copies.wait(file, 5)
        with TRANSFER_LOCK:
            arrived = file not in transfer["awaited"]
        if not arrived:
            time.sleep(.1)  # The cache PC did not deliver it, so the PACS sends it.


def note_read(directory):
    """Remember that a saved study is in use. The one that was not used for the longest time is cleared first."""
    now = time.monotonic()
    if now - READ_STUDIES.get(directory, -READ_RECORD_SECONDS) >= READ_RECORD_SECONDS:
        READ_STUDIES[directory] = now
        try:
            os.utime(extended_io_path(directory / DOWNLOAD_SUMMARY_NAME))
        except OSError:
            pass


def saved_image(study, series, instance, cache_key):
    """Read an image of a saved study. Its folder stays in place meanwhile, as a newer copy can replace it."""
    study = uid(study)
    with TRANSFER_LOCK:
        directory = cached_directory(study, cache_key) if cache_key else study_directory(study)
        hold_stage(directory)
    note_read(directory)
    try:
        return extended_io_path(cached(study, series, instance, directory=directory)[0]).read_bytes()
    finally:
        release_stage(directory)


def cached(study, series=None, instance=None, cache_key=None, directory=None):
    study = uid(study)
    directory = directory or (cached_directory(study, cache_key) if cache_key else study_directory(study))
    if series:
        compact = directory / compact_uid(series)
        directory = compact if extended_io_path(compact).is_dir() else directory / uid(series)
    if instance:
        compact = directory / (compact_uid(instance) + ".dcm")
        path = compact if extended_io_path(compact).is_file() else directory / (uid(instance) + ".dcm")
        paths = [path] if extended_io_path(path).is_file() else []
    else:
        storage = extended_io_path(directory)
        paths = sorted(directory / path.relative_to(storage)
                       for path in storage.glob("*.dcm" if series else "*/*.dcm"))
    if not paths:
        raise Problem(404, "No cached DICOM objects. Retrieve the study first.")
    return paths


def metadata(path):
    ds = dcmread(extended_io_path(path), stop_before_pixels=True)
    return ds.to_json_dict()


IDENTITY_TAGS = ["StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"]
VIEWER_METADATA_TAGS = [
    int(tag, 16) for tag in (
        "00080008 00080016 00080018 00080020 00080030 00080050 00080060 00080080 "
        "00081030 0008103E 00100010 00100020 00100030 00100040 00101010 00180015 "
        "00180050 00181030 0020000D 0020000E 00200011 00200013 00200032 00200037 "
        "00200052 00201209 00280004 00280008 00280010 00280011 00280030 00280100 "
        "00281050 00281051 00281052 00281053"
    ).split()
]


def encode_header(fields):
    """Compact JSON bytes stay far smaller in memory than the parsed header."""
    return json.dumps(fields.to_json_dict(), separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def viewer_header(dataset):
    fields = Dataset()
    try:
        for tag in VIEWER_METADATA_TAGS:
            if tag in dataset:
                fields.add(dataset[tag])
        return encode_header(fields)
    except (ValueError, TypeError):
        return None


VIEWER_INDEX_NAME = "viewer-metadata-v1.json"


def write_viewer_index(directory, items):
    payload = b"[" + b",".join(items) + b"]"
    temporary_path = directory / ("viewer-metadata-" + uuid4().hex + ".tmp")
    try:
        temporary_path.write_bytes(payload)
        temporary_path.replace(directory / VIEWER_INDEX_NAME)
    except OSError:
        try:
            temporary_path.unlink(missing_ok=True)
        except OSError:
            pass
    return payload


def viewer_metadata(directory, progress=None):
    directory = extended_io_path(directory)
    try:
        return (directory / VIEWER_INDEX_NAME).read_bytes()
    except FileNotFoundError:
        pass
    paths = sorted(directory.glob("*/*.dcm"))
    if not paths:
        raise Problem(404, "No cached DICOM objects. Retrieve the study first.")
    items = []
    if progress:
        progress({"completed": 0, "total": len(paths)})
    def read_header(path):
        return encode_header(dcmread(path, stop_before_pixels=True, specific_tags=VIEWER_METADATA_TAGS))

    with ThreadPoolExecutor(max_workers=8) as pool:
        for offset in range(0, len(paths), 64):
            items.extend(pool.map(read_header, paths[offset:offset + 64]))
            if progress:
                progress({"completed": len(items), "total": len(paths)})
    return write_viewer_index(directory, items)


def cache_study_directories(*, companion=False):
    for base in download_roots():
        if (base in foreign_roots()) != companion:
            continue
        for root in base.glob("*/"):
            if not re.fullmatch(r"[a-f0-9]{16}", root.name):
                continue
            for directory in root.glob("*/"):
                if len(directory.name) <= 64 and re.fullmatch(UID_PATTERN, directory.name, re.ASCII):
                    yield directory
        for marker in base.glob("*/*/" + DOWNLOAD_SUMMARY_NAME):
            directory = marker.parent
            if directory.resolve() == directory and stored_study_key(directory)[0] and not re.fullmatch(UID_PATTERN, directory.name, re.ASCII):
                yield directory


DOWNLOAD_SUMMARY_NAME = "download-summary-v1.json"


def stored_study_key(directory):
    try:
        summary = json.loads(extended_io_path(directory / DOWNLOAD_SUMMARY_NAME).read_bytes())
        study, cache = summary["study"], summary["cache"]
        if re.fullmatch(r"[a-f0-9]{16}", cache):
            return uid(study), cache
    except (OSError, ValueError, TypeError, KeyError, Problem):
        pass
    return None, None


def cache_download_summary(directory, study, cache):
    index = directory / DOWNLOAD_SUMMARY_NAME
    try:
        saved = json.loads(index.read_bytes())
        if saved.get("study") == study and saved.get("cache") == cache:
            return saved
    except (OSError, ValueError, AttributeError):
        pass

    instances = 0
    bytes_on_disk = 0
    modalities = set()
    item = None
    series_seen = set()
    for path in directory.glob("*/*.dcm"):
        try:
            size = path.stat().st_size
            if path.parent not in series_seen:
                ds = dcmread(path, stop_before_pixels=True, specific_tags=[
                    "PatientName", "PatientID", "StudyDescription", "StudyDate", "StudyTime", "Modality",
                    "PatientBirthDate", "PatientSex", "AccessionNumber",
                ])
                series_seen.add(path.parent)
                if ds.get("Modality"):
                    modalities.add(str(ds.Modality))
                if item is None:
                    item = ds.to_json_dict()
        except (OSError, ValueError, InvalidDicomError):
            continue
        instances += 1
        bytes_on_disk += size
    if item is None:
        return None
    item.update(study=study, cache=cache, instances=instances, size=bytes_on_disk, modalities=sorted(modalities),
                reports=len(read_reports(directory)))
    temporary = directory / ("download-summary-" + uuid4().hex + ".tmp")
    try:
        temporary.write_text(json.dumps(item), encoding="utf-8")
        temporary.replace(index)
    except OSError:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
    return item


def downloaded_studies():
    result = []
    seen = set()
    for directory in cache_study_directories():
        key = stored_study_key(directory) if not re.fullmatch(UID_PATTERN, directory.name, re.ASCII) else (directory.name, directory.parent.name)
        if key in seen:
            continue
        item = cache_download_summary(directory, *key)
        if item is not None:
            seen.add(key)
            result.append(item)
    return sorted(result, key=study_order, reverse=True)


def stored_studies():
    """Describe the largest copy of each study that Downloads or Companion keeps on this PC, by study."""
    largest = {}
    for companion in (False, True):
        for directory in cache_study_directories(companion=companion):
            if directory.name.startswith("incoming-"):
                continue  # Still arriving.
            key = (directory.name, directory.parent.name) if re.fullmatch(
                UID_PATTERN, directory.name, re.ASCII) else stored_study_key(directory)
            summary = cache_download_summary(directory, *key)
            if summary and summary["instances"] > largest.get(key[0], {"instances": 0})["instances"]:
                largest[key[0]] = summary
    return largest


def saved_studies():
    """List the studies that PACSman itself keeps, as (time of last use, size, folder). Companion clears its own."""
    result = []
    for directory in cache_study_directories():
        key = study_key(directory)
        try:
            if key[0] and (summary := cache_download_summary(directory, *key)):
                used = extended_io_path(directory / DOWNLOAD_SUMMARY_NAME).stat().st_mtime
                result.append((used, summary["size"], directory))
        except (OSError, KeyError):
            continue
    return result


def load_links():
    """Return the studies that stay only because of the main studies they were added to: {(study, cache): main studies}."""
    try:
        saved = json.loads(LINKS_FILE.read_text(encoding="utf-8"))
        return {(uid(entry["study"]), str(entry["cache"])): {uid(main) for main in entry["with"]} for entry in saved}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, KeyError, TypeError, Problem):
        return {}  # Studies whose main study is not known stay, like any other download.


def save_links(links):
    temporary = LINKS_FILE.with_suffix("." + uuid4().hex + ".tmp")
    temporary.write_text(json.dumps([{"study": study, "cache": cache, "with": sorted(mains)}
                                     for (study, cache), mains in links.items()]), encoding="utf-8")
    os.replace(temporary, LINKS_FILE)


def reachable(links, mains):
    """Return the linked studies that these main studies keep, directly or through another linked study."""
    found, mains = set(), set(mains)
    while new := {key for key, needed in links.items() if key not in found and needed & mains}:
        found |= new
        mains |= {study for study, _ in new}
    return found


def remove_saved_study(directory):
    """Delete a saved study that nobody asked to delete by name. One that is still on screen stays readable until it is closed."""
    study, cache = study_key(directory)
    if directory.resolve() != directory:
        return False
    if directory in READ_STUDIES:
        hold_study(study, cache, directory)
    with TRANSFER_LOCK:
        wait_for_stage_reads(directory)
        forget_study(directory, study, cache)
    discard_replaced(directory)
    if directory.exists():
        return False
    with TRANSFER_LOCK:  # A new download can use the folder of this patient at any moment.
        patient, marker = directory.parent, directory.parent / ".pacsman-patient"
        try:
            if marker.is_file() and list(patient.iterdir()) == [marker]:
                marker.unlink()
                patient.rmdir()
        except OSError:
            pass
    return True


def remove_linked_studies(gone):
    """Delete the studies that stayed only because of these removed ones. Call with CLEAR_LOCK held."""
    links = load_links()
    if not links:
        return []
    before = dict(links)
    links = {key: mains for key, mains in links.items() if key not in gone}
    # The same study can be saved from another PACS as well.
    saved = {study_key(directory) for directory in cache_study_directories()}
    lost = {study for study, _ in gone} - {study for study, _ in saved}
    links = {key: mains - lost for key, mains in links.items()}
    linked = {study for study, _ in links}
    kept = reachable(links, {main for mains in links.values() for main in mains} - linked
                     | {study for study, cache in saved if (study, cache) not in links})
    removed = []
    for key in set(links) - kept:
        directory = persistent_study_directory(*key)
        if not directory or remove_saved_study(directory):
            removed.append(key)
            del links[key]
        # One that could not be removed stays without a main study, and goes at the next chance.
    if links != before:
        save_links(links)
    return removed


def clear_unused_studies():
    """Make saved studies fit the limit again. The study that was not opened or downloaded for the longest time goes first.

    Studies that were added to it from Other Studies go with it, so using one of them counts for all.
    """
    with CLEAR_LOCK:
        studies = {study_key(directory): (last_use, size, directory) for last_use, size, directory in saved_studies()}
        used = sum(size for _, size, _ in studies.values())
        excess = used - download_limit(used) * GIB
        if excess <= 0:
            return
        links = load_links()
        present = {study for study, _ in studies}
        choices = []
        for key, (last_use, _, directory) in studies.items():
            if links.get(key, set()) & present:
                continue  # It goes when its main study does.
            group = [studies[other] for other in reachable(links, {key[0]}) if other in studies] + [studies[key]]
            choices.append((max(entry[0] for entry in group), key, [entry[2] for entry in group]))
        for last_use, key, group in sorted(choices, key=lambda choice: choice[:2]):
            if excess <= 0:
                break
            # After a restart of this gateway, a viewer can still show a study that it has not read again yet.
            if time.time() - last_use < 3600 or any(directory in READ_STUDIES for directory in group):
                continue
            if not remove_saved_study(studies[key][2]):
                continue
            for gone in [key, *remove_linked_studies({key})]:
                excess -= studies[gone][1] if gone in studies else 0


def link_or_copy(source, target):
    """An image never changes, so on the same drive the second copy takes no space."""
    if str(source).endswith(".dcm"):
        try:
            os.link(source, target)
            return target
        except OSError:
            pass
    return shutil.copy2(source, target)


def hold_study(study, cache, source):
    """Copy a study into the session cache. The app removes it from there when the study is closed."""
    if SESSION_CACHE is None:
        return
    root = SESSION_CACHE / cache
    root.mkdir(parents=True, exist_ok=True)
    count = count_objects(source)
    held = root / study
    if shutil.disk_usage(root).free < KEEP_FREE_SPACE or (held.is_dir() and count_objects(held) >= count):
        return
    with tempfile.TemporaryDirectory(prefix="hold-", dir=root) as folder:
        staged = Path(folder) / study
        shutil.copytree(source, staged, copy_function=link_or_copy)
        if not count or count_objects(staged) != count:
            return  # Companion cleared it during the copy.
        with TRANSFER_LOCK:
            if held.is_dir():
                wait_for_stage_reads(held)
                held.rename(Path(folder) / "replaced")
            staged.rename(held)
            HELD_STUDIES.add((study, cache))


def hold_opened_study(study, cache):
    """Keep a study that was opened from Companion's folder readable until it is closed, even if Companion clears it."""
    try:
        with study_access(study):
            source = persistent_study_directory(study, cache)
            if source and any(source.is_relative_to(root) for root in foreign_roots()):
                hold_study(study, cache, source)
    except (Problem, OSError, ValueError, shutil.Error) as error:
        print(f"Opened study not held: {type(error).__name__}", flush=True)


# Opened studies that Companion would download anyway wait here, in Companion's folder, until it takes them over.
OPENED_ROOT = "0" * 15 + "1"


def give_to_companion(study, cache, server):
    """Give Companion a recent study that was opened before it got to it.

    The study then opens from this PC the next time, and Companion does not get it from the PACS again.
    """
    try:
        if COMPANION_MODE or companion_root() is None or not companion_settings.caches(sys.modules[__name__], server):
            return
        # Without the study's lock, because an update of the study would wait for it. Finished images never change.
        source = cached_directory(study, cache)
        target = companion_root() / OPENED_ROOT / study
        if SESSION_CACHE is None or not source.is_relative_to(SESSION_CACHE) or target.exists() or any(
                study_key(directory)[0] == study for companion in (False, True)
                for directory in cache_study_directories(companion=companion)):
            return
        paths = list(source.glob("*/*.dcm"))
        modalities = set()
        for path in {path.parent: path for path in paths}.values():
            header = dcmread(path, stop_before_pixels=True, specific_tags=["StudyDate", "Modality"])
            modalities.add(header.get("Modality"))
        yesterday = date.today() - timedelta(days=1)
        if not modalities & {"CT", "MR"} or not (
                f"{yesterday:%Y%m%d}" <= str(header.get("StudyDate", "")) <= f"{date.today():%Y%m%d}"):
            return
        size = sum(path.stat().st_size for path in paths)
        if shutil.disk_usage(companion_root()).free < KEEP_FREE_SPACE + size:
            return
        # Made without tempfile and copied without links, so that the service's account may read everything.
        stage = target.parent / ("incoming-" + uuid4().hex)
        stage.mkdir(parents=True)
        try:
            for path in [*paths, *source.glob("*.json"), *source.glob(PACS_COUNT_NAME)]:
                while any(opening.transferring and not opening.done.is_set() for opening in list(OPENINGS)):
                    time.sleep(.2)  # The study that a person is waiting for goes first.
                copy = stage / path.relative_to(source)
                copy.parent.mkdir(exist_ok=True)
                shutil.copyfile(path, copy)
            (stage / DOWNLOAD_SUMMARY_NAME).unlink(missing_ok=True)
            if count_objects(stage) == len(paths) == count_objects(source):
                stage.rename(target)
        finally:
            shutil.rmtree(stage, ignore_errors=True)
    except (Problem, OSError, ValueError, InvalidDicomError) as error:
        print(f"Opened study not given to Companion: {type(error).__name__}", flush=True)


def keep_with_main_study(study):
    """Keep a study that was added from Other Studies for as long as a main study that was downloaded."""
    added = ADDED_STUDIES.get(study)
    if not added or not added["cache"]:
        return
    try:
        with CLEAR_LOCK, study_access(study):
            mains = added["with"] & {study_key(directory)[0] for directory in cache_study_directories()} - {study}
            if not mains:
                return
            root = cache_root(added["server"])
            key = study, root.name
            links = load_links()
            if persistent_study_directory(*key):
                if key in links and not mains <= links[key]:  # Otherwise it was downloaded itself, or is linked already.
                    links[key] |= mains
                    save_links(links)
                return
            source = cached_directory(study, added["cache"])
            if not source.is_dir() or shutil.disk_usage(root.parent).free < KEEP_FREE_SPACE:
                return
            root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="keep-", dir=root) as folder:
                staged = Path(folder) / study
                shutil.copytree(source, staged, copy_function=link_or_copy)
                (staged / DOWNLOAD_SUMMARY_NAME).unlink(missing_ok=True)
                if count_objects(staged) != count_objects(source):
                    return  # It was closed during the copy.
                # Saved first, so that the copy never looks like a download of its own.
                links[key] = mains
                save_links(links)
                with TRANSFER_LOCK:
                    commit_download(staged, study, root.name)
        clear_unused_studies()
    except (Problem, OSError, ValueError, shutil.Error) as error:
        print(f"Added study not kept: {type(error).__name__}", flush=True)


def study_downloaded(study, cache):
    """A study that was downloaded stays for itself, and so do the open ones that were added to it."""
    try:
        with CLEAR_LOCK:
            links = load_links()
            if links.pop((study, cache), None):
                save_links(links)
    except OSError as error:
        print(f"Download still linked to a main study: {type(error).__name__}", flush=True)
    for other, added in list(ADDED_STUDIES.items()):
        if study in added["with"]:
            keep_with_main_study(other)
    clear_unused_studies()


def export_study_labels(path, compact=False):
    dataset = dcmread(path, stop_before_pixels=True, specific_tags=[
        "PatientName", "PatientID", "IssuerOfPatientID", "PatientBirthDate", "StudyInstanceUID", "StudyDate", "StudyTime",
    ])
    def component(value, limit):
        return re.sub(r"[^\w-]+", "_", str(value)).strip("_-")[:limit]

    name = component(str(dataset.get("PatientName", "")).split("=")[0], 40 if compact else 96) or "Unknown_Patient"
    patient_id = component(dataset.get("PatientID", ""), 20 if compact else 48) or "Unknown_ID"
    date = str(dataset.get("StudyDate", ""))
    date = f"{date[:4]}-{date[4:6]}-{date[6:8]}" if re.fullmatch(r"[0-9]{8}", date) else "Unknown_date"
    clock = str(dataset.get("StudyTime", "")).split(".")[0]
    clock = clock.ljust(6, "0") if re.fullmatch(r"[0-9]{2}([0-9]{2}){0,2}", clock) else "Unknown_time"
    raw_id = str(dataset.get("PatientID", "")).strip()
    raw_name = str(dataset.get("PatientName", "")).split("=")[0].strip()
    issuer = str(dataset.get("IssuerOfPatientID", "")).strip()
    birth_date = str(dataset.get("PatientBirthDate", ""))
    identity = ("id", issuer, raw_id) if raw_id else (
        ("name", raw_name.casefold(), birth_date) if raw_name and birth_date else
        ("study", str(dataset.get("StudyInstanceUID", path.parent.parent.name)))
    )
    separator = "_" if compact else " "
    return identity, f"{name}{separator}{patient_id}", f"{date} {clock}"


def commit_download(stage, study, cache):
    first_file = next(extended_io_path(stage).glob("*/*.dcm"), None)
    if first_file is None or not cache_download_summary(stage, study, cache):
        raise Problem(502, "The received study contains no readable DICOM files.")
    identity, label, timestamp = export_study_labels(first_file, compact=True)
    base = download_roots()[0]
    patient = base / label
    identity_hash = sha256(json.dumps(identity).encode()).hexdigest()
    marker_name = ".pacsman-patient"
    suffix = 1
    while patient.exists():
        marker = extended_io_path(patient / marker_name)
        if patient.resolve() == patient and marker.is_file() and marker.read_text(encoding="ascii") == identity_hash:
            break
        suffix += 1
        patient = base / f"{label} ({suffix})"
    else:
        extended_io_path(patient).mkdir(parents=True)
        extended_io_path(patient / marker_name).write_text(identity_hash, encoding="ascii")
    destination = patient / timestamp
    suffix = 1
    while extended_io_path(destination).exists():
        suffix += 1
        destination = patient / f"{timestamp} ({suffix})"
    extended_io_path(stage).rename(extended_io_path(destination))
    remember_study(study, cache, destination)
    companion_settings.share_study(destination)
    return destination


def extended_io_path(path):
    name = str(path)
    if os.name != "nt" or name.startswith("\\\\?\\"):
        return path
    return Path("\\\\?\\UNC\\" + name[2:] if name.startswith("\\\\") else "\\\\?\\" + name)


class ExportCanceled(Exception):
    """The person canceled the export. Nothing of it is left in the folder."""


class Export:
    """How far a running export is. Its window asks for this, and can cancel it."""
    def __init__(self):
        self.stage, self.done, self.total, self.canceled = "preparing", 0, 0, False

    def check(self):
        if self.canceled:
            raise ExportCanceled

    def step(self, done=None):
        self.check()
        self.done = self.done + 1 if done is None else done


EXPORTS = {}  # Export ID from the window: the running export


def run_export(body):
    key = str(body.get("id", ""))
    if not re.fullmatch(r"[a-f0-9-]{36}", key) or key in EXPORTS:
        raise Problem(400, "Invalid export.")
    export = EXPORTS[key] = Export()
    try:
        while not CACHE_MUTATION_LOCK.acquire(timeout=.2):
            export.check()
        try:
            return export_downloads(body, export)
        finally:
            CACHE_MUTATION_LOCK.release()
    except ExportCanceled:
        return {"canceled": True}
    finally:
        del EXPORTS[key]


def export_downloads(body, export):
    entries = body.get("entries")
    folder = body.get("folder")
    zipped = body.get("zip")
    export_format = body.get("format", "dicom")
    if export_format not in ("dicom", "jpeg", "mp4"):
        raise Problem(400, "Choose DICOM, JPEG, or MP4.")
    fps = body.get("fps", 12)
    if type(fps) is not int or not 1 <= fps <= 60:
        raise Problem(400, "Choose 1 to 60 frames per second.")
    if not isinstance(entries, list) or not entries or not isinstance(folder, str) or not isinstance(zipped, bool):
        raise Problem(400, "Select studies and a destination folder.")
    selected_folder = Path(folder)
    if not selected_folder.is_absolute():
        raise Problem(400, "The export folder is unavailable.")
    destination = extended_io_path(selected_folder.resolve())
    if not destination.is_dir():
        raise Problem(400, "The export folder is unavailable.")
    studies = {}
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("study"), str) or \
                not re.fullmatch(r"[a-f0-9]{16}", str(entry.get("cache", ""))):
            raise Problem(400, "Invalid cached study.")
        study, key = uid(entry["study"]), entry["cache"]
        directory = cached_directory(study, key)
        expected = directory.parent.resolve() / directory.name
        paths = cached(study, cache_key=key)
        for file in paths:
            if file.resolve() != expected / file.parent.name / file.name:
                raise Problem(400, "A cached DICOM file redirects outside its expected location.")
        studies[study, key] = [extended_io_path(file) for file in paths]
    labeled = [(*export_study_labels(paths[0]), paths) for paths in studies.values()]
    patients = {}
    used_names = set()
    sources = {}
    series_exports = {}
    study_directories = set()
    for identity, patient_label, study_label, paths in labeled:
        if identity not in patients:
            name, suffix = patient_label, 2
            while name.casefold() in used_names:
                name = f"{patient_label} ({suffix})"
                suffix += 1
            used_names.add(name.casefold())
            patients[identity] = name
        parent = Path(patients[identity])
        directory = parent / study_label
        suffix = 2
        while directory in study_directories:
            directory = parent / f"{study_label} ({suffix})"
            suffix += 1
        study_directories.add(directory)
        if export_format == "dicom":
            for image_number, file in enumerate(paths, 1):
                sources[file] = directory / f"Image-{image_number:06d}.dcm"
        else:
            series = {}
            for file in paths:
                series.setdefault(file.parent.name, []).append(file)
            for number, paths_in_series in enumerate(series.values(), 1):
                series_exports[directory / f"Series-{number:03d}"] = paths_in_series

    export.stage, export.total = "exporting", sum(len(paths) for paths in studies.values())
    with tempfile.TemporaryDirectory(prefix=".px-", dir=destination) as temporary:
        staging = Path(temporary) / "studies"
        count = len(sources)
        if series_exports:
            from dicom_export import write_series_images, write_series_video

            rendered = 0
            for relative, paths in series_exports.items():
                target = staging / relative
                def progress(files, before=rendered):
                    export.step(before + files)
                rendered += len(paths)
                try:
                    count += (write_series_images(paths, target, progress) if export_format == "jpeg"
                              else write_series_video(paths, target.with_suffix(".mp4"), fps, progress))
                except (NotImplementedError, RuntimeError, ValueError) as error:
                    raise Problem(400, f"Could not render {relative.name} as {export_format.upper()}: {error}") from None
            if not count:
                raise Problem(400, "The selected studies have no images to render.")
        elif not zipped:
            for source, relative in sources.items():
                target = staging / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
                export.step()

        if zipped:
            if series_exports:
                export.stage = "zipping"
            files_by_patient = {}
            files = (
                ((file, file.relative_to(staging)) for file in sorted(staging.rglob("*")) if file.is_file())
                if series_exports else sources.items()
            )
            for source, relative in files:
                files_by_patient.setdefault(relative.parts[0], []).append((source, Path(*relative.parts[1:])))

            archives = Path(temporary) / "archives"
            archives.mkdir()
            for name, files in files_by_patient.items():
                with ZipFile(archives / f"{name}.zip", "x", compression=ZIP_DEFLATED, compresslevel=1) as archive:
                    for source, relative in files:
                        export.check()
                        archive.write(source, relative.as_posix())
                        if not series_exports:
                            export.step()
            export.check()
            exported = [move_export(archives / f"{name}.zip", destination, name, ".zip")
                        for name in files_by_patient]
            output = exported[0] if len(exported) == 1 else destination
        else:
            export.check()
            folders = [move_export(folder, destination, folder.name)
                       for folder in sorted(staging.iterdir()) if folder.is_dir()]
            output = folders[0] if len(folders) == 1 else destination
    return {"path": str(selected_folder / output.relative_to(destination)), "instances": count}


def move_export(source, destination, name, extension=""):
    output = destination / (name + extension)
    suffix = 2
    while output.exists():
        output = destination / f"{name} ({suffix}){extension}"
        suffix += 1
    for attempt in range(4):
        try:
            source.rename(output)
            break
        except OSError as error:
            # A Windows scanner can briefly hold a newly written archive open.
            if getattr(error, "winerror", None) not in (32, 33) or attempt == 3:
                raise
            time.sleep(.1 * (attempt + 1))
    return output


def study_key(directory):
    """Return the study and cache of a saved study's folder, or None for both if it is not one."""
    if re.fullmatch(UID_PATTERN, directory.name, re.ASCII):
        return directory.name, directory.parent.name
    return stored_study_key(directory)


def forget_study(directory, study, key):
    if STUDY_DIRS.get(study) == directory:
        STUDY_DIRS.pop(study)
    STUDY_LOCATIONS.pop((study, key), None)
    READ_STUDIES.pop(directory, None)
    with DOWNLOAD_LOCK:
        for job in DOWNLOAD_JOBS.values():
            if job["study"] == study and job.get("cache") == key:
                job.pop("cache", None)


def delete_downloads(body):
    with CLEAR_LOCK:
        result = delete_selected_downloads(body)
        try:
            linked = remove_linked_studies({(entry["study"], entry["cache"]) for entry in result["deleted"]})
        except OSError:
            linked = []
        result["deleted"] += [{"study": study, "cache": cache} for study, cache in linked]
        return result


def delete_selected_downloads(body):
    if set(body) == {"all"} and body["all"] is True:
        targets = list(cache_study_directories())
    else:
        study, key = body.get("study"), body.get("cache")
        if (set(body) != {"study", "cache"} or not isinstance(study, str)
                or not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{16}", key)):
            raise Problem(400, "Invalid cached study.")
        directory = persistent_study_directory(uid(study), key)
        targets = [directory] if directory else []
    deleted, failed = [], 0
    for directory in targets:
        study, key = study_key(directory)
        try:
            if directory.resolve() != directory or directory.is_symlink() or directory.parent.is_symlink():
                raise OSError("Cache directory redirects outside its expected location.")
            if not directory.is_dir():
                continue
            shutil.rmtree(extended_io_path(directory))
        except OSError:
            failed += 1
            continue
        forget_study(directory, study, key)
        deleted.append({"study": study, "cache": key})
    return {"deleted": deleted, "failed": failed}


def open_download_folder(body):
    study, cache = body.get("study"), body.get("cache")
    if not isinstance(study, str) or not isinstance(cache, str) or not re.fullmatch(r"[a-f0-9]{16}", cache):
        raise Problem(400, "Invalid downloaded study.")
    expected = persistent_study_directory(uid(study), cache)
    if expected is None or expected.resolve() != expected:
        raise Problem(404, "The downloaded study folder is no longer available.")
    try:
        if sys.platform == "win32":
            os.startfile(str(expected))
        elif sys.platform == "darwin":
            subprocess.run(["/usr/bin/open", str(expected)], check=True)
        else:
            subprocess.run(["xdg-open", str(expected)], check=True)
    except (OSError, subprocess.SubprocessError):
        raise Problem(500, "Could not open the downloaded study folder.") from None


class Handler(BaseHTTPRequestHandler):
    # The viewer asks for one image at a time, so it reuses connections instead of opening one for each.
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 120

    def session_token(self):
        """Reads can carry the token in Accept, which the browser sends without asking for permission first."""
        token = self.headers.get("X-PACSman-Session")
        if token is None and self.command == "GET":
            token = self.headers.get("Accept", "").removeprefix(SESSION_ACCEPT)
        return token or ""

    def stream_headers(self, kind):
        """Start a response whose length is not known, which ends when the connection closes."""
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()

    def rust_origin(self):
        origin = self.headers.get("Origin")
        # WKWebView may serialize the local custom-protocol origin as "null".
        return origin if RUST_VIEWER and origin in (
            "https://tauri.localhost", "tauri://localhost", "null",
        ) else None

    def end_headers(self):
        origin = self.rust_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        super().end_headers()

    def do_OPTIONS(self):
        if not self.rust_origin() or not self.path.startswith(("/api/", "/dicomweb/")):
            self.send_error(403)
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Accept, Content-Type, Range, X-PACSman-Session")
        if self.headers.get("Access-Control-Request-Private-Network") == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "300")
        self.end_headers()

    # Avoid logging query strings, which can contain patient identifiers.
    def log_message(self, *_):
        pass

    def reply(self, code, kind, data):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def json(self, code, data, kind="application/json"):
        self.reply(code, kind, json.dumps(data).encode())

    def run_route(self, route):
        try:
            if self.headers.get("Host") not in (f"127.0.0.1:{CONFIG['http_port']}", f"localhost:{CONFIG['http_port']}"):
                raise Problem(403, "Use the loopback URL displayed by the gateway.")
            if not compare_digest(self.session_token().encode("utf-8"), SESSION_TOKEN.encode("ascii")):
                raise Problem(403, "Open PACSman Desktop to use this gateway.")
            route()
        except Problem as error:
            # The request body may still be unread, so this connection cannot carry another request.
            self.close_connection = self.close_connection or self.command != "GET"
            self.json(error.status, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception as error:
            self.close_connection = True
            print(f"Gateway error: {type(error).__name__}", flush=True)
            self.json(500, {"error": "Unexpected gateway error."})

    def do_GET(self):
        self.run_route(self.get)

    def do_POST(self):
        if self.path in ("/api/download-jobs", "/api/download-jobs/control", "/api/retrieve", "/api/downloads/open-folder",
                         "/api/downloads/newer", "/api/downloads/export", "/api/downloads/export/cancel"):
            self.run_route(self.post)
            return
        lock = CACHE_MUTATION_LOCK if self.path in ("/api/downloads/delete", "/api/download-location") else POST_LOCK
        with lock:
            self.run_route(self.post)

    def read_json(self, limit):
        if self.headers.get("Origin") not in (
            f"http://127.0.0.1:{CONFIG['http_port']}", f"http://localhost:{CONFIG['http_port']}") and not self.rust_origin():
            raise Problem(403, "Use the viewer on this gateway.")
        if self.headers.get_content_type() != "application/json":
            raise Problem(415, "Expected JSON.")
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal() or not 0 < int(length) <= limit:
            raise Problem(400, "Invalid request size.")
        try:
            body = json.loads(self.rfile.read(int(length)))
        except ValueError:
            raise Problem(400, "Invalid JSON.") from None
        if not isinstance(body, dict):
            raise Problem(400, "Invalid request.")
        return body

    def post(self):
        if self.path == "/api/download-location":
            if not EXPORT_TOKEN or not compare_digest(self.headers.get("X-PACSman-Export", "").encode(), EXPORT_TOKEN.encode()):
                raise Problem(403, "Use the desktop download folder picker.")
            body = self.read_json(65536)
            if "folder" not in body:
                raise Problem(400, "Choose a download folder.")
            self.json(200, set_download_location(body["folder"]))
        elif self.path == "/api/companion/folder":
            if not EXPORT_TOKEN or not compare_digest(self.headers.get("X-PACSman-Export", "").encode(), EXPORT_TOKEN.encode()):
                raise Problem(403, "Use the desktop folder picker.")
            body = self.read_json(65536)
            if "folder" not in body:
                raise Problem(400, "Choose a folder.")
            self.json(200, companion_settings.change(sys.modules[__name__], {"folder": body["folder"]}))
        elif self.path == "/api/companion":
            body = self.read_json(4096)
            if "folder" in body:
                raise Problem(400, "Use the desktop folder picker.")
            self.json(200, companion_settings.change(sys.modules[__name__], body))
        elif self.path == "/api/companion/check":
            self.read_json(1024)
            companion_settings.check_now(sys.modules[__name__])
            self.json(200, {"asked": True})
        elif self.path == "/api/companion/new-code":
            self.read_json(1024)
            self.json(200, companion_settings.new_code(sys.modules[__name__]))
        elif self.path == "/api/download-limit":
            self.json(200, set_download_limit(self.read_json(1024).get("gigabytes")))
        elif self.path == "/api/download-jobs":
            self.json(202, queue_downloads(self.read_json(32768)))
        elif self.path == "/api/download-jobs/control":
            self.json(200, control_download(self.read_json(1024)))
        elif self.path == "/api/downloads/export":
            if not EXPORT_TOKEN or not compare_digest(self.headers.get("X-PACSman-Export", "").encode(), EXPORT_TOKEN.encode()):
                raise Problem(403, "Use the desktop export dialog.")
            try:
                self.json(200, run_export(self.read_json(1048576)))
            except OSError as error:
                code = getattr(error, "winerror", None)
                if code in (5, 32, 33) or error.errno in (errno.EACCES, errno.EPERM):
                    detail = "The export was blocked by folder permissions or a file in use."
                elif code in (39, 112) or error.errno == errno.ENOSPC:
                    detail = "The destination reported insufficient space."
                elif code == 206 or error.errno == errno.ENAMETOOLONG:
                    detail = "The export path is too long. Choose a folder closer to the drive root."
                elif error.errno == errno.ENOENT:
                    detail = "The destination or a cached source file is no longer available."
                else:
                    detail = f"Could not write the export (system error {code or error.errno or 'unknown'})."
                raise Problem(400, detail) from None
        elif self.path == "/api/downloads/export/cancel":
            export = EXPORTS.get(str(self.read_json(1024).get("id")))
            if export:
                export.canceled = True
            self.json(200, {"ok": True})
        elif self.path == "/api/downloads/delete":
            self.json(200, delete_downloads(self.read_json(1024)))
        elif self.path == "/api/downloads/newer":
            self.json(200, newer_studies(self.read_json(1048576)))
        elif self.path == "/api/downloads/open-folder":
            open_download_folder(self.read_json(1024))
            self.json(200, {"opened": True})
        elif self.path == "/api/retrieve/stop":
            body = self.read_json(1048576)
            viewer, studies = body.get("viewer"), body.get("studies")
            if not isinstance(viewer, str) or not isinstance(studies, list) or not all(isinstance(s, str) for s in studies):
                raise Problem(400, "Invalid retrieval request.")
            stop_openings(viewer, studies)
            self.json(200, {"ok": True})
        elif self.path == "/api/retrieve":
            body = self.read_json(8192)
            if "studies" in body:
                self.retrieve_batch(body)
                return
            study, patient, server_id = body.get("study"), body.get("patient", ""), body.get("server", "")
            if not isinstance(study, str) or not isinstance(patient, str) or len(patient) > 64 \
                    or not isinstance(server_id, str):
                raise Problem(400, "Invalid retrieval request.")
            study, server = uid(study), pick_server(server_id)
            if self.headers.get("Accept") == "application/x-ndjson":
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                emit = self.transfer_emitter()
                try:
                    emit({"started": True})
                    instances, _ = retrieve(study, patient, server, emit)
                    emit({"instances": instances})
                except Problem as error:
                    emit({"error": str(error)})
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception as error:
                    print(f"Retrieval error: {type(error).__name__}", flush=True)
                    emit({"error": "Unexpected retrieval error."})
            else:
                instances, _ = retrieve(study, patient, server)
                self.json(200, {"instances": instances})
        elif self.path == "/api/settings":
            self.json(200, save_settings(self.read_json(65536)))
        elif self.path == "/api/shared-cache/check":
            self.json(200, check_shared_cache(self.read_json(4096)))
        elif self.path == "/api/echo":
            body = self.read_json(4096)
            server = clean_server({**body, "description": "", "retrieve": "C-GET"})
            local_ae = ae_title(body.get("local_ae"), "Local AE Title")
            self.json(200, echo(server, local_ae))
        else:
            raise Problem(404, "Unknown endpoint.")

    def transfer_emitter(self):
        lock = Lock()
        connected = True
        def emit(event):
            nonlocal connected
            with lock:
                if not connected:
                    return
                try:
                    self.wfile.write((json.dumps(event) + "\n").encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    connected = False
        return emit

    def retrieve_batch(self, body):
        entries, server_id = body.get("studies"), body.get("server", "")
        temporary = body.get("temporary", False)
        progressive = body.get("progressive") is True
        if not isinstance(entries, list) or not 1 <= len(entries) <= 30 or not isinstance(server_id, str):
            raise Problem(400, "Select between 1 and 30 studies.")
        if not isinstance(temporary, bool):
            raise Problem(400, "Invalid download mode.")
        mains = body.get("with", [])
        if not isinstance(mains, list) or len(mains) > 100 or not all(isinstance(main, str) for main in mains):
            raise Problem(400, "Invalid main study.")
        mains = {uid(main) for main in mains}
        targets = []
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get("study"), str) or \
                    not isinstance(entry.get("patient", ""), str) or len(entry.get("patient", "")) > 64:
                raise Problem(400, "Invalid study in the download list.")
            targets.append((uid(entry["study"]), entry.get("patient", "")))
        server = pick_server(server_id)
        viewer, opening = body.get("viewer"), None
        if viewer is not None:
            if not isinstance(viewer, str) or len(viewer) > 64:
                raise Problem(400, "Invalid viewer.")
            opening = Opening(viewer, (study for study, _ in targets))
            if body.get("replace") is True:
                stop_openings(viewer, opening.studies)
            with OPENINGS_LOCK:
                OPENINGS.append(opening)
        try:
            self.retrieve_targets(targets, server, temporary, progressive, mains, opening)
        finally:
            if opening:
                with OPENINGS_LOCK:
                    OPENINGS.remove(opening)
                opening.done.set()

    def retrieve_targets(self, targets, server, temporary, progressive, mains, opening):
        if temporary and mains:
            for study, _ in targets:
                ADDED_STUDIES[study] = {"with": mains, "server": server, "cache": None}
        cached_results = cached_search_results([study for study, _ in targets], server) if temporary else {}
        for study, patient in targets:
            if progressive:
                # The viewer shows what is saved at once, and asks the PACS for newer images afterwards.
                session = cache_root(server, temporary) / study
                if temporary and study not in cached_results and session.is_dir() and (count := count_objects(session)):
                    cached_results[study] = (count, session.parent.name)
            elif study in cached_results:
                directory = cached_directory(study, cached_results[study][1])
                if newer_on_pacs(study, patient, server, directory) is not None:
                    del cached_results[study]
        progressive = progressive and any(study not in cached_results for study, _ in targets)
        self.stream_headers("application/x-ndjson")
        emit = self.transfer_emitter()
        if progressive:
            manifest = [{"study": study, "cache": cached_results[study][1] if study in cached_results
                         else retrieval_root(study, server, temporary).name}
                        for study, _ in targets]
            with TRANSFER_LOCK:
                for entry in manifest:
                    TRANSFERS[entry["study"], entry["cache"]] = {
                        "stage": None, "files": [], "headers": {}, "awaited": {},
                        "finished": entry["study"] in cached_results, "error": None,
                        "partial": False, "total": None, "server": server["id"],
                    }
            emit({"preview": manifest})
        opened = []
        def retrieve_target(target):
            index, (study, patient) = target
            received = total = None
            def report(event):
                nonlocal received, total
                received = event.get("received_instances", received)
                # A failure response can count the same images twice, so keep the first total.
                total = total or event.get("total")
                emit({**event, "index": index})
            failure = None
            CURRENT_OPENING.opening = opening
            try:
                if opening:
                    opening.check()
                if study in cached_results:
                    instances, cache = cached_results[study]
                    report({"phase": "cached"})
                else:
                    if opening:
                        opening.transferring = True
                    report({"started": True})
                    instances, cache = retrieve(study, patient, server, report, temporary)
                report({"instances": instances, "cache": cache})
                opened.append((study, cache))
            except Exception as error:
                if opening and opening.stopped.is_set():
                    failure = str(OpeningStopped())
                    report({"error": failure, "stopped": True})
                    return
                if isinstance(error, Problem):
                    log_transfer_error(server, error, received, total)
                    failure = str(error)
                    report({"error": failure})
                    return
                log_transfer_error(server, error, received, total)
                print(f"Batch retrieval error: {type(error).__name__}", flush=True)
                failure = "Unexpected retrieval error."
                report({"error": failure})
            finally:
                if progressive:
                    with TRANSFER_LOCK:
                        entry = manifest[index]
                        transfer = TRANSFERS[study, entry["cache"]]
                        transfer.update(finished=True, error=failure, total=total)
                        transfer["received"] = len(transfer["files"]) - len(transfer["awaited"])
                        if transfer["partial"]:
                            transfer["received"] = len({path.relative_to(stage) for stage in PARTIAL_STAGES[
                                study, entry["cache"]] for path in stage.glob("*/*.dcm")})
                        if failure and not transfer["partial"]:
                            transfer["headers"].clear()
        with ThreadPoolExecutor(max_workers=min(DOWNLOAD_LIMIT, len(targets))) as pool:
            for _ in pool.map(retrieve_target, enumerate(targets)):
                pass
        emit({"finished": True})
        def settle():
            for study, cache in opened:
                if not temporary:
                    study_downloaded(study, cache)
                    continue
                hold_opened_study(study, cache)
                # Trying a failed transfer again does not repeat the main study, so it is remembered here.
                if (added := ADDED_STUDIES.get(study)) and not added["cache"]:
                    added["cache"] = cache
                    keep_with_main_study(study)
            if temporary:
                for study, cache in opened:
                    give_to_companion(study, cache, server)
        Thread(target=settle, daemon=True).start()

    def get(self):
        url = urlsplit(self.path)
        if url.path == "/favicon.ico":
            self.reply(204, "image/x-icon", b"")
            return
        if url.path == "/dicomweb/studies":
            try:
                args = parse_qs(url.query, max_num_fields=20)
                limit = int(args.pop("limit", ["30"])[0])
                server_id = args.pop("server", [""])[0]
                weekdays = args.pop("weekdays", ["0"])[0] == "1"
                newest = args.pop("order", [""])[0] == "newest"
                turn = args.pop("turn", [""])[0]
                if turn and not re.fullmatch(r"[a-z0-9]{1,16}\.[0-9]{1,9}", turn):
                    raise ValueError
                modalities = args.pop("modality", [])
                if len(modalities) > 8 or any(not re.fullmatch(r"[A-Z0-9_]{1,16}", m) for m in modalities):
                    raise ValueError
                if not 1 <= limit <= 200 or any(k not in KEYS or len(v) != 1 or len(v[0]) > 64 for k, v in args.items()):
                    raise ValueError
            except ValueError:
                raise Problem(400, "Invalid study query.") from None
            filters = {k: v[0] for k, v in args.items()}
            server = pick_server(server_id)
            unique = {}
            replaced = search_replaced(turn)
            for modality in dict.fromkeys(modalities or [None]):
                criteria = {**filters, "ModalitiesInStudy": modality} if modality else filters
                for item in (newest_studies(criteria, limit, server, weekdays, replaced) if newest
                             else query(criteria, limit, server, weekdays)):
                    unique.setdefault(item["0020000D"]["Value"][0], item)
            results = sorted(unique.values(), key=study_order, reverse=True) if newest else list(unique.values())
            result = results[:limit]
            self.json(200, result, "application/dicom+json")
            return
        if url.path == "/api/settings":
            self.json(200, public_settings())
            return
        if url.path == "/api/download-location":
            self.json(200, download_location())
            return
        if url.path == "/api/download-jobs":
            self.json(200, download_snapshot())
            return
        if url.path == "/api/downloads":
            self.json(200, downloaded_studies())
            return
        if url.path == "/api/downloads/export":
            export = EXPORTS.get(parse_qs(url.query).get("id", [""])[0])
            self.json(200, {"stage": export.stage, "done": export.done, "total": export.total} if export else {})
            return
        if url.path == "/api/companion":
            self.json(200, companion_settings.describe(sys.modules[__name__]))
            return
        if url.path == "/api/stored-studies":
            self.json(200, stored_studies())
            return
        if url.path == "/api/shared-cache/studies":
            self.json(200, shared_studies(parse_qs(url.query).get("retry") == ["1"]))
            return
        progress = re.fullmatch(r"/dicomweb/cache/([a-f0-9]{16})/studies/([^/]+)/progress", url.path)
        if progress:
            cache_key, study = progress.groups()
            offset = parse_qs(url.query).get("offset", ["0"])[0]
            if not offset.isascii() or not offset.isdecimal() or len(offset) > 9:
                raise Problem(400, "Invalid transfer offset.")
            with TRANSFER_LOCK:
                transfer = TRANSFERS.get((uid(study), cache_key))
                if not transfer:
                    raise Problem(404, "Study transfer is unavailable.")
                stage = transfer["stage"]
                position = int(offset)
                removed = transfer.get("removed", ())  # They still count, as the viewer asks by position.
                finished = transfer["finished"]
                complete = not stage and finished and not transfer["error"]
                window = []
                if stage:
                    files = transfer["files"]
                    window = [(entry, transfer["headers"].get(entry)) for entry in files[position:position + 128]]
                    finished = finished and position + len(window) >= len(files)
                    if finished:
                        transfer["headers"].clear()
                    hold_stage(stage)
                snapshot = {"finished": finished, "error": transfer["error"],
                            "partial": transfer["partial"],
                            "received": transfer.get("received", len(transfer["files"]) - len(transfer["awaited"])), "total": transfer["total"],
                            "server": transfer["server"], "series": transfer.get("series", {}),
                            "awaited": Counter(transfer["awaited"].values())}
            if stage:
                try:
                    items = [b"{}" if entry in removed else header if header is not None else json.dumps(metadata(stage.joinpath(*entry))).encode()
                             for entry, header in window]
                finally:
                    release_stage(stage)
            elif complete:
                items = [json.dumps(metadata(path)).encode() for path in cached(study, cache_key=cache_key)]
            else:
                items = []
            # The headers are stored as JSON, so they are joined instead of being read and written again.
            self.reply(200, "application/json", b'{"items":[' + b",".join(items) + b"]," + json.dumps(snapshot).encode()[1:])
            return
        match = re.fullmatch(r"/dicomweb(?:/cache/([a-f0-9]{16}))?/studies/([^/]+)(?:/series/([^/]+)(?:/instances/([^/]+))?)?(/metadata|/files?)?", url.path)
        if match:
            cache_key, study, series, instance, action = match.groups()
            viewer = parse_qs(url.query).get("viewer")
            if action == "/metadata" and not series and viewer in (["1"], ["stream"]):
                study = uid(study)
                directory = cached_directory(study, cache_key) if cache_key else study_directory(study)
                note_read(directory)
                if viewer == ["1"] or (directory / VIEWER_INDEX_NAME).is_file():
                    self.reply(200, "application/dicom+json", viewer_metadata(directory))
                else:
                    self.stream_headers("application/x-ndjson")
                    emit = self.transfer_emitter()
                    try:
                        payload = viewer_metadata(directory, emit)
                    except (Problem, OSError, ValueError, InvalidDicomError):
                        emit({"error": "Could not index the downloaded study."})
                    else:
                        self.wfile.write(b'{"items":' + payload + b"}\n")
                return
            if action == "/files" and series and not instance:
                # Many images in one reply, each after its length, because a request for each one costs more than reading it.
                instances = parse_qs(url.query).get("instances", [""])[0].split(",")
                if len(instances) > FILES_PER_REPLY:
                    raise Problem(400, "Too many images in one request.")
                parts = []
                for name in instances:
                    data, active = arriving_file(uid(study), series, uid(name), cache_key)
                    if data is None and not active:
                        try:
                            data = saved_image(study, series, name, cache_key)
                        except (Problem, OSError):
                            pass  # A length of 0. The viewer then asks for this image alone and reports what is wrong.
                    parts += [len(data or b"").to_bytes(4, "little"), data or b""]
                self.reply(200, "application/octet-stream", b"".join(parts))
                return
            if action == "/file" and instance:
                data, active = arriving_file(uid(study), series, instance, cache_key)
                if data is None and active:
                    raise Problem(404, "That image has not arrived yet.")
                if data is None:
                    data = saved_image(study, series, instance, cache_key)
                self.reply(200, "application/dicom", data)
                return
            paths = cached(study, series, instance, cache_key)
            if action == "/metadata":
                self.json(200, [metadata(p) for p in paths], "application/dicom+json")
            elif not action:
                self.multipart(paths)
            else:
                raise Problem(404, "Unknown endpoint.")
            return
        name = url.path.removeprefix("/") or "index.html"
        if name in {"viewer/viewer-preferences.js", "desktop/pacs-settings.js", "desktop/downloads.js", "desktop/search.js", "desktop/study-table.js", "desktop/export-dialog.js"}:
            kind = "text/javascript"
        elif name in {"viewer/viewer.js", "viewer/viewer-performance.js", "viewer/progress-bar.js", "viewer/slice-renderer.js", "viewer/reference.js", "viewer/local-import.js",
                      "viewer/mpr.js", "viewer/mpr-gpu.js", "viewer/mpr-threads.js", "viewer/slice-reader.js", "viewer/volume-renderer.js", "viewer/registration-worker.js", "viewer/dicom-header-worker.js",
                      "vendor/zip.js", "vendor/core.js", "vendor/loader.js", "vendor/parser.js", "vendor/index.worker.bundle.min.worker.js"}:
            kind = "text/javascript"
        elif name in {"index.html", "desktop/downloads.html", "desktop/search.html"}:
            kind = "text/html; charset=utf-8"
        elif name in {"viewer/style.css", "viewer/motion.css", "desktop/downloads.css", "desktop/search.css", "desktop/study-table.css", "desktop/export-dialog.css"}:
            kind = "text/css"
        elif name == "vendor/google-sans-flex.woff2":
            kind = "font/woff2"
        elif name in {"images/pacsman-icon.svg", "images/startup-hand.svg"}:
            kind = "image/svg+xml"
        elif name == "desktop/icons/pacsman.png":
            kind = "image/png"
        elif re.fullmatch(r"References/(bronchopulmonary|liver-segments)/\1-[0-9]{3}\.png", name):
            kind = "image/png"
        else:
            raise Problem(404, "Unknown endpoint.")
        path = ROOT / name
        if not path.is_file():
            raise Problem(404, "Viewer asset not found.")
        self.reply(200, kind, path.read_bytes())

    def multipart(self, paths):
        boundary = uuid4().hex
        self.stream_headers(f'multipart/related; type="application/dicom"; boundary="{boundary}"')
        for path in paths:
            path = extended_io_path(path)
            syntax = dcmread(path, stop_before_pixels=True).file_meta.TransferSyntaxUID
            self.wfile.write(f"--{boundary}\r\nContent-Type: application/dicom; transfer-syntax={syntax}\r\n\r\n".encode())
            with path.open("rb") as source:
                shutil.copyfileobj(source, self.wfile)
            self.wfile.write(b"\r\n")
        self.wfile.write(f"--{boundary}--\r\n".encode())


if __name__ == "__main__":
    DATA.mkdir(parents=True, exist_ok=True)
    DOWNLOAD_LOCATION = load_download_location()
    CONFIG = load_config()
    use_shared_cache()
    companion_settings.follow_downloads(sys.modules[__name__])
    try:
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            CONFIG["http_port"] = server.server_port
            start_listener()
            url = f"http://127.0.0.1:{CONFIG['http_port']}"
            print(f"Viewer: {url}", flush=True)
            if "--open" in sys.argv:
                Thread(target=webbrowser.open, args=(url,), daemon=True).start()
            server.serve_forever()
    finally:
        stop_listener()
