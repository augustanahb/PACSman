"""PACSman in a browser tab, for studies that the RIS extension opens. The Companion service runs this as a second program.

It serves the viewer and its studies to this computer only. A page gets in with a ticket that works once. Only the
extension can ask for one, through PACSman's native messaging host, which reads the secret in Companion's data folder.
No website can read that folder, and a page from another address gets no answer.
"""
from functools import partial
from hmac import compare_digest
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import secrets
import shutil
import subprocess
import sys
from threading import Lock, RLock, Thread
import time
from urllib.parse import parse_qs, urlsplit

from companion_settings import DOWNLOADS_NAME, SETTINGS_NAME, claim, load_settings, read_downloads, write_json

ACTION = "--browser-viewer"
REQUEST = "browser-start"  # The native messaging host makes this file to have the viewer started.
CONNECTION = "browser.json"  # Where the viewer answers, and the secret that it asks for.
FOLDER = "Browser"
# A PACS that uses C-MOVE sends images to one port, and only one program can receive there. Windows would let two
# programs listen on it together, so the one that holds the lock listens. Companion's own downloads stop for a tab.
LISTENER_LOCK = "listener.lock"
RECEIVING = "browser-receiving"
RECEIVE_WAIT_SECONDS = 30
RECEIVE_REST_SECONDS = 10
# The browser keeps the viewer's preferences for one address, so the port should stay the same.
PORT = 11115
TICKET_SECONDS = 60
# A page that reloads or sleeps for a moment keeps its studies.
GONE_SECONDS = 120
IDLE_SECONDS = 20 * 60
USED_SECONDS = 30 * 60
PING_SECONDS = 10
ACCESSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
PAGE = re.compile(r"[a-f0-9-]{36}")
CACHE = re.compile(r"[a-f0-9]{16}")
KINDS = {".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png",
         ".svg": "image/svg+xml", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
         ".md": "text/plain; charset=utf-8", ".wasm": "application/wasm"}
# The same rules as in the app. Workers that share memory need the last three.
HEADERS = {
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-eval' blob:; worker-src 'self' blob:; "
                               "connect-src 'self' blob: data:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
                               "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
}
# What the viewer uses in a tab, for studies in Scope. Lists, settings, downloads and exports stay in PACSman itself.
STUDY = re.compile(r"/dicomweb(?:/cache/[a-f0-9]{16})?/studies/([^/]+)(?:/.*)?")
SEARCH_LIMIT = 200
CHANGES = ("/api/retrieve", "/api/retrieve/stop", "/api/downloads/newer")


def assets():
    """The viewer's files. They are made by rust/stage-viewer.mjs --browser."""
    bundled = getattr(sys, "_MEIPASS", None)
    return (Path(bundled) if bundled else Path(__file__).resolve().parent.parent / "build") / "browser-viewer"


class Pages:
    """The open tabs: what each should open next, and which studies each of them holds."""

    def __init__(self, release):
        self.release = release
        self.lock = Lock()
        self.tickets = {}
        self.pages = {}
        self.held = set()
        self.last_seen = time.monotonic()

    def open(self, study, new_tab):
        """Hand a study to the tab that was used last, or return a ticket for a new tab."""
        with self.lock:
            connected = [page for page in self.pages.values() if page["connections"]]
            if connected and not new_tab:
                max(connected, key=lambda page: page["since"])["queue"].put(study)
                return None
            now = time.monotonic()
            self.tickets = {ticket: entry for ticket, entry in self.tickets.items() if now - entry[0] < TICKET_SECONDS}
            ticket = secrets.token_hex(16)
            self.tickets[ticket] = now, study
            self.last_seen = now
            return ticket

    def redeem(self, ticket):
        with self.lock:
            made, study = self.tickets.pop(ticket, (None, None))
            return study if made is not None and time.monotonic() - made < TICKET_SECONDS else None

    def page(self, name):
        return self.pages.setdefault(name, {"queue": Queue(), "connections": 0, "since": 0, "left": time.monotonic(), "studies": set()})

    def connect(self, name):
        with self.lock:
            page = self.page(name)
            page["connections"] += 1
            page["since"] = time.monotonic()
            return page["queue"]

    def disconnect(self, name):
        with self.lock:
            page = self.page(name)
            page["connections"] -= 1
            page["left"] = self.last_seen = time.monotonic()

    def hold(self, name, studies):
        with self.lock:
            self.page(name)["studies"] = studies
            self.held |= studies
            self.clear()

    def clear(self):
        """Remove the temporary copies of studies that no tab holds anymore. The lock is taken."""
        unused = self.held - set().union(*(page["studies"] for page in self.pages.values()))
        self.held -= unused
        for study, cache in unused:
            self.release(study, cache)

    def sweep(self):
        """Forget tabs that were closed, and tell whether nothing has been open for a while."""
        now = time.monotonic()
        with self.lock:
            self.pages = {name: page for name, page in self.pages.items()
                          if page["connections"] or now - page["left"] < GONE_SECONDS}
            self.clear()
            return not self.pages and now - self.last_seen > IDLE_SECONDS


