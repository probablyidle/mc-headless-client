import ctypes
import msvcrt
from ctypes import wintypes
import datetime
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import tempfile
import uuid
import tkinter as tk
from tkinter import messagebox, ttk
import webbrowser

BASE = Path(__file__).resolve().parent
PYTHON = str(Path(sys.executable).with_name("python.exe")) if sys.executable.lower().endswith("pythonw.exe") else sys.executable
HIDE_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
BG, PANEL, INPUT = "#171719", "#27272a", "#101011"
FG, MUTED, ACCENT, GREEN = "#eeeeef", "#a2a2a6", "#d9d9dc", "#f0f0f2"
BORDER, DARK_HOVER, LIGHT_HOVER = "#414144", "#37373b", "#f5f5f5"
MAX_LINES = 1800
MAX_EVENT_LINE = 65536
MAX_QUEUED_EVENTS = 512
APP_ID = "probablyidle.MCHeadlessClient"
ICON_PATH = BASE / "BedrockLite.ico"

def node_executable():
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        folder = Path(directory.strip('"'))
        if not folder.is_absolute():
            continue
        candidate = folder / "node.exe"
        try:
            resolved = candidate.resolve(strict=True)
            if resolved.is_relative_to(BASE) or not resolved.is_file():
                continue
            return str(resolved)
        except OSError:
            continue
    raise OSError("Node.js executable not found on PATH")


def child_environment():
    env = dict(os.environ)
    for name in list(env):
        if name.upper() in {"NODE_OPTIONS", "NODE_PATH", "NODE_DEBUG", "NODE_DEBUG_NATIVE",
                            "DEBUG", "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP"}:
            env.pop(name, None)
    env["BEDROCK_LITE_PYTHON"] = PYTHON
    return env


def set_app_identity():
    """Call before Tk creates any windows, so Windows groups us separately."""
    if sys.platform == "win32":
        setter = ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID
        setter.argtypes = [wintypes.LPCWSTR]
        setter.restype = ctypes.c_long
        return setter(APP_ID) == 0
    return False

def set_taskbar_icon(root):
    """Set both native icon sizes on Tk's outer Windows top-level window."""
    if sys.platform != "win32" or not ICON_PATH.is_file():
        return False
    user32 = ctypes.windll.user32
    user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetAncestor.restype = wintypes.HWND
    user32.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT,
                                 ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user32.LoadImageW.restype = wintypes.HANDLE
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SendMessageW.restype = wintypes.LPARAM
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int
    root.update_idletasks()
    hwnd = user32.GetAncestor(root.winfo_id(), 2)
    if not hwnd:
        return False
    # WM_SETICON with ICON_SMALL and ICON_BIG. Keep the icon handles
    # allocated for the lifetime of this process.
    if getattr(root, "_native_icon_handles", None):
        return True
    handles = []
    for kind, metric in [(0, 49), (1, 11)]:
        handle = user32.LoadImageW(None, str(ICON_PATH), 1,
                                   user32.GetSystemMetrics(metric),
                                   user32.GetSystemMetrics(metric + 1), 0x10)
        if handle:
            user32.SendMessageW(hwnd, 0x80, kind, handle)
            handles.append(handle)
    root._native_icon_handles = handles
    return len(handles) == 2 and all(user32.SendMessageW(hwnd, 0x7F, kind, 0) for kind in (0, 1))

