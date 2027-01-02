"""Share Companion's cached studies, read-only, with PACSman on other computers."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from hmac import compare_digest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
from socketserver import TCPServer
import ssl
from threading import Lock, Thread
import time

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from pydicom.errors import InvalidDicomError

from shared_cache import CODE_LENGTH, CODING, SECRET_BYTES, STORED_FILE, encode, pairing_code


LIST_SECONDS = 5


def create_identity(path):
    """Write a new private key and certificate. This also makes every earlier pairing code useless."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "PACSman Companion")])
    now = datetime.now(timezone.utc)
    certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                   .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1))
                   .not_valid_after(now + timedelta(days=36500)).sign(key, hashes.SHA256()))
    temporary = path.with_suffix(".tmp")
    temporary.unlink(missing_ok=True)
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
        output.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption()))
        output.write(certificate.public_bytes(serialization.Encoding.PEM))
    temporary.replace(path)


def load_identity(path):
    """Return the pairing code, creating the key and certificate the first time."""
    if not path.is_file():
        create_identity(path)
    content = path.read_bytes()
    key = serialization.load_pem_private_key(content, password=None)
    certificate = x509.load_pem_x509_certificate(content)
    secret = sha256(b"pacsman-share" + key.private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())).digest()
    return pairing_code(secret[:SECRET_BYTES], certificate.public_bytes(serialization.Encoding.DER))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 120

    def log_message(self, *_):
        pass

    def reply(self, code, data=b"", headers=()):
        self.send_response(code)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        given = self.headers.get("Authorization", "").removeprefix("Bearer ")
        if not compare_digest(given.encode("utf-8"), self.server.secret):
            self.close_connection = True
            self.reply(403)
            return
        started = time.monotonic()
        try:
            data = self.server.share.read(self.path)
        except (OSError, ValueError):
            self.reply(500)
            return
        headers = []
        if data and self.path.endswith(".dcm"):
            headers.append(("X-Disk-Seconds", f"{time.monotonic() - started:.6f}"))
            if self.headers.get("Accept-Encoding") == CODING:
                smaller = encode(data)
                if len(smaller) < .9 * len(data):
                    headers += [("Content-Encoding", CODING), ("X-Size", str(len(data))),
                                ("X-SHA256", sha256(data).hexdigest())]
                    data = smaller
        self.reply(200 if data is not None else 404, data or b"", headers)
        self.server.share.note_use(self.path)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows this option would let two programs use the same port.
    allow_reuse_address = os.name != "nt"
    allow_reuse_port = False

    def server_bind(self):
        # The base class looks up this computer's full name, which can take seconds.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def finish_request(self, request, client_address):
        # Each connection is secured on its own thread, so a stalled one cannot hold up the others.
        request.settimeout(10)
        with self.context.wrap_socket(request, server_side=True) as secure:
            self.RequestHandlerClass(secure, client_address, self)

    def handle_error(self, request, client_address):
        pass


