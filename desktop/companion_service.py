"""Install, find and host Companion as a Windows service that works while nobody is signed in.

The service runs under its own virtual account, which has no password, no privileges and no access to anything
except its program folder, Companion's data folder and the folders that hold the cached studies.
It can also read, but not change, the studies that PACSman downloaded.
"""

import ctypes
from ctypes import wintypes
from functools import wraps
from hashlib import sha1
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from threading import Event
import time

import pywintypes
import servicemanager
import win32api
import win32event
import win32file
import win32process
import win32security
import win32service
import win32serviceutil
import winerror

NAME = "PACSmanCompanion"
DISPLAY_NAME = "PACSman Companion"
ACCOUNT = "NT SERVICE\\" + NAME
FIREWALL_RULE = "PACSmanCompanionService"
EXECUTABLE = "PACSman-Companion.exe"
MODIFY = 0x001301BF  # Read, write, run and delete, but not change permissions or ownership.
READ = 0x00120089
STATE_TIMEOUT = 60


def program_folder():
    # Not from the environment, which the person signed in can change before this runs as administrator.
    buffer = ctypes.create_unicode_buffer(wintypes.MAX_PATH)
    if ctypes.windll.shell32.SHGetFolderPathW(None, 0x26, None, 0, buffer):  # CSIDL_PROGRAM_FILES
        raise OSError("Windows did not say where programs are installed.")
    return Path(buffer.value) / DISPLAY_NAME


def open_service(access):
    """Open the service, or return None if it is not installed."""
    manager = win32service.OpenSCManager(None, None, win32service.SC_MANAGER_CONNECT)
    try:
        return win32service.OpenService(manager, NAME, access)
    except pywintypes.error as error:
        if error.winerror == winerror.ERROR_SERVICE_DOES_NOT_EXIST:
            return None
        raise
    finally:
        win32service.CloseServiceHandle(manager)


def data_folder():
    """Return the data folder that the installed service works with, or None if it is not installed."""
    service = open_service(win32service.SERVICE_QUERY_CONFIG)
    if service is None:
        return None
    try:
        command = win32service.QueryServiceConfig(service)[3]
    finally:
        win32service.CloseServiceHandle(service)
    arguments = split_command(command)
    return Path(arguments[2]) if len(arguments) == 3 and arguments[1] == "--service" else Path()


def split_command(command):
    parse = ctypes.windll.shell32.CommandLineToArgvW
    parse.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
    parse.restype = ctypes.POINTER(wintypes.LPWSTR)
    count = ctypes.c_int()
    values = parse(command, ctypes.byref(count))
    if not values:
        raise ctypes.WinError()
    try:
        return values[:count.value]
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.cast(values, ctypes.c_void_p))


def state():
    service = open_service(win32service.SERVICE_QUERY_STATUS)
    if service is None:
        return None
    try:
        return win32service.QueryServiceStatus(service)[1]
    finally:
        win32service.CloseServiceHandle(service)


def wait_for(wanted, seconds=STATE_TIMEOUT):
    deadline = time.monotonic() + seconds
    while (current := state()) != wanted:
        if time.monotonic() >= deadline:
            return False
        # Windows reports a service that failed to start as stopped.
        if wanted == win32service.SERVICE_RUNNING and current == win32service.SERVICE_STOPPED:
            return False
        time.sleep(.25)
    return True


def start(*arguments):
    service = open_service(win32service.SERVICE_START)
    if service is None:
        raise OSError("The Companion service is not installed.")
    try:
        win32service.StartService(service, arguments or None)
    except pywintypes.error as error:
        if error.winerror != winerror.ERROR_SERVICE_ALREADY_RUNNING:
            raise OSError(f"Windows could not start the Companion service: {error.strerror}") from error
    finally:
        win32service.CloseServiceHandle(service)


def start_updated(_target, *arguments):
    """Start the service after an update, and make sure that it keeps running."""
    start(*arguments)
    if wait_for(win32service.SERVICE_RUNNING):
        time.sleep(5)
        if state() == win32service.SERVICE_RUNNING:
            return
    raise OSError("The updated Companion service closed during startup.")


def account_sid():
    return win32security.LookupAccountName(None, ACCOUNT)[0]


def user_sid():
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32security.TOKEN_QUERY)
    try:
        return win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    finally:
        token.Close()


def user_sid_text():
    return win32security.ConvertSidToStringSid(user_sid())


def require_local(folder):
    """The service signs in to no other computer, and does not have the drive letters of the person signed in."""
    folder = Path(folder)
    if folder.drive.startswith("\\\\") or win32file.GetDriveType(folder.anchor) == win32file.DRIVE_REMOTE:
        raise ValueError("The Windows service needs a cache folder on a drive of this computer, not on the network.")