def valid_profile(name):
    return bool(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", name)
                and not re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", name))


def read_account_json(path):
    try:
        with path.open("rb") as source:
            result = json.loads(source.read(4096))
        return result if isinstance(result, dict) else {}
    except (OSError, ValueError):
        return {}


def write_account_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         delete=False) as target:
            tmp = Path(target.name)
            json.dump(data, target)
        os.replace(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def saved_accounts(folder):
    accounts = {}
    try:
        for item in folder.iterdir():
            if not item.is_dir() or not valid_profile(item.name):
                continue
            if not any(re.fullmatch(r"[0-9a-f]{64}\.dpapi", f.name)
                       and f.is_file() for f in (item / "auth-v1").glob("*.dpapi")):
                continue
            player = read_account_json(item / "account.json").get("player")
            if isinstance(player, str):
                player = "".join(c for c in player if c.isprintable()).strip()[:64]
            if (item / "pending.json").exists() and not player:
                continue
            accounts[item.name] = player if isinstance(player, str) and player else ""
    except OSError:
        pass
    return accounts


class App:
    def __init__(self, root, profiles_root=None):
        self.root = root
        self.child = None
        self.events = queue.Queue(maxsize=MAX_QUEUED_EVENTS)
        self.serial = 0
        self.online = False
        self.started = None
        self.auth_code = None
        self.state = tk.StringVar(value="Disconnected")
        self.server = tk.StringVar(value="")
        self.edition = tk.StringVar(value="Bedrock")
        self.profile = tk.StringVar()
        self.account_choice = tk.StringVar()
        self.profiles_root = profiles_root or Path(os.environ["LOCALAPPDATA"]) / "MCHeadlessClient" / "profiles"
        last_edition = read_account_json(self.profiles_root / "last-edition.json").get("edition")
        if last_edition in ("Bedrock", "Java"):
            self.edition.set(last_edition)
        self.auth_only = False
        self.auth_success = False
        self.duplicate_profile = None
        self.account_ids = []
        self.active_profile = None
        self.session_lock = None
        self.port = tk.StringVar(value="19132")
        self.message = tk.StringVar()
        self.account = tk.StringVar(value="")
        root.title("MC Headless Client")
        try:
            root.iconbitmap(default=str(ICON_PATH))
        except tk.TclError:
            pass
        root.geometry("740x520")
        root.minsize(650, 450)
        root.configure(bg=BG)
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.option_add("*Font", ("Segoe UI", 10))

        frame = tk.Frame(root, bg=BG, padx=18, pady=15)
        frame.pack(fill="both", expand=True)
        header = tk.Frame(frame, bg=BG)
        header.pack(fill="x", pady=(0, 10))
        tk.Label(header, text="MC Headless Client", fg=FG, bg=BG, font=("Segoe UI Semibold", 19)).pack(side="left")
        self.status_label = tk.Label(header, textvariable=self.state, fg=MUTED, bg=BG, font=("Segoe UI", 10))
        self.status_label.pack(side="right", padx=(12, 0))
        tk.Label(header, textvariable=self.account, fg=ACCENT, bg=BG).pack(side="right")

        tk.Frame(frame, bg=BORDER, height=1).pack(fill="x", pady=(0, 12))
        sessionbar = tk.Frame(frame, bg=BG)
        sessionbar.pack(fill="x", pady=(0, 10))
        tk.Label(sessionbar, text="Edition", bg=BG, fg=MUTED).pack(side="left")
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure("Headless.TCombobox", fieldbackground=PANEL, background=PANEL,
                        foreground=FG, arrowcolor=FG, bordercolor=BORDER, padding=4)
        style.map("Headless.TCombobox",
                  fieldbackground=[("readonly", PANEL), ("disabled", BG)],
                  foreground=[("disabled", MUTED), ("readonly", FG)],
                  selectbackground=[("readonly", PANEL)], selectforeground=[("readonly", FG)])
        self.edition_menu = ttk.Combobox(sessionbar, textvariable=self.edition,
                                         values=("Bedrock", "Java"), state="readonly",
                                         width=10, style="Headless.TCombobox")
        self.edition_menu.bind("<<ComboboxSelected>>", self.change_edition)
        self.edition_menu.pack(side="left", padx=(6, 12))
        tk.Label(sessionbar, text="Account", bg=BG, fg=MUTED).pack(side="left")
        self.account_menu = ttk.Combobox(sessionbar, textvariable=self.account_choice,
                                        state="readonly", width=24, style="Headless.TCombobox",
                                        postcommand=self.refresh_accounts)
        self.account_menu.bind("<<ComboboxSelected>>", self.choose_account)
        self.account_menu.pack(side="left", padx=6, fill="x", expand=True)
        self.add_btn = self.button(sessionbar, "Add account", self.add_account)
        self.add_btn.pack(side="right")
        controls = tk.Frame(frame, bg=BG)
        controls.pack(fill="x", pady=(0, 11))
        tk.Label(controls, text="Server", bg=BG, fg=MUTED).pack(side="left", padx=(0, 7))
        self.host_entry = self.entry(controls, self.server)
        self.host_entry.pack(side="left", fill="x", expand=True, ipady=6)
        self.port_entry = self.entry(controls, self.port, width=7)
        self.port_entry.pack(side="left", padx=8, ipady=6)
        self.connect_btn = self.button(controls, "Connect", self.connect, primary=True)
        self.connect_btn.pack(side="left")
        self.disconnect_btn = self.button(controls, "Disconnect", self.disconnect)
        self.disconnect_btn.pack(side="left", padx=(7, 0))

        self.auth = tk.Frame(frame, bg=PANEL, padx=10, pady=9)
        self.auth_text = tk.Label(self.auth, bg=PANEL, fg=FG, text="", anchor="w")
        self.auth_text.pack(side="left", fill="x", expand=True)
        self.button(self.auth, "Copy code", self.copy_code).pack(side="right", padx=(6, 0))
        self.button(self.auth, "Microsoft sign-in", self.open_login, primary=True).pack(side="right")

        feed = tk.Frame(frame, bg=INPUT, highlightthickness=1, highlightbackground=BORDER)
        feed.pack(fill="both", expand=True)
        self.log = tk.Text(feed, bg=INPUT, fg=FG, selectbackground="#45454b", selectforeground=FG,
                           insertbackground=FG, font=("Consolas", 10), relief="flat", wrap="word", height=8, width=45,
                           padx=9, pady=9, state="disabled", borderwidth=0)
        scrollbar = tk.Scrollbar(feed, command=self.log.yview)
        self.log.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        self.log.pack(side="left", fill="both", expand=True)
        self.log.tag_configure("system", foreground=MUTED)
        self.log.tag_configure("error", foreground="#e4e4e7", underline=True)
        self.log.tag_configure("time", foreground="#77777c")

        commandbar = tk.Frame(frame, bg=BG)
        commandbar.pack(fill="x", pady=(10, 8))
        tk.Label(commandbar, text="Chat / command", bg=BG, fg=MUTED).pack(side="left", padx=(0, 8))
        self.input = self.entry(commandbar, self.message)
        self.input.pack(side="left", fill="x", expand=True, ipady=7)
        self.input.bind("<Return>", self.send)
        self.send_btn = self.button(commandbar, "Send", self.send, primary=True)
        self.send_btn.pack(side="left", padx=(8, 0))

        footer = tk.Frame(frame, bg=BG)
        footer.pack(fill="x")
        self.duration = tk.Label(footer, text="", fg=MUTED, bg=BG)
        self.duration.pack(side="left")
        self.button(footer, "Clear chat", self.clear_chat).pack(side="right")
        self.signout = self.button(footer, "Remove account", self.forget_login)
        self.signout.pack(side="right", padx=(0, 8))
        # Reserve space for the input and controls before the expandable chat log.
        feed.pack_forget()
        commandbar.pack_forget()
        footer.pack_forget()
        footer.pack(side="bottom", fill="x")
        commandbar.pack(side="bottom", fill="x", pady=(10, 8))
        feed.pack(fill="both", expand=True)
        self.restore_server()
        self.refresh_accounts()
        self.update_controls()
        root.after(40, self.drain)
        root.after(1000, self.clock)

    def entry(self, parent, var, width=20):
        return tk.Entry(parent, textvariable=var, width=width, bg=INPUT, fg=FG,
                        insertbackground=FG, disabledbackground=PANEL, disabledforeground=MUTED,
                        relief="flat", highlightbackground=BORDER, highlightcolor=ACCENT,
                        highlightthickness=1, borderwidth=6)

    def button(self, parent, label, command, primary=False):
        return tk.Button(parent, text=label, command=command, bg=ACCENT if primary else PANEL,
                         fg=BG if primary else FG, activebackground=LIGHT_HOVER if primary else DARK_HOVER,
                         activeforeground=BG if primary else FG, disabledforeground="#8a8a8e",
                         relief="flat", borderwidth=0, padx=11, pady=7, cursor="hand2")

    def account_folder(self):
        return self.profiles_root / self.edition.get().lower()

    def remember_account(self, profile):
        try:
            write_account_json(self.account_folder() / "last-account.json", {"profile": profile})
        except OSError:
            pass

    def refresh_accounts(self, preferred=None, restore=False):
        accounts = saved_accounts(self.account_folder())
        ids = sorted(accounts, key=lambda profile: (accounts[profile].casefold(), profile))
        selected = preferred or (None if restore else self.profile.get())
        if selected not in accounts:
            last = read_account_json(self.account_folder() / "last-account.json").get("profile")
            selected = last if isinstance(last, str) and last in accounts else next(iter(ids), "")
        labels = []
        unknown = 0
        for profile in ids:
            name = accounts[profile]
            if not name:
                unknown += 1
                label = "Saved account" + (" " + str(unknown) if unknown > 1 else "")
            elif sum(value.casefold() == name.casefold() for value in accounts.values()) > 1:
                label = name + " (" + str(ids.index(profile) + 1) + ")"
            else:
                label = name
            labels.append(label)
        self.account_ids = ids
        self.account_menu.configure(values=labels)
        self.profile.set(selected)
        if selected in ids:
            self.account_menu.current(ids.index(selected))
        else:
            self.account_choice.set("No accounts")
        self.update_controls()

    def choose_account(self, _event=None):
        index = self.account_menu.current()
        if 0 <= index < len(self.account_ids):
            profile = self.account_ids[index]
            self.refresh_accounts(preferred=profile)
            self.remember_account(profile)

    def add_account(self):
        if self.child is not None:
            return
        self.profile.set(uuid.uuid4().hex)
        self.launch_backend(auth_only=True)

    def account_identity(self, value):
        if not isinstance(value, str):
            return ""
        if self.edition.get() == "Java":
            value = value.replace("-", "").lower()
            return value if re.fullmatch(r"[0-9a-f]{32}", value) else ""
        return value if re.fullmatch(r"[1-9][0-9]{0,19}", value) else ""

    def existing_account(self, player, player_id):
        if not isinstance(player, str) or not player.strip():
            return None
        identity = self.account_identity(player_id)
        for profile, name in saved_accounts(self.account_folder()).items():
            if profile == self.active_profile:
                continue
            metadata = read_account_json(self.account_folder() / profile / "account.json")
            other_id = self.account_identity(metadata.get("player_id"))
            if identity and other_id:
                if identity == other_id:
                    return profile
            elif name and name.casefold() == player.strip().casefold():
                # Existing versions saved the username but not the stable ID.
                return profile
        return None

    def save_player(self, player, player_id=None):
        if not self.active_profile or not isinstance(player, str):
            return
        player = "".join(c for c in player if c.isprintable()).strip()[:64]
        if not player:
            return
        folder = self.account_folder()
        try:
            metadata_path = folder / self.active_profile / "account.json"
            metadata = read_account_json(metadata_path)
            metadata["player"] = player
            identity = self.account_identity(player_id)
            if identity:
                metadata["player_id"] = identity
            write_account_json(metadata_path, metadata)
            self.remember_account(self.active_profile)
            (folder / self.active_profile / "pending.json").unlink(missing_ok=True)
        except OSError:
            return False
        self.refresh_accounts(preferred=self.active_profile)
        return self.active_profile in self.account_ids

    def restore_server(self):
        data = read_account_json(self.account_folder() / "last-server.json")
        host, port = data.get("host"), data.get("port")
        java = self.edition.get() == "Java"
        valid_host = isinstance(host, str) and re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?", host)
        valid_port = (java and port is None) or (type(port) is int and 1 <= port <= 65535)
        self.server.set(host if valid_host and valid_port else "")
        self.port.set(("" if port is None else str(port)) if valid_host and valid_port else ("" if java else "19132"))

    def remember_server(self, host, port):
        try:
            write_account_json(self.account_folder() / "last-server.json", {"host": host, "port": port})
            write_account_json(self.profiles_root / "last-edition.json", {"edition": self.edition.get()})
        except OSError:
            # A failed preference write must not interrupt the connection.
            pass

    def change_edition(self, _value=None):
        self.restore_server()
        self.refresh_accounts(restore=True)
        self.update_controls()

    def session_environment(self):
        name = self.profile.get().strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", name) or re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", name):
            raise ValueError("Invalid saved account.")
        if self.edition.get() not in ("Java", "Bedrock"):
            raise ValueError("Invalid edition.")
        env = child_environment()
        env.update(MC_HEADLESS_PROFILE=name, MC_HEADLESS_EDITION=self.edition.get().lower())
        return env

    def acquire_profile(self, env):
        folder = Path(env["LOCALAPPDATA"]) / "MCHeadlessClient" / "profiles" / env["MC_HEADLESS_EDITION"] / env["MC_HEADLESS_PROFILE"]
        folder.mkdir(parents=True, exist_ok=True)
        handle = (folder / "session.lock").open("a+b")
        try:
            if handle.seek(0, 2) == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            handle.close()
            raise ValueError("This account is already in use in another session.")
        self.session_lock = handle

    def release_profile(self):
        if self.session_lock is not None:
            self.session_lock.close()
            self.session_lock = None

    def update_controls(self):
        busy = self.child is not None
        self.connect_btn.configure(state="normal" if not busy and self.profile.get() in self.account_ids else "disabled")
        self.add_btn.configure(state="disabled" if busy else "normal")
        self.disconnect_btn.configure(text="Cancel" if self.auth_only else "Disconnect", state="normal" if busy else "disabled")
        self.host_entry.configure(state="disabled" if busy else "normal")
        self.port_entry.configure(state="disabled" if busy else "normal")
        self.signout.configure(state="normal" if not busy and self.profile.get() in self.account_ids else "disabled")
        self.edition_menu.configure(state="disabled" if busy else "readonly")
        self.account_menu.configure(state="disabled" if busy else "readonly")
        self.input.configure(state="normal" if self.online else "disabled")
        self.send_btn.configure(state="normal" if self.online else "disabled")
        self.status_label.configure(fg=GREEN if self.online else MUTED, font=("Segoe UI Semibold" if self.online else "Segoe UI", 10))

    def append(self, text, kind="chat"):
        at_end = self.log.yview()[1] > .98
        self.log.configure(state="normal")
        self.log.insert("end", f"{datetime.datetime.now():%H:%M:%S}  ", "time")
        self.log.insert("end", f"{str(text)[:4000]}\n", kind)
        lines = int(self.log.index("end-1c").split(".")[0])
        if lines > MAX_LINES:
            self.log.delete("1.0", f"{lines - MAX_LINES + 1}.0")
        self.log.configure(state="disabled")
        if at_end:
            self.log.see("end")

    def clear_chat(self):
        self.log.configure(state="normal")
        self.log.delete("1.0", "end")
        self.log.configure(state="disabled")

    def connect(self):
        if self.child is not None:
            return
        if self.profile.get() not in self.account_ids:
            return
        java = self.edition.get() == "Java"
        try:
            raw_port = self.port.get().strip()
            port = None if java and not raw_port else int(raw_port)
            if port is not None and not 1 <= port <= 65535:
                raise ValueError("Enter a valid server port.")
            host = self.server.get().strip()
            if not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?", host):
                raise ValueError("Enter a hostname or IPv4 address.")
        except ValueError as err:
            self.append(str(err), "error")
            return
        self.launch_backend(auth_only=False, host=host, port=port)

    def launch_backend(self, auth_only, host=None, port=None):
        java = self.edition.get() == "Java"
        self.auth_only = auth_only
        self.auth_success = False
        self.duplicate_profile = None
        try:
            env = self.session_environment()
            backend = BASE / "java" if java else BASE
            dependency = "mineflayer" if java else "bedrock-protocol"
            if not (backend / "node_modules" / dependency / "package.json").is_file() or not (backend / "node_modules" / ".mc-headless-ready").is_file():
                raise ValueError("Edition not installed or checked. Run Install.cmd first.")
            self.acquire_profile(env)
            if auth_only:
                write_account_json(self.account_folder() / env["MC_HEADLESS_PROFILE"] / "pending.json", {"pending": True})
            args = [node_executable(), str(backend / "client.js")]
            if auth_only:
                args.append("--sign-in")
            proc = subprocess.Popen(args, cwd=backend,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    encoding="utf-8", errors="replace", text=True, bufsize=1,
                                    env=env, creationflags=HIDE_WINDOW)
        except (OSError, ValueError) as err:
            self.release_profile()
            self.append(str(err) if isinstance(err, ValueError) else "Could not start the session.", "error")
            self.auth_only = False
            self.refresh_accounts(restore=True)
            return
        self.child = proc
        self.active_profile = env["MC_HEADLESS_PROFILE"]
        self.serial += 1
        serial = self.serial
        self.state.set("Signing in" if auth_only else "Checking server")
        self.update_controls()
        threading.Thread(target=self.read_events, args=(proc, serial), daemon=True).start()
        if not auth_only:
            self.remember_server(host, port)
            self.write({"type": "connect", "host": host, "port": port})

    def read_events(self, proc, serial):
        try:
            while True:
                line = proc.stdout.readline(MAX_EVENT_LINE + 1)
                if not line:
                    break
                if len(line) > MAX_EVENT_LINE:
                    proc.terminate()
                    break
                try:
                    event = json.loads(line)
                    if not isinstance(event, dict):
                        continue
                    if event.get("type") in ("chat", "log"):
                        if self.events.qsize() < MAX_QUEUED_EVENTS - 32:
                            self.events.put_nowait((serial, event))
                    else:
                        self.events.put((serial, event), timeout=1)
                except (ValueError, queue.Full):
                    continue
        finally:
            proc.wait()
            self.events.put((serial, {"type": "exit"}))

    def write(self, event):
        if self.child is None:
            return
        try:
            self.child.stdin.write(json.dumps(event) + "\n")
            self.child.stdin.flush()
        except (OSError, ValueError):
            self.append("Connection process has stopped.", "error")

    def send(self, _event=None):
        text = self.message.get().strip()
        if self.online and text:
            if len(text) > (256 if self.edition.get() == "Java" else 512):
                self.append("Message exceeds the edition’s chat limit.", "error")
                return
            self.write({"type": "send", "text": text})
            self.message.set("")

    def hide_auth(self):
        self.auth_code = None
        self.auth_text.configure(text="")
        self.auth.pack_forget()

    def show_auth(self, code):
        self.auth_code = code
        self.auth_text.configure(text=f"Sign in with code: {code}")
        if not self.auth.winfo_ismapped():
            self.auth.pack(fill="x", pady=(0, 10), before=self.log.master)

    def copy_code(self):
        if self.auth_code:
            self.root.clipboard_clear()
            self.root.clipboard_append(self.auth_code)

    def open_login(self):
        if self.auth_code:
            webbrowser.open("https://www.microsoft.com/link")

    def event(self, e):
        kind = e.get("type")
        if kind == "log":
            self.append(e.get("text", ""), "system")
        elif kind == "chat":
            self.append(e.get("text", ""))
        elif kind == "auth":
            code = e.get("code", "")
            if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9-]{4,20}", code):
                first_code = self.auth_code is None
                self.show_auth(code)
                self.state.set("Sign-in required")
                if self.auth_only and first_code:
                    self.open_login()
        elif kind == "account" and self.auth_only:
            player = e.get("player")
            self.duplicate_profile = self.existing_account(player, e.get("player_id"))
            self.hide_auth()
            if self.duplicate_profile:
                self.remember_account(self.duplicate_profile)
                self.append("Account is already saved.", "system")
            else:
                self.auth_success = bool(self.save_player(player, e.get("player_id")))
                if self.auth_success:
                    self.append("Signed in as " + str(player)[:64] + ".", "system")
                else:
                    self.append("Could not save the account.", "error")
        elif kind == "state":
            self.state.set(e.get("status", "Disconnected"))
            self.online = self.state.get() == "Connected"
            if self.online:
                self.started = datetime.datetime.now()
                self.append("Connected.", "system")
                self.hide_auth()
                self.input.focus_set()
            elif self.state.get() != "Signing in":
                self.hide_auth()
            if e.get("player"):
                self.account.set(str(e["player"])[:64])
                self.save_player(e["player"], e.get("player_id"))
            if e.get("reason"):
                self.append(e["reason"], "error" if e.get("error") else "system")
            self.update_controls()
        elif kind == "exit":
            self.child = None
            profile = self.duplicate_profile or self.active_profile
            self.discard_pending_login()
            self.release_profile()
            self.active_profile = None
            self.auth_only = False
            self.auth_success = False
            self.duplicate_profile = None
            if profile in saved_accounts(self.account_folder()):
                self.remember_account(profile)
            self.refresh_accounts(preferred=profile)
            self.online = False
            self.started = None
            self.account.set("")
            self.state.set("Disconnected")
            self.hide_auth()
            self.update_controls()

    def drain(self):
        for _ in range(150):
            try:
                serial, event = self.events.get_nowait()
            except queue.Empty:
                break
            if serial == self.serial:
                self.event(event)
        self.root.after(40, self.drain)

    def clock(self):
        if self.started and self.online:
            seconds = int((datetime.datetime.now() - self.started).total_seconds())
            self.duration.configure(text=f"Session  {seconds // 3600:02}:{seconds % 3600 // 60:02}:{seconds % 60:02}")
        else:
            self.duration.configure(text="")
        self.root.after(1000, self.clock)

    def disconnect(self):
        if self.child:
            self.online = False
            self.state.set("Disconnecting")
            self.hide_auth()
            self.update_controls()
            proc = self.child
            self.write({"type": "disconnect"})
            self.root.after(3000, lambda: proc.terminate() if proc.poll() is None else None)

    def discard_pending_login(self):
        if not self.auth_only or self.auth_success or not self.active_profile or self.session_lock is None:
            return
        try:
            env = child_environment()
            env.update(MC_HEADLESS_PROFILE=self.active_profile, MC_HEADLESS_EDITION=self.edition.get().lower())
            subprocess.run([PYTHON, "-I", str(BASE / "cache.py"), "clear"], creationflags=HIDE_WINDOW,
                           capture_output=True, timeout=15, env=env)
        except (OSError, subprocess.TimeoutExpired):
            pass

    def forget_login(self):
        if self.child:
            return
        try:
            env = self.session_environment()
            if self.profile.get() not in saved_accounts(self.account_folder()):
                return
            if not messagebox.askyesno("Remove account", "Remove the saved login for this account on this device?"):
                return
            self.acquire_profile(env)
            result = subprocess.run([PYTHON, "-I", str(BASE / "cache.py"), "clear"], creationflags=HIDE_WINDOW,
                                    capture_output=True, timeout=15, env=env)
            if result.returncode == 0:
                (self.account_folder() / env["MC_HEADLESS_PROFILE"] / "account.json").unlink(missing_ok=True)
                self.append("Saved login removed.", "system")
                self.refresh_accounts(restore=True)
                self.update_controls()
            else:
                self.append("Could not remove saved login.", "error")
        except (ValueError, OSError, subprocess.TimeoutExpired):
            self.append("Account is in use or unavailable.", "error")
        finally:
            self.release_profile()

    def close(self):
        if self.child:
            proc = self.child
            self.write({"type": "disconnect"})
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.terminate()
                proc.wait(timeout=3)
        self.discard_pending_login()
        self.release_profile()
        self.root.destroy()