class Scope:
    """What the tabs may see: the studies that the RIS opened, and the other studies of those patients.

    The RIS is where people look for studies. A tab can ask for no others, also when someone edits its requests.
    """

    def __init__(self):
        self.accessions = set()
        self.patients = set()
        self.studies = set()

    def search(self, query):
        """Check a search, and return its one criterion."""
        try:
            criteria = parse_qs(query, keep_blank_values=True, max_num_fields=20)
        except ValueError:
            criteria = {}
        for name in ("limit", "server", "order", "modality"):
            criteria.pop(name, None)
        (name, values), *others = criteria.items() or [("", [])]
        allowed = {"AccessionNumber": self.accessions, "PatientID": self.patients}.get(name, ())
        return (name, values[0]) if not others and len(values) == 1 and values[0] in allowed else None

    def found(self, criterion, studies):
        """Keep the studies that really match, because a PACS can match loosely, and allow them."""
        def value(study, tag):
            return str((study.get(tag, {}).get("Value") or [""])[0] or "").strip()

        name, wanted = criterion
        tag = {"AccessionNumber": "00080050", "PatientID": "00100020"}[name]
        studies = [study for study in studies if value(study, tag) == wanted]
        self.studies.update(value(study, "0020000D") for study in studies)
        if name == "AccessionNumber":
            # A patient ID with a wildcard would match other patients.
            self.patients.update(patient for study in studies if (patient := value(study, "00100020"))
                                 and not re.search(r"[*?\\]", patient))
        return studies


class Receiver:
    """Receives studies for the tabs from a PACS that uses C-MOVE."""

    def __init__(self, gateway, data):
        self.gateway = gateway
        self.data = data
        self.lock = RLock()
        self.users = 0
        self.used = 0
        self.held = None  # The open lock file.
        self.local = None  # The AE Title and port that are listening.

    def __enter__(self):
        with self.lock:
            if self.held is None:
                self.claim()
            if self.local != self.gateway.CONFIG["local"] and not self.users:
                self.local = self.gateway.CONFIG["local"]
                self.gateway.start_listener()
            self.users += 1

    def __exit__(self, *_):
        with self.lock:
            self.users -= 1
            self.used = time.monotonic()
            if self.gateway.LISTENER["state"] != "listening":
                self.rest(0)  # Another program uses the port, so the next study tries again.

    def claim(self):
        held = open(self.data / LISTENER_LOCK, "ab")
        try:
            (self.data / RECEIVING).touch()
            deadline = time.monotonic() + RECEIVE_WAIT_SECONDS
            while not claim(held):
                if time.monotonic() > deadline:
                    raise self.gateway.Problem(503, "Companion is still receiving another study. Try again in a moment.")
                time.sleep(.1)
        except BaseException:
            held.close()
            (self.data / RECEIVING).unlink(missing_ok=True)
            raise
        self.held = held

    def rest(self, after=RECEIVE_REST_SECONDS):
        """Let Companion's own downloads go on once no tab has needed a study for a moment."""
        with self.lock:
            if self.held is None or self.users or time.monotonic() - self.used < after:
                return
            self.gateway.stop_listener()
            self.held.close()
            self.held = self.local = None
            (self.data / RECEIVING).unlink(missing_ok=True)

    def around(self, retrieve):
        """Listen while this function of the gateway gets images from a PACS that uses C-MOVE."""
        def receive(study, patient, server, *rest, **options):
            if server["retrieve"] != "C-MOVE":
                return retrieve(study, patient, server, *rest, **options)
            with self:
                return retrieve(study, patient, server, *rest, **options)
        return receive


