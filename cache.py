"""Windows DPAPI cache helper. Tokens travel over private child-process pipes only."""
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

class Blob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]

def transform(data, decrypt=False):
    if os.name != "nt":
        raise RuntimeError("Windows DPAPI is required")
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    buffer = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    destination = Blob()
    fn = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    fn.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.POINTER(Blob),
                   ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
    fn.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    if not fn(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(destination)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(destination.pbData, destination.cbData)
    finally:
        kernel.LocalFree(destination.pbData)

def directory():
    edition = os.environ.get("MC_HEADLESS_EDITION", "bedrock")
    profile = os.environ.get("MC_HEADLESS_PROFILE", "default")
    if edition not in ("java", "bedrock") or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", profile) or re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", profile):
        raise ValueError("Invalid profile or edition")
    return Path(os.environ["LOCALAPPDATA"]) / "MCHeadlessClient" / "profiles" / edition / profile / "auth-v1"

def path_for(key):
    return directory() / (hashlib.sha256(key.encode("utf-8")).hexdigest() + ".dpapi")

def main():
    if len(sys.argv) < 2:
        raise ValueError("Missing operation")
    operation = sys.argv[1]
    if operation == "self-test":
        dummy = b'{"test":"no real credentials"}'
        encrypted = transform(dummy)
        assert dummy != encrypted and transform(encrypted, True) == dummy
        print("DPAPI round trip passed")
        return
    if operation == "clear":
        if directory().exists():
            for item in directory().glob("*.dpapi"):
                if re.fullmatch(r"[0-9a-f]{64}\.dpapi", item.name):
                    item.unlink()
        return
    if len(sys.argv) != 3 or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,150}", sys.argv[2]):
        raise ValueError("Invalid cache key")
    path = path_for(sys.argv[2])
    if operation == "get":
        if path.exists():
            with path.open("rb") as source:
                encrypted = source.read(5_000_001)
            if len(encrypted) > 5_000_000:
                raise ValueError("Encrypted cache too large")
            sys.stdout.buffer.write(transform(encrypted, True))
        else:
            sys.stdout.buffer.write(b"{}")
    elif operation == "set":
        data = sys.stdin.buffer.read(4_000_001)
        if len(data) > 4_000_000:
            raise ValueError("Cache too large")
        json.loads(data)
        encrypted = transform(data)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(encrypted)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, path)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
    elif operation == "reset":
        path.unlink(missing_ok=True)
    else:
        raise ValueError("Unknown operation")

if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Encrypted cache operation failed; no token details logged.", file=sys.stderr)
        sys.exit(1)