def windows_errors(function):
    """Raise what goes wrong as OSError, which Companion expects from work with files."""
    @wraps(function)
    def call(*arguments, **options):
        try:
            return function(*arguments, **options)
        except pywintypes.error as error:
            raise OSError(f"Windows could not change the permissions of {arguments[0]}: {error.strerror}") from error
    return call


@windows_errors
def change_access(folder, sids, mode, rights=MODIFY):
    """Change what these accounts may do in a folder and everything in it."""
    dacl = win32security.GetNamedSecurityInfo(
        str(folder), win32security.SE_FILE_OBJECT, win32security.DACL_SECURITY_INFORMATION).GetSecurityDescriptorDacl()
    if dacl is None:  # Drives without permissions, such as exFAT, are open to every account.
        return
    dacl.SetEntriesInAcl([{
        "AccessPermissions": rights, "AccessMode": mode,
        "Inheritance": win32security.CONTAINER_INHERIT_ACE | win32security.OBJECT_INHERIT_ACE,
        "Trustee": {"TrusteeForm": win32security.TRUSTEE_IS_SID, "TrusteeType": win32security.TRUSTEE_IS_UNKNOWN,
                    "Identifier": sid},
    } for sid in sids])
    win32security.SetNamedSecurityInfo(str(folder), win32security.SE_FILE_OBJECT,
                                       win32security.DACL_SECURITY_INFORMATION, None, None, dacl, None)


@windows_errors
def inherit_access(folder):
    """Give a folder made by tempfile, which only its owner may open, the permissions of the folder around it."""
    win32security.SetNamedSecurityInfo(
        str(folder), win32security.SE_FILE_OBJECT,
        win32security.DACL_SECURITY_INFORMATION | win32security.UNPROTECTED_DACL_SECURITY_INFORMATION,
        None, None, win32security.ACL(), None)