def release_study(session, study, cache):
    """Remove an opened study, and what is left of a transfer of it that failed."""
    root = session / cache
    shutil.rmtree(root / study, ignore_errors=True)
    for marker in root.glob("*/incomplete-study"):
        try:
            unwanted = marker.read_text(encoding="utf-8") == study
        except OSError:
            continue
        if unwanted:
            shutil.rmtree(marker.parent, ignore_errors=True)


def total_memory():
    """The installed and the available memory, in bytes."""
    if sys.platform == "win32":
        import ctypes

        class Status(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong),
                        *((name, ctypes.c_ulonglong) for name in ("total", "available", "commit", "commit_available",
                                                                  "virtual", "virtual_available", "extended"))]

        status = Status(length=ctypes.sizeof(Status))
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            raise OSError("System memory information is unavailable.")
        return status.total, status.available, status.commit_available
    size = os.sysconf("SC_PAGE_SIZE")
    return size * os.sysconf("SC_PHYS_PAGES"), size * os.sysconf("SC_AVPHYS_PAGES"), None


def configure(gateway, data):
    """Use the PACS server of Companion's settings, and the studies that PACSman downloaded."""
    gateway.READ_ONLY_ROOTS = read_downloads(data)
    settings = load_settings(data)
    servers = [gateway.clean_server(settings)] if settings["host"] else []
    gateway.CONFIG = {
        **gateway.CONFIG, "model": settings["model"], "servers": servers, "selected": servers[0]["id"] if servers else "",
        "local": {"ae_title": gateway.ae_title(settings["local_ae"] or "PACSMAN", "Local AE"),
                  "listener_port": settings["listener_port"]},
        "shared_cache": None,
    }


def signature(data):
    result = []
    for name in (SETTINGS_NAME, DOWNLOADS_NAME):
        try:
            details = (data / name).stat()
            result.append((details.st_mtime_ns, details.st_size))
        except OSError:
            result.append(None)
    return result


