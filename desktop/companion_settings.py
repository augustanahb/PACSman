"""Companion's settings and status: what the service and the settings screen in PACSman both need.

PACSman and the Companion service share only the files in Companion's data folder. The service follows them by itself.
"""
from base64 import b64decode
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile
from threading import Lock, Thread
import time

from shared_cache import SECRET_BYTES, pairing_code

SETTINGS_NAME = "settings.json"
DOWNLOADS_NAME = "downloads.json"  # Where PACSman keeps its downloads, for as long as the service may read them.
# PACSman and the service talk through files in Companion's data folder, which no other account may open.
STATUS_FILE = "service-status.json"
CHECK_REQUEST = "service-check"
UPDATE_REQUEST = "service-update"
# Longer than an update of the service takes.
SERVICE_RESTART_SECONDS = 180
MIB = 1024 ** 2
DEFAULTS = {
    "auto_update": True,
    "download": True,  # Recent studies, in the background. Without it, Companion only gets the studies a person opens.
    "storage": 50, "interval": 15, "speed": 0, "host": "",
    "port": 104, "ae_title": "", "local_ae": "", "listener_port": 11113,
    "retrieve": "C-GET", "model": "study", "share": False, "share_port": 11114,
    "folder": "", "previous_folders": [],
}


def load_settings(data):
    settings = DEFAULTS.copy()
    try:
        settings.update(json.loads((data / SETTINGS_NAME).read_text(encoding="utf-8")))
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
        except PermissionError:  # The service or PACSman can be reading the file at this moment.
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


def checked_settings(gateway, updated):
    """Check settings that a person entered, and return them with the right types."""
    updated = dict(updated)
    gateway.clean_server(updated)
    gateway.ae_title(updated["local_ae"], "Local AE")
    for key in ("port", "listener_port", "share_port"):
        updated[key] = gateway.port_number(updated[key], key)
    updated["interval"] = int(updated["interval"])
    for key in ("storage", "speed"):
        updated[key] = float(updated[key])
    if (not 1 <= updated["interval"] <= 1440 or not .1 <= updated["storage"] <= 100000 or not 0 <= updated["speed"] <= 10000):
        raise ValueError("Use 1–1440 minutes, 0.1–100000 GiB, and 0–10000 MiB/s.")
    if updated["share"] and updated["retrieve"] == "C-MOVE" and updated["share_port"] == updated["listener_port"]:
        raise ValueError("The sharing port must differ from the local listener port.")
    return updated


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


# ---------------------------------------------------------- the settings screen in PACSman

IDENTITY = "share.pem"
# What the settings screen may change. The rest comes from the server settings that PACSman already has.
FIELDS = {"download", "storage", "interval", "speed", "local_ae", "listener_port", "share", "share_port"}
stopped_at = None


def data_folder(gateway):
    return gateway.COMPANION_DEFAULT.parent


def service_module():
    if sys.platform != "win32":
        return None
    import companion_service

    return companion_service


def service_state(gateway):
    """Return "on", "off" or "other" when a different Windows account uses it, and whether it is running."""
    service = service_module()
    if service is None:
        return "off", False
    try:
        folder = service.data_folder()
        if folder is None:
            return "off", False
        if folder != data_folder(gateway):
            return "other", False
        return "on", keep_running(service)
    except (OSError, service.pywintypes.error):
        return "off", False


def keep_running(service):
    """Tell whether the service runs. Start it if it has been stopped for a while, for example by a failed update."""
    global stopped_at
    if service.state() != service.win32service.SERVICE_STOPPED:
        stopped_at = None
        return True
    if stopped_at is None:
        stopped_at = time.monotonic()
    elif time.monotonic() - stopped_at > SERVICE_RESTART_SECONDS:
        stopped_at = None
        service.start()
    return False


def tray_at_work(gateway):
    """Tell whether a Companion is working with the studies: the service, or an older one with a tray icon."""
    lock = data_folder(gateway) / "companion.lock"
    try:
        with open(lock, "r+b") as stream:
            return not claim(stream)
    except OSError:
        return False


def caches(gateway, server):
    """Tell whether Companion is at work on this PC and downloads recent studies from this PACS server."""
    settings = load_settings(data_folder(gateway))
    return settings["download"] and uses(settings, server) and tray_at_work(gateway)


