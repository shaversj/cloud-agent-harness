#!/usr/bin/python3 -I
"""Hash on-disk names as bytes, modes and contents, without following symlinks."""
import hashlib
import os
import stat
import sys

def main():
    digest = hashlib.sha256()
    bytes_seen = 0
    entries = 0
    def field(value):
        digest.update(len(value).to_bytes(8, "big"))
        digest.update(value)

    def visit(path):
        nonlocal bytes_seen, entries
        info = os.lstat(path)
        entries += 1
        if entries > 250_000 or info.st_dev != device:
            raise ValueError("checkout entry limit or nested mount")
        field(path)
        field(info.st_mode.to_bytes(4, "big"))
        if stat.S_ISDIR(info.st_mode):
            for name in sorted(os.listdir(path)):
                visit(os.path.join(path, name))
        elif stat.S_ISLNK(info.st_mode):
            field(os.readlink(path))
        elif stat.S_ISREG(info.st_mode):
            bytes_seen += info.st_size
            if bytes_seen > 2 * 1024**3:
                raise ValueError("checkout exceeds 2 GiB digest limit")
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise ValueError("file changed while hashing")
                field(hashlib.file_digest(stream, "sha256").digest())
        else:
            raise ValueError("unsupported checkout entry")

    # A writer left by a finished tool may have detached from its process group.
    # Only this process and its ancestors may still run as the task user.
    ancestors = set()
    pid = os.getpid()
    while pid:
        ancestors.add(pid)
        with open(f"/proc/{pid}/status") as status:
            pid = int(next(line for line in status if line.startswith("PPid:")).split()[1])
    for pid in os.listdir("/proc"):
        if pid.isdigit() and int(pid) not in ancestors:
            try:
                with open(f"/proc/{pid}/status") as status:
                    fields = dict(line.split(":", 1) for line in status if ":" in line)
                if int(fields["Uid"].split()[0]) == os.getuid() and not fields["State"].lstrip().startswith("Z"):
                    raise ValueError("a task process is still running")
            except FileNotFoundError:
                pass
    os.chdir("/workspace")
    device = os.stat(".").st_dev
    visit(b".")
    print(digest.hexdigest())

if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