def make_handler(gateway, data, pages, secret):
    scope = Scope()
    root = assets()
    files = {"/" + path.relative_to(root).as_posix(): path for path in root.rglob("*") if path.suffix in KINDS}
    files["/"] = files["/index.html"]
    settings = [signature(data)]
    used = [0]

    def note_use():
        # The service installs its updates when the viewer has not been used for a while.
        if time.monotonic() - used[0] > 60:
            used[0] = time.monotonic()
            os.utime(data / CONNECTION)

    def follow_settings():
        now = signature(data)
        if now != settings[0]:
            configure(gateway, data)
            settings[0] = now

    def require(allowed):
        if not allowed:
            raise gateway.Problem(403, "Open this study from the RIS.")

    class Handler(gateway.Handler):
        criterion = None

        def send_header(self, name, value):
            if name != "Content-Security-Policy" or value == HEADERS[name]:  # Not the gateway's own.
                super().send_header(name, value)

        def end_headers(self):
            for name, value in HEADERS.items():
                self.send_header(name, value)
            super(gateway.Handler, self).end_headers()

        def do_OPTIONS(self):
            self.send_error(403)

        def do_GET(self):
            path = urlsplit(self.path).path
            if path in files and self.headers.get("Host") in self.hosts():
                self.reply(200, KINDS[files[path].suffix], files[path].read_bytes())
            else:
                super().do_GET()

        def do_POST(self):
            if self.path == "/api/browser/open":
                self.run_open()
            elif self.path == "/api/browser/session":
                self.run_session()
            else:
                self.run_route(self.post)

        def hosts(self):
            return f"127.0.0.1:{gateway.CONFIG['http_port']}",

        def check(self, allowed):
            self.close_connection = True
            if self.headers.get("Host") not in self.hosts() or not allowed:
                self.json(403, {"error": "forbidden"})
                return False
            return True

        def run_open(self):
            """From the native messaging host. A browser always names the page that a request comes from."""
            given = self.headers.get("X-PACSman-Companion", "")
            if not self.check("Origin" not in self.headers and compare_digest(given.encode(), secret.encode())):
                return
            try:
                body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 1024)))
                accession, automatic, new_tab = body["accession"], body["automatic"], body["newTab"]
            except (ValueError, KeyError, TypeError):
                accession = automatic = new_tab = None
            if not isinstance(accession, str) or not ACCESSION.fullmatch(accession) or \
                    not isinstance(automatic, bool) or not isinstance(new_tab, bool):
                self.json(400, {"error": "invalid_request"})
                return
            follow_settings()
            note_use()
            scope.accessions.add(accession)
            self.json(200, {"ticket": pages.open({"accession": accession, "automatic": automatic}, new_tab)})

        def run_session(self):
            if not self.check(self.headers.get("Origin") == f"http://{self.hosts()[0]}"):
                return
            try:
                study = pages.redeem(str(self.read_json(1024).get("ticket")))
            except gateway.Problem:
                study = None
            if study:
                self.json(200, {"token": gateway.SESSION_TOKEN, "study": study})
            else:
                self.json(403, {"error": "This window was opened too late."})

        def get(self):
            url = urlsplit(self.path)
            if url.path == "/api/browser/events":
                self.events(parse_qs(url.query).get("page", [""])[0])
                return
            if url.path == "/api/browser/hardware":
                total, available, commit = total_memory()
                self.json(200, {"totalBytes": total, "availableBytes": available, "commitAvailableBytes": commit,
                                "logicalCores": os.cpu_count() or 1, "adapters": []})
                return
            if url.path == "/api/settings":  # Only what a search needs.
                self.json(200, {"selected": gateway.CONFIG["selected"], "servers": [
                    {"id": server["id"], "description": server["description"] or server["ae_title"]}
                    for server in gateway.CONFIG["servers"]]})
                return
            if url.path == "/dicomweb/studies":
                self.criterion = scope.search(url.query)
                require(self.criterion)
            elif study := STUDY.fullmatch(url.path):
                require(study[1] in scope.studies)
            else:
                raise gateway.Problem(404, "Unknown endpoint.")
            note_use()
            super().get()

        def json(self, code, data, *kind):
            criterion, self.criterion = self.criterion, None
            if criterion and code == 200:
                if criterion[0] == "AccessionNumber" and len(data) >= SEARCH_LIMIT:
                    raise gateway.Problem(502, "The PACS returned too many studies to be sure which one it is.")
                data = scope.found(criterion, data)
            super().json(code, data, *kind)

        def read_json(self, limit):
            body = super().read_json(limit)
            if self.path in ("/api/retrieve", "/api/downloads/newer"):
                entries = body.get("studies" if self.path == "/api/retrieve" else "entries")
                require(isinstance(entries, list) and all(
                    isinstance(entry, dict) and isinstance(entry.get("study"), str) and entry["study"] in scope.studies
                    for entry in entries))
                # A tab keeps nothing on this PC.
                require(self.path != "/api/retrieve" or body.get("temporary") is True)
            return body

        def post(self):
            if self.path == "/api/browser/studies":
                body = self.read_json(1024 * 1024)
                name, studies = body.get("page"), body.get("studies")
                if not isinstance(name, str) or not PAGE.fullmatch(name) or not isinstance(studies, list) or len(studies) > 3000:
                    raise gateway.Problem(400, "Invalid request.")
                held = set()
                for entry in studies:
                    if not isinstance(entry, dict) or not CACHE.fullmatch(str(entry.get("cache"))):
                        raise gateway.Problem(400, "Invalid cached study.")
                    held.add((gateway.uid(str(entry.get("study"))), entry["cache"]))
                pages.hold(name, held)
                self.json(200, {"ok": True})
                return
            if self.path not in CHANGES:
                raise gateway.Problem(404, "Unknown endpoint.")
            note_use()
            super().post()

        def events(self, name):
            """Tell a tab what to open, for as long as it is there."""
            if not PAGE.fullmatch(name):
                raise gateway.Problem(400, "Invalid request.")
            queue = pages.connect(name)
            try:
                self.stream_headers("application/x-ndjson")
                while True:
                    try:
                        study = queue.get(timeout=PING_SECONDS)
                    except Empty:
                        study = None
                    self.wfile.write(json.dumps({"study": study} if study else {}).encode() + b"\n")
                    self.wfile.flush()
            finally:
                pages.disconnect(name)

    return Handler


