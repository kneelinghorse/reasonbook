# SPDX-License-Identifier: Apache-2.0
# ABOUTME: Reads macOS Node launch arguments with their original boundaries.
# ABOUTME: Writes argument vectors only to the census's private subprocess pipe.

import ctypes
import errno
import json
import os
import struct
import sys


sysctl = ctypes.CDLL(None, use_errno=True).sysctl
sysctl.argtypes = (
    ctypes.POINTER(ctypes.c_int),
    ctypes.c_uint,
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_size_t),
    ctypes.c_void_p,
    ctypes.c_size_t,
)
buffer = ctypes.create_string_buffer(os.sysconf("SC_ARG_MAX"))


def process_arguments(pid):
    # XNU sys/sysctl.h: { CTL_KERN, KERN_PROCARGS2, pid }.
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(len(buffer))
    if sysctl(mib, len(mib), buffer, ctypes.byref(size), None, 0) != 0:
        error = ctypes.get_errno()
        if error in (errno.EPERM, errno.EACCES, errno.ESRCH, errno.EINVAL):
            return None
        raise OSError(error, os.strerror(error))

    data = buffer.raw[:size.value]
    if len(data) < struct.calcsize("@i"):
        return None
    argc = struct.unpack_from("@i", data)[0]
    if argc < 1:
        return None
    # The executable path and NUL padding precede argc NUL-terminated arguments.
    _, separator, remainder = data[struct.calcsize("@i"):].partition(b"\0")
    if not separator:
        return None
    argv = remainder.lstrip(b"\0").split(b"\0", argc)
    if len(argv) != argc + 1:
        return None
    return [os.fsdecode(arg) for arg in argv[:argc]]


rows = []
for value in sys.argv[1:]:
    pid = int(value)
    argv = process_arguments(pid)
    if argv:
        rows.append([pid, argv])
json.dump(rows, sys.stdout)
