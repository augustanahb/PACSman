"""Windows tray application for a rolling PACS study cache."""

import ctypes
from datetime import date, timedelta
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import sys
from threading import Event, Thread
import time
from uuid import uuid4

APP = "PACSman Companion"
APP_DATA = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "PACSman" / "Companion"
SETTINGS = APP_DATA / "settings.json"
STARTUP_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
COUNTS = (50, 100, 200, 500, 1000)
MIB = 1024 ** 2
DEFAULTS = {
    "count": 200, "storage": 50, "interval": 15, "speed": 0, "host": "",
    "port": 104, "ae_title": "", "local_ae": "", "listener_port": 11113,
    "retrieve": "C-GET", "model": "study",
}


def tag(item, identifier):
    return str(next(iter(item.get(identifier, {}).get("Value", [])), ""))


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
    for days in (7, 31, 90, 365, None):
        period = f"{today - timedelta(days=days):%Y%m%d}-" if days else ""
        studies = {}
        for modality in ("CT", "MR"):
            for item in gateway.query({"ModalitiesInStudy": modality, "StudyDate": period},
                                      count, server, newest=True):
                study = gateway.uid(tag(item, "0020000D"))
                studies[study] = item
        if len(studies) >= count or days is None:
            return sorted(studies, key=lambda uid: (gateway.study_order(studies[uid]), uid),
                          reverse=True)[:count], studies


def tree_bytes(directory):
    return sum(path.stat().st_size for path in directory.rglob("*") if path.is_file())


def reconcile(gateway, settings, interrupted, status):
    server = gateway.clean_server(settings)
    gateway.CONFIG = {
        "local": {"ae_title": gateway.ae_title(settings["local_ae"], "Local AE"),
                  "listener_port": settings["listener_port"]},
        "model": settings["model"], "servers": [server], "selected": server["id"],
    }
    base = gateway.COMPANION_ROOT
    if base.resolve() != base:
        raise OSError("Companion study directory redirects to another location.")
    active_root = gateway.cache_root(server)
    if active_root.resolve() != active_root:
        raise OSError("Companion staging directory redirects to another location.")
    # Only this process owns these staging directories. A prior run can be interrupted mid-transfer.
    for stage in base.glob("*/incoming-*"):
        if stage.is_dir() and stage.resolve() == stage and re.fullmatch("[a-f0-9]{16}", stage.parent.name):
            shutil.rmtree(stage)
    cached = {}
    for directory in gateway.cache_study_directories(companion=True):
        if directory.resolve() != directory:
            continue
        study, cache = gateway.stored_study_key(directory)
        if study:
            try:
                cached[directory] = (study, cache, tree_bytes(directory))
            except FileNotFoundError:
                continue
    limit = int(settings["storage"] * 1024 * MIB)
    total = sum(entry[2] for entry in cached.values())

    def delete(directory):
        nonlocal total
        if directory.resolve() != directory or not directory.is_relative_to(base):
            raise OSError("Companion cache path changed.")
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

    status("Checking for CT and MR studies")
    order, items = recent_studies(gateway, server, settings["count"])
    if interrupted():
        return
    wanted = {uid: index for index, uid in enumerate(order)}
    existing = set()
    for directory, (study, cache, _) in list(cached.items()):
        if study not in wanted or cache != active_root.name or study in existing:
            delete(directory)
        else:
            existing.add(study)
    for directory in sorted(cached, key=lambda path: wanted[cached[path][0]], reverse=True):
        if total <= limit:
            break
        existing.discard(cached[directory][0])
        delete(directory)

    rate = settings["speed"] * MIB
    next_receipt = time.monotonic()
    failures = 0
    try:
        if server["retrieve"] == "C-MOVE":
            gateway.start_listener()
        for study in order:
            if interrupted():
                return
            if study in existing:
                continue
            expected = 0
            committed = 0
            full = False
            eviction_order = sorted(
                (path for path in cached if wanted[cached[path][0]] > wanted[study]),
                key=lambda path: wanted[cached[path][0]], reverse=True,
            )

            def make_space(size):
                nonlocal full
                if size > limit:
                    full = True
                    return False
                while total + size > limit and eviction_order:
                    path = eviction_order.pop(0)
                    existing.discard(cached[path][0])
                    delete(path)
                full = total + size > limit
                return not full

            def receive(size):
                nonlocal expected, next_receipt
                # Reserve room for a Part 10 header and the viewer indexes.
                expected += size + 4096
                if full or interrupted() or not make_space(expected):
                    return False
                if rate:
                    next_receipt = max(next_receipt, time.monotonic()) + size / rate
                    while time.monotonic() < next_receipt:
                        if interrupted():
                            return False
                        time.sleep(min(.1, max(0, next_receipt - time.monotonic())))
                return True

            def before_commit(stage):
                nonlocal committed
                committed = tree_bytes(stage)
                if interrupted() or not make_space(committed):
                    raise gateway.Problem(409, "Companion cache is full or the transfer was interrupted.")

            description = " ".join(tag(items[study], "00081030").split()) or "CT/MR study"
            status(f"Downloading {description} ({wanted[study] + 1}/{len(order)})")
            try:
                gateway.retrieve_study(study, tag(items[study], "00100020"), server, lambda _: None,
                                       False, None, receive_limit=receive, before_commit=before_commit)
                if committed:
                    cached[gateway.STUDY_LOCATIONS[study, active_root.name]] = (study, active_root.name, committed)
                    total += committed
            except gateway.Problem:
                if interrupted():
                    return
                if full:
                    status(f"Idle · cache storage limit reached · {len(cached)} studies")
                    return
                failures += 1
    finally:
        gateway.stop_listener()
    detail = f" · {failures} could not be downloaded" if failures else ""
    status(f"Idle · {len(cached)} studies ready{detail}")


