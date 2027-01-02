"""Read studies from the PACS cache that PACSman Companion shares on another computer."""
from base64 import b32encode
from collections import deque
from compression import zstd
from hashlib import sha256
from http.client import HTTPException, HTTPSConnection
import json
import re
import socket
import ssl
from statistics import median
from threading import Lock
import time

import numpy

DEFAULT_PORT = 11114
SECRET_BYTES = 10
CODE_LENGTH = 32
CONNECT_TIMEOUT = 2
READ_TIMEOUT = 15
# While files are copied, a cache PC that goes quiet is given up sooner, so the PACS can send the rest.
COPY_TIMEOUT = 5
# After a failed connection, studies come straight from the PACS for this many seconds.
RETRY_AFTER = 30
STORED_FILE = re.compile(r"([a-f0-9]{16})/([a-f0-9]{16}\.dcm)")


# Files are compressed on the way without any loss, because the network between two PCs is often the slowest part.
CODING = "pacsman-16-zstd"
# On a fast network, compressing can take longer than it saves. So both ways are timed, and the faster one is used.
TIMED_IMAGES = 12
TIME_AGAIN = 40


class Coding:
    """Decides whether to ask for the next image compressed."""
    def __init__(self):
        self.times = {True: deque(maxlen=TIMED_IMAGES), False: deque(maxlen=TIMED_IMAGES)}
        self.asked = 0
        self.lock = Lock()

    def choose(self):
        with self.lock:
            self.asked += 1
            compressed, plain = self.times[True], self.times[False]
            if min(len(compressed), len(plain)) < TIMED_IMAGES // 2:
                return self.asked % 2 == 1
            faster = median(compressed) <= median(plain)
            # The network can change, so the other way is tried now and then.
            return faster if self.asked % TIME_AGAIN else not faster

    def record(self, compressed, seconds, size):
        with self.lock:
            self.times[compressed].append(seconds / size)