def study_folders(data):
    try:
        settings = json.loads((data / "settings.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        settings = {}
    folders = [data / "Studies", *map(Path, filter(None, [settings.get("folder"), *settings.get("previous_folders", [])]))]
    return [folder for folder in dict.fromkeys(folders) if folder.is_dir()]


def open_folder(folder, sids, mode=win32security.GRANT_ACCESS):
    change_access(folder, sids, mode)
    # Studies and unfinished downloads were made as private folders, so they do not follow the folder around them.
    for study in folder.glob("*/*/"):
        if study.resolve() == study:
            inherit_access(study)


@windows_errors
def rights_of_service(folder):
    """What the folder itself lets the service do. None without permissions, where every account may do anything."""
    dacl = win32security.GetNamedSecurityInfo(
        str(folder), win32security.SE_FILE_OBJECT, win32security.DACL_SECURITY_INFORMATION).GetSecurityDescriptorDacl()
    if dacl is None:
        return None
    entries = [dacl.GetAce(index) for index in range(dacl.GetAceCount())]
    return next((rights for (kind, flags), rights, sid in entries if sid == service_sid()
                 and kind == win32security.ACCESS_ALLOWED_ACE_TYPE and not flags & win32security.INHERITED_ACE), 0)


def service_sid():
    """The same as account_sid(), also when the service is not installed anymore. Windows derives it from the name."""
    digest = sha1(NAME.upper().encode("utf-16-le")).digest()
    return win32security.ConvertStringSidToSid("S-1-5-80-" + "-".join(map(str, struct.unpack("<5I", digest))))


def allow_reading(folder):
    if rights_of_service(folder) == 0:
        change_access(folder, [service_sid()], win32security.GRANT_ACCESS, READ)


def share_folder(folder, shared):
    """Let the service read PACSman's downloads, or not any longer. Nobody else gets or loses access."""
    for path in (folder, *folder.glob("*/*/")):
        if path != folder and path.resolve() != path:
            continue
        if shared:
            allow_reading(path)
        elif rights_of_service(path):
            change_access(path, [service_sid()], win32security.REVOKE_ACCESS)


def powershell(script, **values):
    program = Path(win32api.GetSystemDirectory()) / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    result = subprocess.run([str(program), "-NoProfile", "-NonInteractive", "-Command",
                             "$ErrorActionPreference = 'Stop'; " + script],
                            env={**os.environ, **values}, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                            errors="replace", timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise OSError(result.stderr.strip()[:500] or "Windows Firewall could not be changed.")


def allow_through_firewall(executable, previous):
    """Let other PCs reach the service on the kinds of network where they could already reach Companion."""
    powershell("""
        Remove-NetFirewallRule -Name $env:RULE -ErrorAction SilentlyContinue
        $profiles = @(Get-NetFirewallApplicationFilter -Program $env:PREVIOUS -ErrorAction SilentlyContinue |
            Get-NetFirewallRule | Where-Object { "$($_.Enabled)$($_.Direction)$($_.Action)" -eq 'TrueInboundAllow' } |
            ForEach-Object { "$($_.Profile)" -split ', ' } | Sort-Object -Unique)
        if ($profiles -contains 'Any') { $profiles = @('Any') }
        elseif (-not $profiles) { $profiles = @('Domain', 'Private') }
        New-NetFirewallRule -Name $env:RULE -DisplayName $env:TITLE -Direction Inbound -Action Allow -Protocol TCP `
            -Program $env:EXECUTABLE -Profile $profiles | Out-Null
    """, RULE=FIREWALL_RULE, TITLE=DISPLAY_NAME + " (service)", EXECUTABLE=str(executable), PREVIOUS=str(previous))


def register(executable, data):
    manager = win32service.OpenSCManager(None, None, win32service.SC_MANAGER_CREATE_SERVICE)
    try:
        service = win32service.CreateService(
            manager, NAME, DISPLAY_NAME, win32service.SERVICE_ALL_ACCESS, win32service.SERVICE_WIN32_OWN_PROCESS,
            win32service.SERVICE_AUTO_START, win32service.SERVICE_ERROR_NORMAL,
            subprocess.list2cmdline([str(executable), "--service", str(data)]), None, False, None, ACCOUNT, None)
    finally:
        win32service.CloseServiceHandle(manager)
    try:
        change = win32service.ChangeServiceConfig2
        change(service, win32service.SERVICE_CONFIG_DESCRIPTION,
               "Keeps recent CT and MR studies on this PC and shares them with PACSman, also while nobody is signed in.")
        # Starting shortly after Windows itself avoids its 30-second limit on a PC that is still busy.
        change(service, win32service.SERVICE_CONFIG_DELAYED_AUTO_START_INFO, True)
        change(service, win32service.SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO, ["SeChangeNotifyPrivilege"])
        change(service, win32service.SERVICE_CONFIG_FAILURE_ACTIONS, {
            "ResetPeriod": 86400, "RebootMsg": None, "Command": None,
            "Actions": [(win32service.SC_ACTION_RESTART, 60000)] * 3})
        change(service, win32service.SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, True)
        # The service starts itself again after an update, and PACSman can start it. Neither can change it.
        security = win32service.QueryServiceObjectSecurity(service, win32security.DACL_SECURITY_INFORMATION)
        dacl = security.GetSecurityDescriptorDacl()
        for sid in (account_sid(), win32security.CreateWellKnownSid(win32security.WinInteractiveSid)):
            dacl.AddAccessAllowedAce(win32security.ACL_REVISION,
                                     win32service.SERVICE_START | win32service.SERVICE_QUERY_STATUS, sid)
        security.SetSecurityDescriptorDacl(True, dacl, False)
        win32service.SetServiceObjectSecurity(service, win32security.DACL_SECURITY_INFORMATION, security)
    finally:
        win32service.CloseServiceHandle(service)


def install(data, user):
    """Runs as administrator."""
    data = Path(data)
    if (not data.is_absolute() or data.parts[-2:] != ("PACSman", "Companion") or not data.is_dir()
            or data.resolve() != data):
        raise ValueError("Companion's data folder is not where it should be.")
    user = win32security.ConvertStringSidToSid(user)
    if data_folder() is not None:
        raise ValueError("The Companion service is already installed on this PC.")
    folders = study_folders(data)
    for folder in (data, *folders):
        require_local(folder)
    source = Path(sys.executable).resolve()
    program = program_folder()
    executable = program / EXECUTABLE
    try:
        program.mkdir(exist_ok=True)
        shutil.copyfile(source, executable)
        register(executable, data)
        service = account_sid()
        change_access(program, [service], win32security.GRANT_ACCESS)
        for folder in (data, *folders):
            open_folder(folder, [service, user])
        problem = None
        try:
            allow_through_firewall(executable, source)
        except (OSError, subprocess.SubprocessError) as error:
            problem = (f"The service works, but Windows Firewall could not be set up. Other PCs may not reach it "
                       f"until {executable} is allowed there.\n\n{error}")
        start()
        if not wait_for(win32service.SERVICE_RUNNING):
            raise OSError("Windows could not start the Companion service.")
        return problem
    except Exception:
        try:
            remove(data)
        except (OSError, ValueError, pywintypes.error):
            pass  # The first error says what is wrong.
        raise


def remove(data):
    """Runs as administrator. The settings, pairing code and studies stay."""
    data = Path(data)
    if data_folder() not in (None, data):
        raise ValueError("Another Windows account on this PC runs the Companion service.")
    service = open_service(win32service.SERVICE_STOP | win32service.SERVICE_QUERY_STATUS | 0x00010000)  # DELETE
    if service is not None:
        try:
            sid = account_sid()
            if win32service.QueryServiceStatus(service)[1] != win32service.SERVICE_STOPPED:
                try:
                    win32service.ControlService(service, win32service.SERVICE_CONTROL_STOP)
                except pywintypes.error as error:
                    if error.winerror != winerror.ERROR_SERVICE_NOT_ACTIVE:
                        raise
                if not wait_for(win32service.SERVICE_STOPPED):
                    raise OSError("The Companion service did not stop.")
            win32service.DeleteService(service)
        finally:
            win32service.CloseServiceHandle(service)
        for folder in (data, *study_folders(data)):
            open_folder(folder, [sid], win32security.REVOKE_ACCESS)
    try:
        powershell("Remove-NetFirewallRule -Name $env:RULE -ErrorAction SilentlyContinue", RULE=FIREWALL_RULE)
    except (OSError, subprocess.SubprocessError):
        pass  # The rule only names a program that is about to be gone.
    program = program_folder()
    for _ in range(40):  # The stopped program can take a moment to let go of its file.
        shutil.rmtree(program, ignore_errors=True)
        if not program.exists():
            return
        time.sleep(.25)


def run_as_administrator(*arguments):
    """Ask Windows for approval, run this program with the arguments, and tell whether it succeeded."""
    class ExecuteInfo(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("fMask", wintypes.ULONG), ("hwnd", wintypes.HWND),
                    ("lpVerb", wintypes.LPCWSTR), ("lpFile", wintypes.LPCWSTR), ("lpParameters", wintypes.LPCWSTR),
                    ("lpDirectory", wintypes.LPCWSTR), ("nShow", ctypes.c_int), ("hInstApp", wintypes.HINSTANCE),
                    ("lpIDList", ctypes.c_void_p), ("lpClass", wintypes.LPCWSTR), ("hkeyClass", wintypes.HKEY),
                    ("dwHotKey", wintypes.DWORD), ("hIcon", wintypes.HANDLE), ("hProcess", wintypes.HANDLE)]

    info = ExecuteInfo(cbSize=ctypes.sizeof(ExecuteInfo), fMask=0x00000440,  # Keep the process handle, no error window.
                       lpVerb="runas", lpFile=sys.executable, lpParameters=subprocess.list2cmdline(map(str, arguments)),
                       lpDirectory=win32api.GetSystemDirectory(), nShow=1)
    execute = ctypes.WinDLL("shell32", use_last_error=True).ShellExecuteExW
    execute.argtypes = [ctypes.POINTER(ExecuteInfo)]
    # Without this the new process would take itself for a part of this one.
    os.environ["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    try:
        if not execute(ctypes.byref(info)):
            error = ctypes.get_last_error()
            raise OSError("Windows did not get administrator approval." if error == winerror.ERROR_CANCELLED
                          else ctypes.FormatError(error))
    finally:
        del os.environ["PYINSTALLER_RESET_ENVIRONMENT"]
    try:
        win32event.WaitForSingleObject(info.hProcess, win32event.INFINITE)
        return win32process.GetExitCodeProcess(info.hProcess) == 0
    finally:
        win32api.CloseHandle(info.hProcess)


def administer(action, *arguments):
    """The part that runs as administrator. It shows its own errors, and the exit code tells the program that asked."""
    try:
        problem = {"--install-service": install, "--remove-service": remove}[action](*arguments)
    except Exception as error:
        win32api.MessageBox(0, f"The Companion service could not be changed.\n\n{error}", DISPLAY_NAME, 0x10)
        return 1
    if problem:
        win32api.MessageBox(0, problem, DISPLAY_NAME, 0x30)
    return 0


def host(run):
    """Called in the process that Windows starts for the service. run(stopping, arguments) does the work."""
    class Service(win32serviceutil.ServiceFramework):
        _svc_name_ = NAME
        _svc_display_name_ = DISPLAY_NAME

        def __init__(self, arguments):
            super().__init__(arguments)
            self.arguments = list(arguments)[1:]
            self.stopping = Event()

        def SvcStop(self):
            self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING, waitHint=30000)
            self.stopping.set()

        SvcShutdown = SvcStop

        def SvcDoRun(self):
            run(self.stopping, self.arguments)

    servicemanager.Initialize(NAME, None)
    servicemanager.PrepareToHostSingle(Service)
    servicemanager.StartServiceCtrlDispatcher()