def run():
    import tkinter as tk
    from tkinter import messagebox, ttk

    from PIL import Image
    import pystray

    kernel = ctypes.windll.kernel32
    kernel.CreateMutexW.restype = ctypes.c_void_p
    mutex = kernel.CreateMutexW(None, False, "Local\\PACSmanCompanion")
    if not mutex or kernel.GetLastError() == 183:
        return
    APP_DATA.mkdir(parents=True, exist_ok=True)
    os.environ.update(PACSMAN_COMPANION="1", PACSMAN_DATA=str(APP_DATA),
                      PACSMAN_GATEWAY_TOKEN=uuid4().hex, PACSMAN_SESSION_CACHE="")
    import gateway

    settings = DEFAULTS.copy()
    try:
        settings.update(json.loads(SETTINGS.read_text(encoding="utf-8")))
    except (OSError, ValueError, TypeError):
        pass
    commands = Queue()
    changed = Event()
    stopping = Event()
    root = tk.Tk()
    root.withdraw()
    dialog = None
    activity = tk.StringVar(value="Stopped · PACS server not configured")

    def status(text):
        def apply_status():
            activity.set(text)
            tray.title = f"{APP}\n{text}"[:127]
        commands.put(apply_status)

    def worker():
        while not stopping.is_set():
            changed.clear()
            current = settings
            if current["host"]:
                try:
                    reconcile(gateway, current, lambda: stopping.is_set() or changed.is_set(), status)
                except (gateway.Problem, OSError, ValueError) as error:
                    status(f"Stopped · PACS sync failed · {error}")
            changed.wait(current["interval"] * 60)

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
        login = None
        if getattr(sys, "frozen", False):
            try:
                login = tk.BooleanVar(value=starts_on_login())
                ttk.Checkbutton(form, text="Start on Windows sign-in", variable=login).grid(
                    row=len(rows), columnspan=2, sticky="w", pady=(8, 0))
            except OSError as error:
                ttk.Label(form, text=f"Windows sign-in setting unavailable: {error}",
                          wraplength=390).grid(row=len(rows), columnspan=2, sticky="w")
        ttk.Label(form, textvariable=activity, wraplength=390).grid(row=len(rows) + 1, columnspan=2,
                                                                  sticky="w", pady=10)

        def save():
            nonlocal settings
            try:
                updated = {key: value.get().strip() for key, value in fields.items()}
                gateway.clean_server(updated)
                gateway.ae_title(updated["local_ae"], "Local AE")
                for key in ("port", "listener_port"):
                    updated[key] = gateway.port_number(updated[key], key)
                for key in ("interval", "count"):
                    updated[key] = int(updated[key])
                for key in ("storage", "speed"):
                    updated[key] = float(updated[key])
                if (updated["count"] not in COUNTS or not 1 <= updated["interval"] <= 1440
                        or not .1 <= updated["storage"] <= 100000 or not 0 <= updated["speed"] <= 10000):
                    raise ValueError("Use 1–1440 minutes, 0.1–100000 GiB, and 0–10000 MiB/s.")
                temporary = SETTINGS.with_suffix(".tmp")
                temporary.write_text(json.dumps(updated, indent=2), encoding="utf-8")
                if login is not None and (login.get() or starts_on_login()):
                    set_start_on_login(login.get())
                temporary.replace(SETTINGS)
            except (gateway.Problem, OSError, ValueError) as error:
                messagebox.showerror(APP, str(error), parent=dialog)
                return
            settings = updated
            changed.set()
            dialog.destroy()

        ttk.Button(form, text="Save", command=save).grid(row=len(rows) + 2, column=1, sticky="e")
        dialog.focus_force()

    def quit_app():
        stopping.set()
        changed.set()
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
            pystray.MenuItem("Check now", lambda *_: changed.set()),
            pystray.MenuItem("Quit", lambda *_: commands.put(quit_app)),
        ))
    Thread(target=tray.run, daemon=True).start()
    Thread(target=worker, daemon=True).start()
    root.after(100, process_commands)
    root.mainloop()


if __name__ == "__main__":
    run()