def code(gateway):
    """The pairing code as study_share.load_identity() makes it, without needing its library. Empty before sharing starts."""
    try:
        content = (data_folder(gateway) / IDENTITY).read_text(encoding="ascii")
    except (OSError, ValueError):
        return ""
    blocks = {name: b64decode(body) for name, body in
              re.findall(r"-----BEGIN ([A-Z ]+)-----(.+?)-----END \1-----", content, re.DOTALL)}
    if not {"PRIVATE KEY", "CERTIFICATE"} <= blocks.keys():
        return ""
    secret = sha256(b"pacsman-share" + blocks["PRIVATE KEY"]).digest()[:SECRET_BYTES]
    return pairing_code(secret, blocks["CERTIFICATE"])


def load(gateway):
    """Return the saved settings, with the selected PACS server of PACSman until Companion has one."""
    settings = load_settings(data_folder(gateway))
    if not settings["host"] and gateway.CONFIG["servers"]:
        settings.update(connection(gateway, gateway.pick_server()))
    settings["local_ae"] = settings["local_ae"] or gateway.CONFIG["local"]["ae_title"]
    return settings


def connection(gateway, server):
    return {"model": gateway.CONFIG["model"], **{key: server[key] for key in ("host", "port", "ae_title", "retrieve")}}


def uses(settings, server):
    return all(settings[key] == server[key] for key in ("host", "port", "ae_title"))


def save(gateway, settings):
    folder = data_folder(gateway)
    folder.mkdir(parents=True, exist_ok=True)
    write_json(folder / SETTINGS_NAME, settings)


def describe(gateway):
    if gateway.COMPANION_DEFAULT is None:
        raise gateway.Problem(404, "Companion is not available on this system.")
    settings = load(gateway)
    state, running = service_state(gateway)
    follow_downloads(gateway)
    status = ""
    if state == "on":
        try:
            status = json.loads((data_folder(gateway) / STATUS_FILE).read_text(encoding="utf-8"))["status"]
        except (OSError, ValueError, KeyError, TypeError):
            pass  # The file is being replaced, or the service has only just been installed.
        if not running:
            status = "Not running at the moment"
    server = next((server for server in gateway.CONFIG["servers"] if uses(settings, server)), None)
    service = service_module()
    return {
        **{key: settings[key] for key in sorted(FIELDS)},
        "retrieve": settings["retrieve"], "server": server["id"] if server else "",
        "address": f"{settings['ae_title']} @ {settings['host']}:{settings['port']}" if settings["host"] else "",
        "servers": [{"id": server["id"], "name": server["description"] or server["ae_title"]}
                    for server in gateway.CONFIG["servers"]],
        "folder": settings["folder"] or str(gateway.COMPANION_DEFAULT),
        "custom_folder": bool(settings["folder"]), "computer": socket.gethostname(), "code": code(gateway),
        "service": state, "tray": state == "off" and tray_at_work(gateway), "status": status,
        # What Windows needs to know to install the service for this person.
        "data": str(data_folder(gateway)), "user": service.user_sid_text() if service else "",
    }


def change(gateway, body):
    """Save some of the settings. Turning the service on also comes here first, so that it finds complete settings."""
    if gateway.COMPANION_DEFAULT is None:
        raise gateway.Problem(404, "Companion is not available on this system.")
    if not body.keys() <= FIELDS | {"server", "folder"}:
        raise gateway.Problem(400, "Invalid Companion settings.")
    settings = load(gateway)
    if not settings["host"] and "server" not in body and "folder" not in body:
        raise gateway.Problem(400, "Add your PACS under Settings > Server first.")
    try:
        # An older Companion with a tray icon could turn this off.
        updated = {**settings, "auto_update": True, **{key: body[key] for key in FIELDS & body.keys()}}
        if not all(isinstance(updated[key], bool) for key in ("download", "share")) or not isinstance(updated["local_ae"], str):
            raise ValueError("Invalid Companion settings.")
        if body.get("server"):
            updated.update(connection(gateway, gateway.pick_server(body["server"])))
        updated["local_ae"] = updated["local_ae"].strip()
        if updated["host"]:
            updated = checked_settings(gateway, updated)
        own = gateway.CONFIG["local"]
        if updated["retrieve"] == "C-MOVE" and any(server["retrieve"] == "C-MOVE" for server in gateway.CONFIG["servers"]):
            # The PACS sends images to the one address it has for an AE Title, and there PACSman itself listens.
            if updated["local_ae"] == own["ae_title"]:
                raise ValueError("This PACS uses C-MOVE, so Companion needs an AE Title of its own. "
                                 "Enter one that the PACS knows for this computer.")
            if updated["listener_port"] == own["listener_port"]:
                raise ValueError("Choose a listener port that PACSman itself does not use.")
        service = service_module()
        state = service_state(gateway)[0]
        if "folder" in body:
            selection = body["folder"] or ""
            if not isinstance(selection, str):
                raise ValueError("Choose a full folder path.")
            if service:
                service.require_local(selection or str(gateway.COMPANION_DEFAULT))
            if selection or updated["folder"]:
                updated.update(choose_folder(gateway, updated, selection))
            if state == "on":
                service.open_folder(Path(updated["folder"] or gateway.COMPANION_DEFAULT),
                                    [service.account_sid(), service.user_sid()])
        save(gateway, updated)
    except (TypeError, ValueError) as error:
        raise gateway.Problem(400, str(error)) from None
    except OSError as error:
        raise gateway.Problem(400, f"Could not save Companion's settings: {error}") from None
    return describe(gateway)


