"""Install the built Companion as a real Windows service, use it and remove it. Needs Windows and an administrator.

Run: python tests/check_companion_service.py dist/PACSman-Companion.exe
It changes this PC and uses Companion's own data folder, so run it only on a test machine.
"""
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

import win32api
import win32con
import win32event
import win32process
import win32security
import win32service
import win32ts

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "desktop"))
import companion_settings  # noqa: E402
import companion_service as service  # noqa: E402
import shared_cache  # noqa: E402
import study_share  # noqa: E402

DATA = Path(os.environ["LOCALAPPDATA"]) / "PACSman" / "Companion"
PORT = 11114


def wait(description, check, seconds=90):
    deadline = time.monotonic() + seconds
    while not (result := check()):
        if time.monotonic() > deadline:
            raise SystemExit(f"FAILED: {description}. Status: {status()}")
        time.sleep(.5)
    print("ok:", description, flush=True)
    return result


def require(description, condition):
    if not condition:
        raise SystemExit(f"FAILED: {description}")
    print("ok:", description, flush=True)


def status():
    try:
        return json.loads((DATA / "service-status.json").read_text(encoding="utf-8"))["status"]
    except (OSError, ValueError):
        return ""


def shared_studies():
    """How many studies another PC with the pairing code can open, or None if it cannot connect."""
    cache = shared_cache.SharedCache("127.0.0.1", PORT, study_share.load_identity(DATA / "share.pem"))
    connection = cache.connection()
    try:
        return cache.read_json(connection, "/v1/status")["studies"]
    except shared_cache.SharedCacheError:
        return None
    finally:
        connection.close()


def processes():
    """The service's processes, as (process, session, account)."""
    return [(pid, session, win32security.LookupAccountSid(None, sid)[0])
            for session, pid, name, sid in win32ts.WTSEnumerateProcesses()
            if name == service.EXECUTABLE and sid and sid == service.account_sid()]


def check_browser_tab(user):
    """Open a study for a browser tab, as PACSman's native messaging host and the page do."""
    (DATA / "browser-start").touch()
    connection = DATA / "browser.json"
    wait("it starts the viewer for browser tabs", connection.is_file, 30)
    require("only the person signed in, the service and Windows can read the viewer's secret",
            access(connection).keys() <= {user, win32security.ConvertSidToStringSid(service.account_sid()),
                                          "S-1-5-18", "S-1-5-32-544"})
    details = json.loads(connection.read_text())
    origin = f"http://127.0.0.1:{details['port']}"

    def ask(path, body=None, **headers):
        request = urllib.request.Request(origin + path, body and json.dumps(body).encode(),
                                         {"Content-Type": "application/json", "Origin": origin, **headers})
        if "X-PACSman-Companion" in headers:
            request.remove_header("Origin")
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read()

    require("it serves the viewer", b"browser-tab.js" in ask("/"))
    ticket = json.loads(ask("/api/browser/open", {"accession": "SYNTH001", "automatic": False, "newTab": True},
                            **{"X-PACSman-Companion": details["secret"]}))["ticket"]
    session = {"X-PACSman-Session": json.loads(ask("/api/browser/session", {"ticket": ticket}))["token"]}
    found = json.loads(ask("/dicomweb/studies?AccessionNumber=SYNTH001", **session))
    require("a tab finds the study", len(found) == 1)
    study = found[0]["0020000D"]["Value"][0]
    events = [json.loads(line) for line in ask("/api/retrieve", {"studies": [{"study": study, "patient": "DEMO001"}],
                                                                 "temporary": True}, **session).splitlines()]
    opened = next(event for event in events if "instances" in event)
    require("a tab opens it without asking the PACS for the images",
            opened["instances"] == 16 and not any("started" in event for event in events))
    items = json.loads(ask(f"/dicomweb/cache/{opened['cache']}/studies/{study}/metadata", **session))
    path = f"/dicomweb/cache/{opened['cache']}/studies/{study}/series/{items[0]['0020000E']['Value'][0]}" \
           f"/instances/{items[0]['00080018']['Value'][0]}/file"
    require("a tab gets its images", len(items) == 16 and ask(path, **session)[128:132] == b"DICM")


def access(path):
    """The accounts with access to a file, as {account SID: (rights, inherited)}."""
    dacl = win32security.GetNamedSecurityInfo(
        str(path), win32security.SE_FILE_OBJECT, win32security.DACL_SECURITY_INFORMATION).GetSecurityDescriptorDacl()
    entries = {}
    for index in range(dacl.GetAceCount()):
        (_, flags), rights, sid = dacl.GetAce(index)
        entries[win32security.ConvertSidToStringSid(sid)] = rights, bool(flags & win32security.INHERITED_ACE)
    return entries


