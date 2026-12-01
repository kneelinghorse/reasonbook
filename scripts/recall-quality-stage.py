#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# ABOUTME: Stages a stable copy of SQLite files under a shared POSIX lock.
# ABOUTME: Keeps SQLite's WAL and shared-memory side effects away from live files.

import errno
import os
import shutil
import sys
import time

try:
    import fcntl
except ImportError:
    sys.exit(6)


# The default SQLite POSIX VFS uses these byte ranges for its database locks.
# Hold PENDING while acquiring SHARED, as SQLite does, then keep only SHARED.
PENDING_BYTE = 0x40000000
SHARED_FIRST = PENDING_BYTE + 2
SHARED_SIZE = 510
SUFFIXES = ("", "-wal", "-journal")


def retry(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    time.sleep(min(0.01, remaining))


def read_lock(source, deadline):
    shared_nonblocking = fcntl.LOCK_SH | fcntl.LOCK_NB
    while True:
        try:
            fcntl.lockf(source, shared_nonblocking, 1, PENDING_BYTE)
            try:
                fcntl.lockf(source, shared_nonblocking, SHARED_SIZE, SHARED_FIRST)
            finally:
                fcntl.lockf(source, fcntl.LOCK_UN, 1, PENDING_BYTE)
            return
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN):
                raise
            retry(deadline)


def identity(stat):
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def path_identity(file):
    try:
        return identity(os.stat(file))
    except FileNotFoundError:
        return None


def stage(source, target, timeout_ms):
    deadline = time.monotonic() + timeout_ms / 1000
    while True:
        with open(source, "rb") as database:
            read_lock(database, deadline)
            before = tuple(path_identity(source + suffix) for suffix in SUFFIXES)
            if before[0] == identity(os.fstat(database.fileno())):
                try:
                    # Closing any descriptor to this inode releases its POSIX locks. Use
                    # the original descriptor for the main file and leave it open.
                    with open(target, "wb") as copy:
                        shutil.copyfileobj(database, copy, length=1024 * 1024)
                    for suffix, state in zip(SUFFIXES[1:], before[1:]):
                        if state is None:
                            if os.path.exists(target + suffix):
                                os.unlink(target + suffix)
                        else:
                            shutil.copyfile(source + suffix, target + suffix)
                    after = tuple(path_identity(source + suffix) for suffix in SUFFIXES)
                    if before == after:
                        return
                except FileNotFoundError:
                    # A WAL may be deleted or reset by a writer, so retry the whole view.
                    pass
        retry(deadline)


if __name__ == "__main__":
    try:
        stage(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    except TimeoutError:
        sys.exit(3)
    except FileNotFoundError:
        sys.exit(4)
    except OSError:
        sys.exit(5)