class StudyShare:
    def __init__(self, gateway, identity):
        self.gateway = gateway
        self.identity = identity
        self.server = None
        self.directories = {}
        self.listed = None
        self.listed_at = 0
        self.list_lock = Lock()
        self.used_at = None

    def note_use(self, path):
        # Asking for the list of studies does not count, because PCs that show it ask all the time.
        if path.startswith("/v1/studies/"):
            self.used_at = time.monotonic()

    def used_within(self, seconds):
        """Tell whether another computer was copying or reading a study in the last seconds."""
        return self.used_at is not None and time.monotonic() - self.used_at < seconds

    def start(self, port, host="0.0.0.0"):
        self.stop()
        code = load_identity(self.identity)
        server = Server((host, port), Handler)
        try:
            server.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server.context.load_cert_chain(self.identity)
        except (OSError, ValueError):
            server.server_close()
            raise
        server.secret = code.replace("-", "")[:CODE_LENGTH // 2].encode("ascii")
        server.share = self
        Thread(target=server.serve_forever, daemon=True).start()
        self.server = server

    def stop(self):
        server, self.server = self.server, None
        if server is not None:
            server.shutdown()
            server.server_close()

    def directory(self, study):
        known, known_id = self.directories.get(study, (None, None))
        if known and known_id is not None and self.gateway.folder_id(known) == known_id:
            return known
        self.directories.pop(study, None)
        for directory in self.gateway.cache_study_directories(companion=True):
            # A study that is still arriving is not ready to share.
            if not directory.name.startswith("incoming-") and self.gateway.stored_study_key(directory)[0] == study:
                self.directories[study] = directory, self.gateway.folder_id(directory)
                return directory
        return None

    def studies(self):
        """Describe the cached studies. PCs that show the list ask again and again, so an answer is reused briefly."""
        with self.list_lock:
            if self.listed is None or time.monotonic() - self.listed_at >= LIST_SECONDS:
                found = {}
                for directory in self.gateway.cache_study_directories(companion=True):
                    study, cache = self.gateway.stored_study_key(directory)
                    if study and not directory.name.startswith("incoming-"):
                        summary = self.gateway.cache_download_summary(directory, study, cache)
                        if summary:
                            found[study] = summary
                self.listed = json.dumps({"studies": list(found.values())}).encode()
                self.listed_at = time.monotonic()
            return self.listed

    def read(self, path):
        """Return the reply to a request, or None if there is no such study or file."""
        self.note_use(path)
        if path == "/v1/status":
            studies = {self.gateway.stored_study_key(directory)[0]
                       for directory in self.gateway.cache_study_directories(companion=True)
                       if not directory.name.startswith("incoming-")}
            return json.dumps({"studies": len(studies - {None})}).encode()
        if path == "/v1/studies":
            return self.studies()
        match = re.fullmatch(r"/v1/studies/([0-9.]{1,64})(?:/(.+))?", path)
        if not match or (match[2] and match[2] != "index" and not STORED_FILE.fullmatch(match[2])):
            return None
        # Companion waits for this read before it removes the study.
        with self.gateway.TRANSFER_LOCK:
            directory = self.directory(match[1])
            if directory is None:
                return None
            self.gateway.hold_stage(directory)
        try:
            folder = self.gateway.extended_io_path(directory)
            if match[2] == "index":
                try:
                    return self.gateway.viewer_metadata(directory)
                except (InvalidDicomError, ValueError, self.gateway.Problem):
                    return None  # The images are then shown as they arrive.
            if match[2]:
                try:
                    return folder.joinpath(*match[2].split("/")).read_bytes()
                except FileNotFoundError:
                    return None
            return json.dumps({"files": self.listing(folder),
                               "accounted": self.gateway.fetched_count(directory),
                               "reports": ["/".join(file) for file in sorted(self.gateway.read_reports(directory))]}).encode()
        finally:
            self.gateway.release_stage(directory)

    def listing(self, folder):
        files = [f"{path.parent.name}/{path.name}" for path in folder.glob("*/*.dcm")]
        order = {}
        try:
            for item in json.loads((folder / self.gateway.VIEWER_INDEX_NAME).read_bytes()):
                compact = self.gateway.compact_uid
                name = f"{compact(value(item, '0020000E'))}/{compact(value(item, '00080018'))}.dcm"
                order[name] = viewing_order(item)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, self.gateway.Problem):
            order = {}
        last = (float("inf"), "", 0, 0)
        return sorted((name for name in files if STORED_FILE.fullmatch(name)),
                      key=lambda name: (order.get(name, last), name))


def value(item, tag, position=0):
    values = item.get(tag, {}).get("Value") or [None]
    return values[position] if position < len(values) else None


def viewing_order(item):
    """Series by number, then axial images from feet to head and others by image number."""
    orientation = item.get("00200037", {}).get("Value") or []
    height = value(item, "00200032", 2)
    axial = (len(orientation) == 6 and None not in orientation and height is not None
             and abs(orientation[0] * orientation[4] - orientation[1] * orientation[3]) >= .5)
    number = int(value(item, "00200013") or 0)
    return int(value(item, "00200011") or 0), str(value(item, "0020000E")), float(height) if axial else number, number