def as_pacsman(step, *folders):
    """Run one step as PACSman does: as the person signed in, without administrator rights and without a prompt."""
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.MAXIMUM_ALLOWED)
    restricted = win32security.CreateRestrictedToken(token, 4, [], [], [])  # LUA_TOKEN
    command = subprocess.list2cmdline([sys.executable, __file__, "--step", step, *map(str, folders)])
    process, thread, _, _ = win32process.CreateProcessAsUser(
        restricted, None, command, None, None, False, 0, None, None, win32process.STARTUPINFO())
    thread.Close()
    win32event.WaitForSingleObject(process, 60000)
    require(f"PACSman can {step} without an administrator", win32process.GetExitCodeProcess(process) == 0)


def run_step(step, source, *roots):
    roots = [Path(root) for root in roots]
    if ctypes.windll.shell32.IsUserAnAdmin():
        raise SystemExit("This step has administrator rights.")
    if step == "download a study":  # Into a private folder, as tempfile makes them.
        study = roots[0] / "Patient" / "Study"
        study.parent.mkdir(parents=True)
        os.mkdir(study, 0o700)
        shutil.copytree(source, study, dirs_exist_ok=True, copy_function=shutil.copyfile)
        return
    companion_settings.share_downloads(service, DATA, step != "take the access back", roots)
    if step == "share a new download":
        study = roots[0] / "Patient" / "Later"
        os.mkdir(study, 0o700)
        (study / "image.dcm").write_bytes(b"new")
        companion_settings.share_new_study(service, study)


def check_downloads(user):
    """The browser viewer opens what PACSman downloaded, which the service can read but not change."""
    sid = win32security.ConvertSidToStringSid(service.account_sid())
    require("the service's account is known by its name alone", service.service_sid() == service.account_sid())
    base = DATA.parent.parent / "PACSman check"  # Where the person signed in may make folders.
    base.mkdir()
    first, second = base / "1" / "PACSman Studies", base / "2" / "PACSman Studies"
    summary = next(path for path in (DATA / "Studies").glob("*/*/download-summary-v1.json")
                   if json.loads(path.read_text(encoding="utf-8"))["00080050"]["Value"] == ["SYNTH001"])
    as_pacsman("download a study", summary.parent, first)
    image = next((first / "Patient" / "Study").glob("*/*.dcm"))
    before = access(image)
    require("the service cannot read downloads by itself", sid not in before)
    as_pacsman("share its downloads", "", first)
    entries = access(image)
    require("the service can read them, and nobody else gained or lost access",
            entries.pop(sid)[0] == service.READ and entries.keys() == before.keys())
    as_pacsman("share a new download", "", first)
    require("the service can read a new download", access(first / "Patient" / "Later" / "image.dcm")[sid][0] == service.READ)
    shutil.rmtree(first / "Patient" / "Later")
    # Without Companion's own copy, the study can only come from the downloads or the PACS.
    aside = DATA / "aside"
    summary.parent.rename(aside)
    check_browser_tab(user)
    aside.rename(summary.parent)
    require("the downloads are all still there", len(list(first.glob("*/*/*/*.dcm"))) == 16)
    as_pacsman("share another folder", "", second, first)
    require("both folders are shared", companion_settings.read_downloads(DATA) == (second, first)
            and access(second)[sid][0] == access(image)[sid][0] == service.READ)
    return image