if __name__ == "__main__":
    app_identity_set = set_app_identity()
    root = tk.Tk()
    test_profiles = tempfile.TemporaryDirectory() if "--self-test" in sys.argv else None
    app = App(root, Path(test_profiles.name) if test_profiles else None)
    native_icon_set = set_taskbar_icon(root)
    if "--self-test" in sys.argv:
        root.withdraw()
        assert not app.log.get("1.0", "end-1c")
        assert app.account_choice.get() == "No accounts"
        for edition, profile, player in (("bedrock", "old", "BedrockUser"), ("java", "default", "JavaUser")):
            directory = app.profiles_root / edition / profile
            (directory / "auth-v1").mkdir(parents=True)
            (directory / "auth-v1" / ("a" * 64 + ".dpapi")).touch()
            write_account_json(directory / "account.json", {"player": player})
        app.refresh_accounts(restore=True)
        assert app.account_choice.get() == "BedrockUser"
        assert app.profile.get() == "old"
        app.remember_account("old")
        assert read_account_json(app.account_folder() / "last-account.json")["profile"] == "old"
        app.event({"type": "state", "status": "Connected", "player": "Test"})
        assert app.online
        app.event({"type": "auth", "code": "TEST-1234"})
        assert app.auth_code == "TEST-1234"
        app.event({"type": "exit"})
        assert not app.online and app.auth_code is None
        root.deiconify()
        root.geometry("650x450")
        root.update()
        assert app.input.winfo_height() > 12 and app.input.winfo_ismapped()
        assert app.send_btn.winfo_ismapped()
        app.edition_menu.current(1)
        app.edition_menu.event_generate("<<ComboboxSelected>>")
        root.update()
        assert app.edition.get() == "Java" and app.port.get() == ""
        assert app.account_choice.get() == "JavaUser"
        calls = []
        launch_backend = app.launch_backend
        app.launch_backend = lambda **kwargs: calls.append(kwargs)
        app.add_account()
        assert calls == [{"auth_only": True}] and not app.server.get()
        assert valid_profile(app.profile.get()) and app.profile.get() != "default"
        pending = app.account_folder() / app.profile.get()
        (pending / "auth-v1").mkdir(parents=True)
        (pending / "auth-v1" / ("b" * 64 + ".dpapi")).touch()
        write_account_json(pending / "pending.json", {"pending": True})
        assert app.profile.get() not in saved_accounts(app.account_folder())
        app.active_profile = app.profile.get()
        app.auth_only = True
        app.event({"type": "account", "player": "NewJavaUser", "player_id": "a" * 32})
        assert app.auth_success and app.account_choice.get() == "NewJavaUser"
        assert not (pending / "pending.json").exists()
        app.event({"type": "exit"})
        assert app.account_choice.get() == "NewJavaUser"
        old_id = app.profile.get()
        app.add_account()
        app.active_profile = app.profile.get()
        app.auth_only = True
        duplicate = app.account_folder() / app.active_profile
        (duplicate / "auth-v1").mkdir(parents=True)
        (duplicate / "auth-v1" / ("c" * 64 + ".dpapi")).touch()
        write_account_json(duplicate / "pending.json", {"pending": True})
        app.event({"type": "account", "player": "NewJavaUser", "player_id": "a" * 32})
        assert app.duplicate_profile == old_id and not app.auth_success
        app.event({"type": "exit"})
        assert app.profile.get() == old_id and app.account_choice.get() == "NewJavaUser"
        assert len(saved_accounts(app.account_folder())) == 2
        app.launch_backend = launch_backend
        app.edition_menu.current(0)
        app.edition_menu.event_generate("<<ComboboxSelected>>")
        root.update()
        assert app.edition.get() == "Bedrock" and app.port.get() == "19132"
        if sys.platform == "win32":
            assert app_identity_set and native_icon_set
        assert app.account_choice.get() == "BedrockUser"
        app.remember_server("bedrock.example.com", 19133)
        app.server.set("")
        app.restore_server()
        assert app.server.get() == "bedrock.example.com" and app.port.get() == "19133"
        app.edition_menu.current(1)
        app.change_edition()
        assert app.server.get() == "" and app.port.get() == ""
        app.remember_server("java.example.com", None)
        app.restore_server()
        assert app.server.get() == "java.example.com" and app.port.get() == ""
        app.edition_menu.current(0)
        app.change_edition()
        assert app.server.get() == "bedrock.example.com" and app.port.get() == "19133"
        app.edition_menu.current(1)
        app.change_edition()
        assert app.server.get() == "java.example.com" and app.port.get() == ""
        assert read_account_json(app.profiles_root / "last-edition.json")["edition"] == "Java"
        root.destroy()
        test_profiles.cleanup()
        print("UI, account selector and Windows taskbar icon self-test passed")
    else:
        root.mainloop()