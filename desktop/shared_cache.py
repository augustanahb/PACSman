"""Read studies from the PACS cache that PACSman Companion shares on another computer."""
from base64 import b32encode
from hashlib import sha256
from http.client import HTTPException, HTTPSConnection
import json
import re
import ssl
import time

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
    def __init__(self, host, port, code, read_timeout=READ_TIMEOUT):
        # The code identifies the certificate, so no certificate authority is involved.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        super().__init__(host, port, timeout=CONNECT_TIMEOUT, context=context)
        self.code = code
        self.read_timeout = read_timeout

    def connect(self):
        super().connect()
        # Checked before anything is sent, so another computer never learns the secret.
        if pairing_code(b"\0" * SECRET_BYTES, self.sock.getpeercert(True))[-19:] != self.code[-19:]:
            self.close()
            raise SharedCacheError("The pairing code does not match that computer. Copy the code from Companion again.")
        self.sock.settimeout(self.read_timeout)


class SharedCache:
    def __init__(self, host, port, code):
        self.address = host, port, code
        self.unavailable_until = 0

    def available(self):
        return time.monotonic() >= self.unavailable_until

    def connection(self, read_timeout=READ_TIMEOUT):
        return Connection(*self.address, read_timeout)

    def read(self, connection, path):
        """Return the reply, or None if the cache does not have it."""
        try:
            connection.request("GET", path, headers={
                "Authorization": "Bearer " + self.address[2].replace("-", "")[:CODE_LENGTH // 2]})
            response = connection.getresponse()
            data = response.read()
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

        Also return how many objects Companion's copy accounts for, with those the PACS counted but did not send.
        """
        listing = self.read_json(connection, f"/v1/studies/{study}")
        if listing is None:
            return [], 0
        matches = [STORED_FILE.fullmatch(name) if isinstance(name, str) else None
                   for name in (listing.get("files") if isinstance(listing, dict) else None) or [None]]
        if None in matches:
            raise SharedCacheError("The cache PC sent an unexpected answer.")
        accounted = listing.get("accounted")
        return [match.groups() for match in matches], accounted if isinstance(accounted, int) else 0

    def index(self, connection, study):
        """Return the header of each image, or nothing if that Companion is too old to send them."""
        index = self.read_json(connection, f"/v1/studies/{study}/index")
        return index if isinstance(index, list) else []