def encode(data):
    """Compress a file without loss: neighboring 16-bit samples are alike, so their differences take less room."""
    even = len(data) // 2 * 2
    if not even:
        return data
    words = numpy.frombuffer(data, "<u2", even // 2)
    steps = numpy.diff(words, prepend=words.dtype.type(0)).view("<i2")
    # Small steps up and down both become small numbers, whose high bytes are mostly zero.
    parts = ((steps << 1) ^ (steps >> 15)).view(numpy.uint8)
    return zstd.compress(numpy.concatenate([parts[::2], parts[1::2]]), 1) + data[even:]


def decode(data, size):
    """Undo encode() for a file of this size."""
    even = size // 2 * 2
    if not even:
        return data
    unpacker = zstd.ZstdDecompressor()
    packed = numpy.frombuffer(unpacker.decompress(data, even + 1), numpy.uint8)
    if len(packed) != even or not unpacker.eof:
        raise ValueError("The compressed file has another size.")
    parts = numpy.empty(even, numpy.uint8)
    parts[::2], parts[1::2] = packed[:even // 2], packed[even // 2:]
    words = parts.view("<u2")
    steps = (words >> 1) ^ (0 - (words & 1)).astype("<u2")
    return numpy.cumsum(steps, dtype="<u2").tobytes() + unpacker.unused_data


class SharedCacheError(Exception):
    pass


def pairing_code(secret, certificate):
    """The code holds the secret and the certificate's fingerprint, so PACSman can recognize the right computer."""
    text = b32encode(secret + sha256(certificate).digest()[:SECRET_BYTES]).decode("ascii")
    return "-".join(text[start:start + 4] for start in range(0, len(text), 4))


def clean_code(value):
    """Accept a code typed by hand. Its alphabet has no 0, 1 or 8, so those can only be O, I and B."""
    if not isinstance(value, str):
        return None
    text = re.sub(r"[\s-]", "", value).upper().translate(str.maketrans("018", "OIB"))
    if not re.fullmatch(rf"[A-Z2-7]{{{CODE_LENGTH}}}", text):
        return None
    return "-".join(text[start:start + 4] for start in range(0, len(text), 4))


class Connection(HTTPSConnection):
    def __init__(self, host, port, code, read_timeout=READ_TIMEOUT, known=None):
        # The code identifies the certificate, so no certificate authority is involved.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        super().__init__(host, port, timeout=CONNECT_TIMEOUT, context=context)
        self.code = code
        self.read_timeout = read_timeout
        self.known = known if known is not None else {}
        self._create_connection = self.reach
        self.received = 0  # Bytes that crossed the network
        self.disk_seconds = 0  # What the cache PC spent on reading files

    def reach(self, address, timeout, _source=None):
        """Connect by IPv4, which is all that Companion listens on.

        Windows lists a computer's IPv6 addresses first and waits two seconds on each one that refuses. Looking up
        the name can also take a second, so the address that worked last is tried first.
        """
        host, port = address
        known = self.known.pop(host, None)
        if known:
            try:
                connected = socket.create_connection((known, port), timeout)
                self.known[host] = known
                return connected
            except OSError:
                pass
        failure = OSError("The cache PC has no IPv4 address.")
        for *_, (ip, _port) in socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM):
            if ip == known:
                continue
            try:
                connected = socket.create_connection((ip, port), timeout)
            except OSError as error:
                failure = error
                continue
            self.known[host] = ip
            return connected
        raise failure

    def connect(self):
        super().connect()
        # Checked before anything is sent, so another computer never learns the secret.
        if pairing_code(b"\0" * SECRET_BYTES, self.sock.getpeercert(True))[-19:] != self.code[-19:]:
            self.close()
            self.known.clear()  # The address may belong to another computer now.
            raise SharedCacheError("The pairing code does not match that computer. Copy the code from Companion again.")
        self.sock.settimeout(self.read_timeout)


class SharedCache:
    def __init__(self, host, port, code):
        self.address = host, port, code
        self.unavailable_until = 0
        self.known = {}
        self.coding = Coding()

    def available(self):
        return time.monotonic() >= self.unavailable_until

    def connection(self, read_timeout=READ_TIMEOUT):
        return Connection(*self.address, read_timeout, self.known)

    def read(self, connection, path):
        """Return the reply, or None if the cache does not have it."""
        image = path.endswith(".dcm")
        compressed = image and self.coding.choose()
        try:
            if connection.sock is None:
                connection.connect()
            started = time.monotonic()
            connection.request("GET", path, headers={
                "Authorization": "Bearer " + self.address[2].replace("-", "")[:CODE_LENGTH // 2],
                "Accept-Encoding": CODING if compressed else "identity"})
            response = connection.getresponse()
            data = response.read()
            connection.received += len(data)
        except (OSError, HTTPException) as error:
            connection.close()
            self.unavailable_until = time.monotonic() + RETRY_AFTER
            raise SharedCacheError("Could not reach the cache PC. Check that it is on, that Companion is sharing "
                                   "studies, and that its firewall allows the port.") from error
        except SharedCacheError:
            self.unavailable_until = time.monotonic() + RETRY_AFTER
            raise
        if response.status == 404:
            return None
        if response.status != 200:
            connection.close()
            raise SharedCacheError("The cache PC refused the pairing code. Copy the code from Companion again."
                                   if response.status == 403 else "The cache PC could not read that study.")
        try:
            connection.disk_seconds += float(response.getheader("X-Disk-Seconds", 0))
            if response.getheader("Content-Encoding") == CODING:
                data = decode(data, int(response.getheader("X-Size")))
                if sha256(data).hexdigest() != response.getheader("X-SHA256"):
                    raise ValueError("The file arrived changed.")
        except (ValueError, TypeError, zstd.ZstdError):
            return None  # The PACS then sends this image.
        if image and data:
            self.coding.record(compressed, time.monotonic() - started, len(data))
        return data

    def read_json(self, connection, path):
        data = self.read(connection, path)
        try:
            return None if data is None else json.loads(data)
        except ValueError:
            raise SharedCacheError("The cache PC sent an unexpected answer.") from None

    def studies(self, connection):
        """List the studies as Companion describes them, or None if that Companion is too old to list them."""
        listing = self.read_json(connection, "/v1/studies")
        if listing is None:
            return None
        studies = listing.get("studies") if isinstance(listing, dict) else None
        if not isinstance(studies, list) or not all(isinstance(study, dict) for study in studies):
            raise SharedCacheError("The cache PC sent an unexpected answer.")
        return studies

    def files(self, connection, study):
        """List the study's files in viewing order, as (series folder, file name).

        Also return how many objects Companion's copy accounts for, with those the PACS counted but did not send,
        and the reports that Companion removed.
        """
        listing = self.read_json(connection, f"/v1/studies/{study}")
        if listing is None:
            return [], 0, []
        matches = [STORED_FILE.fullmatch(name) if isinstance(name, str) else None
                   for name in (listing.get("files") if isinstance(listing, dict) else None) or [None]]
        if None in matches:
            raise SharedCacheError("The cache PC sent an unexpected answer.")
        accounted, reports = listing.get("accounted"), listing.get("reports")
        reports = [STORED_FILE.fullmatch(name) for name in (reports if isinstance(reports, list) else [])
                   if isinstance(name, str)]
        return ([match.groups() for match in matches], accounted if isinstance(accounted, int) else 0,
                [match.groups() for match in reports if match])

    def index(self, connection, study):
        """Return the header of each image, or nothing if that Companion is too old to send them."""
        index = self.read_json(connection, f"/v1/studies/{study}/index")
        return index if isinstance(index, list) else []