def main(executable):
    user = service.user_sid_text()
    DATA.mkdir(parents=True, exist_ok=True)
    settings = {"host": "127.0.0.1", "port": 11113, "ae_title": "DEMO_PACS", "local_ae": "CACHE", "share": True,
                "auto_update": False}
    (DATA / "settings.json").write_text(json.dumps(settings))
    code = study_share.load_identity(DATA / "share.pem")
    # A study folder as Companion made it before, which only the person signed in may open.
    private = DATA / "Studies" / "Old" / "Study"
    private.parent.mkdir(parents=True, exist_ok=True)
    os.mkdir(private, 0o700)
    (private / "image.dcm").write_bytes(b"old")

    result = subprocess.run([executable, "--install-service", str(DATA), user], timeout=180)
    require("the service was installed", result.returncode == 0)
    require("it is found with its data folder", service.data_folder() == DATA)
    wait("it cached the synthetic studies", lambda: status().startswith("Idle"))
    require("all three studies can be opened from another PC", shared_studies() == 3)
    require("the pairing code is the same", study_share.load_identity(DATA / "share.pem") == code)

    sid = win32security.ConvertSidToStringSid(service.account_sid())
    require("it runs as its own account, outside every signed-in session",
            {(session, account) for _, session, account in processes()} == {(0, service.NAME)})
    token = win32security.OpenProcessToken(
        win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, processes()[0][0]), win32con.TOKEN_QUERY)
    privileges = {win32security.LookupPrivilegeName(None, luid)
                  for luid, _ in win32security.GetTokenInformation(token, win32security.TokenPrivileges)}
    require(f"it has no special privileges: {privileges}", privileges == {"SeChangeNotifyPrivilege"})
    images = [path for path in (DATA / "Studies").glob("*/*/*/*.dcm")]
    require("the person signed in can open the images it saved", len(images) == 48 and all(
        access(path).get(user, (0, False))[0] & 0x1200A9 == 0x1200A9 for path in images))
    require("the service can open the studies from before", sid in access(private / "image.dcm"))

    downloaded = check_downloads(user)
    require("the viewer has the same account", {(session, account) for _, session, account in processes()} == {(0, service.NAME)})
    if "--wait" in sys.argv:  # For a check of the browser extension.
        subprocess.run(sys.argv[sys.argv.index("--wait") + 1:], check=True, shell=True)

    manager = win32service.OpenSCManager(None, None, win32service.SC_MANAGER_CONNECT)
    handle = win32service.OpenService(manager, service.NAME, win32service.SERVICE_ALL_ACCESS)
    require("it starts with Windows", win32service.QueryServiceConfig(handle)[1] == win32service.SERVICE_AUTO_START)
    started = time.monotonic()
    win32service.ControlService(handle, win32service.SERVICE_CONTROL_STOP)
    wait("it stops", lambda: service.state() == win32service.SERVICE_STOPPED, 40)
    print(f"stopping took {time.monotonic() - started:.1f} s")
    wait("its processes are gone", lambda: not processes(), 30)
    require("nothing is shared while it is stopped", shared_studies() is None)
    require("the viewer for browser tabs stops too", not (DATA / "browser.json").exists())
    # What PACSman leaves there when a person opens a study before Companion got to it.
    stored = images[0].parent.parent
    study = json.loads((stored / "download-summary-v1.json").read_text(encoding="utf-8"))["study"]
    opened = DATA / "Studies" / ("0" * 15 + "1") / study
    for path in stored.glob("*/*.dcm"):
        (opened / path.parent.name).mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, opened / path.parent.name / path.name)
    shutil.rmtree(stored)
    service.start()
    wait("it takes over a study that PACSman opened", lambda: shared_studies() == 3 and not opened.exists())
    images = [path for path in (DATA / "Studies").glob("*/*/*/*.dcm")]
    require("the person signed in can open those images too", len(images) == 48 and all(
        access(path).get(user, (0, False))[0] & 0x1200A9 == 0x1200A9 for path in images))
    for pid, _, _ in processes():
        try:
            win32process.TerminateProcess(win32api.OpenProcess(win32con.PROCESS_TERMINATE, False, pid), 1)
        except win32api.error:
            pass  # It ended with the other one.
    wait("Windows starts it again after a crash", lambda: shared_studies() == 3, 120)
    win32service.CloseServiceHandle(handle)

    # PACSman does this when the cache folder changes.
    folder = Path(tempfile.mkdtemp()).resolve() / "PACSman Companion Studies"
    folder.mkdir()
    shutil.rmtree(private.parent)
    service.open_folder(folder, [service.account_sid(), service.user_sid()])
    settings.update(folder=str(folder), previous_folders=[str(DATA / "Studies")])
    companion_settings.write_json(DATA / "settings.json", settings)
    images = wait("it moves the studies to another folder",
                  lambda: status().startswith("Idle") and not (DATA / "Studies").exists() and [*folder.glob("*/*/*/*.dcm")])
    require("the person signed in can open the moved images", len(images) == 48 and all(
        access(path).get(user, (0, False))[0] & 0x1200A9 == 0x1200A9 for path in images))
    require("other PCs can still open them", shared_studies() == 3)

    result = subprocess.run([executable, "--remove-service", str(DATA)], timeout=180)
    require("the service was removed", result.returncode == 0 and service.data_folder() is None)
    require("its program is gone", not service.program_folder().exists())
    require("nothing is shared any more", shared_studies() is None)
    require("settings, pairing code and studies are still here",
            json.loads((DATA / "settings.json").read_text()) == settings
            and study_share.load_identity(DATA / "share.pem") == code and all(path.is_file() for path in images))
    require("its account has no access left", all(sid not in access(path) for path in (DATA, images[0])))
    require("the access to downloads lasted through every restart", access(downloaded)[sid][0] == service.READ)
    as_pacsman("take the access back", "")
    require("its account has no access to the downloads left",
            sid not in access(downloaded) and not (DATA / "downloads.json").exists())


if __name__ == "__main__":
    if sys.argv[1] == "--step":
        run_step(*sys.argv[2:])
        sys.exit()
    pacs = subprocess.Popen([sys.executable, str(ROOT / "desktop" / "mock_pacs.py")], stdout=subprocess.DEVNULL)
    try:
        main(str(Path(sys.argv[1]).resolve()))
    finally:
        pacs.terminate()