def listen(handler):
    for port in (PORT, 0):
        try:
            return Server(("127.0.0.1", port), handler)
        except OSError:
            if port == 0:
                raise


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows this option would let two programs use the same port.
    allow_reuse_address = os.name != "nt"


def serve(data, service):
    """Runs as its own program, because the gateway works with one set of settings at a time."""
    folder = data / FOLDER
    session = folder / "Session"
    shutil.rmtree(session, ignore_errors=True)
    session.mkdir(parents=True, exist_ok=True)
    os.environ.pop("PACSMAN_COMPANION", None)
    os.environ.update(PACSMAN_DATA=str(folder), LOCALAPPDATA=str(data.parent.parent),
                      PACSMAN_GATEWAY_TOKEN=secrets.token_hex(32), PACSMAN_SESSION_CACHE=str(session))
    import gateway

    gateway.COMPANION_DEFAULT = data / "Studies"
    gateway.CACHE_BASE = gateway.LEGACY_CACHE_BASE = folder / "Studies"
    receiver = Receiver(gateway, data)
    gateway.retrieve_move = receiver.around(gateway.retrieve_move)
    gateway.retrieve_images = receiver.around(gateway.retrieve_images)
    configure(gateway, data)
    pages = Pages(partial(release_study, session))
    secret = secrets.token_hex(32)
    # The handler needs the port, and the port is only known once the server listens.
    with listen(make_handler(gateway, data, pages, secret)) as server:
        gateway.CONFIG["http_port"] = server.server_port
        write_json(data / CONNECTION, {"port": server.server_port, "secret": secret})
        Thread(target=server.serve_forever, daemon=True).start()
        Thread(target=wait_for, args=(service,), daemon=True).start()
        while not pages.sweep():
            receiver.rest()
            time.sleep(5)
    receiver.rest(0)
    (data / CONNECTION).unlink(missing_ok=True)
    shutil.rmtree(session, ignore_errors=True)


def wait_for(service):
    """End this program when the service that started it is gone."""
    if sys.platform == "win32":
        import ctypes

        kernel = ctypes.WinDLL("kernel32")
        kernel.OpenProcess.restype = ctypes.c_void_p
        if process := kernel.OpenProcess(0x00100000, False, service):  # SYNCHRONIZE
            kernel.WaitForSingleObject(ctypes.c_void_p(process), 0xFFFFFFFF)
    else:
        while os.getppid() == service:
            time.sleep(1)
    os._exit(0)


class Viewer:
    """The service's side: starts the viewer when it is asked for."""

    def __init__(self, data):
        self.data = data
        self.process = None

    def running(self):
        return self.process is not None and self.process.poll() is None

    def start(self):
        if self.running():
            return
        for name in (CONNECTION, RECEIVING):
            (self.data / name).unlink(missing_ok=True)
        program = [sys.executable] if getattr(sys, "frozen", False) else [sys.executable, str(Path(__file__).with_name("companion.py"))]
        self.process = subprocess.Popen(
            [*program, ACTION, str(self.data), str(os.getpid())],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    def receiving(self):
        """Whether a tab needs the port where a PACS that uses C-MOVE sends its images."""
        return self.running() and (self.data / RECEIVING).exists()

    def in_use(self):
        try:
            return self.running() and time.time() - (self.data / CONNECTION).stat().st_mtime < USED_SECONDS
        except OSError:
            return False

    def stop(self):
        if self.running():
            self.process.kill()
            self.process.wait()
            shutil.rmtree(self.data / FOLDER / "Session", ignore_errors=True)
        (self.data / CONNECTION).unlink(missing_ok=True)
