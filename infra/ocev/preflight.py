"""Read-only checks for the OCEV service account on a Linux host."""

import argparse
import os
from pathlib import Path
import platform
import shutil
import sys


GIB = 1024 ** 3
PORT = 3773


def resources(available, free, total, backup, ports):
    errors = []
    if available < GIB:
        errors.append("Less than 1 GiB of available memory")
    if free - backup < max(3 * GIB, total // 10):
        errors.append("Insufficient disk reserve after backup")
    if PORT in ports:
        errors.append("Port 3773 is occupied")
    return errors


def listeners(table):
    for line in table.splitlines()[1:]:
        fields = line.split()
        if fields[3] == "0A":
            yield int(fields[1].rsplit(":", 1)[1], 16)


def validate_release(root, machine):
    expected = {"x86_64": 62, "aarch64": 183}.get(machine)
    if not expected:
        return ["Unsupported Linux architecture"]
    key = "linux-x64" if machine == "x86_64" else "linux-arm64"
    errors = []
    for file in (root / "t3", root / "resource-monitor" / key / "t3-resource-monitor"):
        if not file.is_file() or file.is_symlink() or not os.access(file, os.X_OK):
            errors.append(f"Missing or non-executable {file.name}")
            continue
        with file.open("rb") as stream:
            header = stream.read(20)
        if header[:6] != b"\x7fELF\x02\x01" or int.from_bytes(header[18:], "little") != expected:
            errors.append(f"Wrong platform for {file.name}")
    if not (root / "client/index.html").is_file() or not (root / "client/assets").is_dir():
        errors.append("Missing web client")
    if not (root / "node_modules").is_dir():
        errors.append("Missing staged runtime packages")
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path)
    parser.add_argument("--backup-bytes", required=True, type=int)
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() == 0 or args.backup_bytes < 0:
        parser.error("Use a non-root Linux account and a non-negative backup size")
    state = Path.home() / ".ocev"
    if state.is_symlink() or (state.exists() and (
        not state.is_dir() or state.stat().st_uid != os.geteuid() or state.stat().st_mode & 0o077
        or not os.access(state, os.W_OK | os.X_OK)
    )):
        parser.error("Expected a private, writable ~/.ocev directory owned by the service user")
    disk = shutil.disk_usage(state if state.exists() else Path.home())
    mem = next(int(line.split()[1]) * 1024 for line in Path("/proc/meminfo").read_text().splitlines()
               if line.startswith("MemAvailable:"))
    ports = set(listeners(Path("/proc/net/tcp").read_text()))
    ipv6 = Path("/proc/net/tcp6")
    if ipv6.exists():
        ports.update(listeners(ipv6.read_text()))
    errors = resources(mem, disk.free, disk.total, args.backup_bytes, ports)
    errors.extend(validate_release(args.release, platform.machine()))
    if not shutil.which("git"):
        errors.append("Git not found")
    print(f"{platform.machine()}  available RAM {mem/GIB:.2f} GiB  disk free {disk.free/GIB:.2f} GiB")
    for error in errors:
        print("BLOCKED", error)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
