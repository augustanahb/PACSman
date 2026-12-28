"""Signed in-place updates for the Windows Companion executable."""

import ctypes
from ctypes import wintypes
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory, mkdtemp
import time
from urllib.request import Request, urlopen

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

VERSION = "0.2.47"
REPOSITORY = "augustanahb/PACSman"
PRODUCT = "PACSman-Companion"
PUBLIC_KEY = bytes.fromhex("85803375868f247c7af4ad94e1a9bf9973f8a22e48fdda58a259f4a0d1642446")
MAX_EXE = 512 * 1024 * 1024


def fetch(url):
    request = Request(url, headers={"User-Agent": f"{PRODUCT}/{VERSION}"})
    return urlopen(request, timeout=30)


def read_asset(url, limit):
    with fetch(url) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Unexpected update response size.")
    return data


def manifest(data, signature):
    try:
        Ed25519PublicKey.from_public_bytes(PUBLIC_KEY).verify(signature, data)
    except InvalidSignature:
        raise ValueError("The Companion update signature is invalid.") from None
    details = json.loads(data)
    if (details.get("product") != PRODUCT or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", details.get("version", ""))
            or type(details.get("size")) is not int or not 1 <= details["size"] <= MAX_EXE
            or not re.fullmatch(r"[0-9a-f]{64}", details.get("sha256", ""))):
        raise ValueError("The Companion update manifest is invalid.")
    return details


def verify_file(executable, details):
    with executable.open("rb") as stream:
        if (stream.read(2) != b"MZ" or executable.stat().st_size != details["size"]):
            raise ValueError("The Companion update is incomplete.")
        stream.seek(0)
        if file_digest(stream, "sha256").hexdigest() != details["sha256"]:
            raise ValueError("The Companion update did not match its signed checksum.")


def prepare_update(root, target, status):
    releases = json.loads(read_asset(f"https://api.github.com/repos/{REPOSITORY}/releases?per_page=100", 16 * 1024 * 1024))
    tags = []
    for release in releases:
        match = re.fullmatch(r"companion-v([0-9]+)\.([0-9]+)\.([0-9]+)", release.get("tag_name", ""))
        assets = {asset["name"] for asset in release.get("assets", [])}
        if (match and not release["draft"] and not release["prerelease"]
                and {f"{PRODUCT}.{extension}" for extension in ("exe", "json", "sig")} <= assets):
            tags.append((tuple(map(int, match.groups())), release["tag_name"]))
    if not tags or max(tags)[0] <= tuple(map(int, VERSION.split("."))):
        return None
    _, tag = max(tags)
    url = f"https://github.com/{REPOSITORY}/releases/download/{tag}/{PRODUCT}"
    data, signature = read_asset(url + ".json", 4096), read_asset(url + ".sig", 64)
    details = manifest(data, signature)
    if "companion-v" + details["version"] != tag:
        raise ValueError("The signed Companion version did not match the release.")

    # Verify write access to the portable app's folder before asking it to close.
    with TemporaryDirectory(prefix="companion-probe-", dir=target.parent):
        pass
    root.mkdir(parents=True, exist_ok=True)
    # A PC that was turned off during an earlier update leaves its download behind.
    for leftover in root.glob("update-*"):
        if leftover.resolve() == leftover:
            shutil.rmtree(leftover, ignore_errors=True)
    stage = Path(mkdtemp(prefix="update-", dir=root))
    try:
        status(f"Downloading Companion update {details['version']}")
        (stage / "manifest.json").write_bytes(data)
        (stage / "manifest.sig").write_bytes(signature)
        executable = stage / "update.exe"
        remaining = details["size"]
        with fetch(url + ".exe") as response, executable.open("wb") as output:
            while remaining and (block := response.read(min(remaining, 1024 * 1024))):
                output.write(block)
                remaining -= len(block)
            if remaining or response.read(1):
                raise ValueError("The Companion update download was incomplete.")
        verify_file(executable, details)
        return stage
    except Exception:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def spawn(executable, *arguments):
    return subprocess.Popen([str(executable), *map(str, arguments)], cwd=executable.parent,
                            env={**os.environ, "PYINSTALLER_RESET_ENVIRONMENT": "1"},
                            creationflags=subprocess.CREATE_NO_WINDOW)


def start_install(stage, target, *options):
    # The one-file bootloader parent releases the executable after its Python child exits.
    spawn(stage / "update.exe", "--apply-companion-update", target, os.getppid(), *options)


def start_tray(target, *arguments):
    process = spawn(target, *arguments)
    try:
        code = process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        return
    raise OSError(f"Updated Companion closed during startup ({code}).")


def replace_program(replacement, target):
    for attempt in range(20):
        try:
            replacement.replace(target)
            return
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(.25)


def wait_for_exit(pid):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x00100000, False, pid)
    if not handle:
        if ctypes.get_last_error() == 87:  # The process already exited.
            return
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if kernel.WaitForSingleObject(handle, 60000) != 0:
            raise OSError("The previous Companion process did not exit.")
    finally:
        kernel.CloseHandle(handle)


def install(target, parent_pid, start):
    executable = Path(sys.executable).resolve()
    stage = executable.parent
    cleanup = ("--cleanup-companion-update", stage.name)
    wait_for_exit(parent_pid)
    details = manifest((stage / "manifest.json").read_bytes(), (stage / "manifest.sig").read_bytes())
    if details["version"] != VERSION:
        raise ValueError("The Companion update executable has the wrong version.")
    verify_file(executable, details)
    with TemporaryDirectory(prefix="companion-replace-", dir=target.parent) as folder:
        replacement, backup = Path(folder) / "replacement.exe", Path(folder) / "backup.exe"
        shutil.copyfile(executable, replacement)
        shutil.copyfile(target, backup)
        replace_program(replacement, target)
        try:
            start(target, *cleanup)
        except OSError:
            replace_program(backup, target)
            raise


def apply_update(target, parent_pid, start=start_tray):
    try:
        install(target, parent_pid, start)
    except (OSError, ValueError) as error:
        try:
            start(target, "--cleanup-companion-update", Path(sys.executable).parent.name,
                  "--companion-update-error", str(error)[:300])
        except OSError:
            if start is start_tray:  # Nobody can see a message from the service.
                ctypes.windll.user32.MessageBoxW(None, f"Companion could not update. {error}", PRODUCT, 0x10)


def clean_stage(root, name):
    if re.fullmatch(r"update-[a-z0-9_]{8}", name):
        stage = root / name
        if stage.resolve() == stage:
            for _ in range(20):
                if not stage.exists():
                    return
                shutil.rmtree(stage, ignore_errors=True)
                time.sleep(.5)