# ---------------------------------------------------------- PACSman's downloads, which the browser viewer also opens

downloads_lock = Lock()
followed = None
sharing = False


def follow_downloads(gateway):
    """Let the service read PACSman's downloads while it is installed, and only then.

    PACSman's own account owns these folders, so Windows asks nobody, and the access stays until PACSman removes it.
    """
    if sys.platform == "win32" and not gateway.COMPANION_MODE:
        Thread(target=check_downloads, args=(gateway,), daemon=True).start()


def check_downloads(gateway):
    global followed
    wanted = service_state(gateway)[0] == "on", gateway.own_roots()
    with downloads_lock:
        if wanted == followed:
            return
        followed = wanted
    share_downloads(service_module(), data_folder(gateway), *wanted)


def share_downloads(service, data, on, roots):
    global sharing
    with downloads_lock:
        sharing = on
        saved = data / DOWNLOADS_NAME
        before = read_downloads(data)
        readable = []
        for root in roots if on else before:
            try:
                if on and root == roots[0]:
                    root.mkdir(parents=True, exist_ok=True)  # Before the first download.
                if root.is_dir():
                    service.require_local(root)
                    service.share_folder(root, on)
                    readable.append(str(root))
            except (OSError, ValueError, service.pywintypes.error) as error:
                # The browser viewer then gets these studies from the PACS.
                print(f"Downloads not shared with Companion: {type(error).__name__}", flush=True)
        try:
            if not on:
                saved.unlink(missing_ok=True)
            elif [Path(path) for path in readable] != list(before):
                write_json(saved, readable)
        except OSError as error:
            print(f"Downloads not shared with Companion: {type(error).__name__}", flush=True)


def share_study(directory):
    """A new download was made as a private folder, so it does not follow the folder around it."""
    if sharing:
        Thread(target=share_new_study, args=(service_module(), directory), daemon=True).start()


def share_new_study(service, directory):
    with downloads_lock:
        try:
            if sharing:
                service.allow_reading(directory)
        except (OSError, service.pywintypes.error) as error:
            print(f"Download not shared with Companion: {type(error).__name__}", flush=True)


def read_downloads(data):
    try:
        paths = [Path(path) for path in json.loads((data / DOWNLOADS_NAME).read_text(encoding="utf-8"))]
        return tuple(path for path in paths if path.is_absolute())
    except (OSError, ValueError, TypeError):
        return ()


def check_now(gateway):
    try:
        (data_folder(gateway) / CHECK_REQUEST).touch()
    except OSError as error:
        raise gateway.Problem(400, f"Could not ask Companion to check: {error}") from None


def new_code(gateway):
    """Remove the old key. The service notices, shuts out the PCs that have the old code and makes a new one."""
    try:
        (data_folder(gateway) / IDENTITY).unlink(missing_ok=True)
    except OSError as error:
        raise gateway.Problem(400, f"Could not make a new pairing code: {error}") from None
    return describe(gateway)


def follow(gateway, before, after):
    """Keep using the same PACS as PACSman when the server that Companion uses is edited there."""
    if gateway.COMPANION_DEFAULT is None:
        return
    settings = load_settings(data_folder(gateway))
    old = next((server for server in before["servers"] if uses(settings, server)), None)
    new = next((server for server in after["servers"] if old and server["id"] == old["id"]), None)
    if new is None or new == old:
        return
    try:
        save(gateway, {**settings, **{key: new[key] for key in ("host", "port", "ae_title", "retrieve")}})
    except OSError as error:
        print(f"Companion settings not updated: {type(error).__name__}", flush=True)
