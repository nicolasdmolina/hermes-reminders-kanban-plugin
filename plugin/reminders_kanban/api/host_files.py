"""Hermes' own file reads, for the chat file preview. See chat-files-contract.md."""

import importlib
import inspect
import os
from pathlib import Path

ROUTE = "/api/fs/read-text"
# Set in a plugin host child (hermes_cli.plugin_isolation.HOST_PROCESS_ENV).
HOSTED = "HERMES_PLUGIN_HOST_PROCESS"
READS = ("fs_read_text", "fs_read_data_url")  # coroutines; the first is served at ROUTE
TAKES = ("path", "request", "profile", "session_id")


def checks(files):
    # Hermes 1.0 shares the raw stamp with /api/fs/stat. Earlier hosts return a quoted ETag.
    stamp = "_fs_stat_stamp" if "_fs_stat_stamp" in files else "_fs_etag"
    return {"_remote_fs_backend": ("path", "profile"), stamp: ("target", "st")}


class Reader:
    """``text`` and ``image``: Hermes' ``fs_read_text`` and ``fs_read_data_url``, the functions
    behind its ``/api/fs/read-text`` and ``/api/fs/read-data-url``. They hold every check on the
    file: who owns the chat, the SSH workspace, the managed files root, credential stores and
    links into them."""

    def __init__(self, files):
        self.text, self.image = files.fs_read_text, files.fs_read_data_url
        self._remote = files._remote_fs_backend
        self._files = files

    def here(self, path, profile):
        """Whether Hermes reads ``path`` from this machine's own disk: False when the profile's
        SSH workspace answers for it. Blocking (it can dial), and raises as the read would."""
        return self._remote(path, profile) is None

    def stamp(self, path):
        """Hermes' validator for the file now at ``path`` (one it resolved): the ``ETag`` its
        image read sends with a picture from that same file, unchanged since. Blocking."""
        target, st = Path(path), os.stat(path)
        if hasattr(self._files, "_fs_stat_stamp"):
            return f'"{self._files._fs_stat_stamp(target, st)}"'
        return self._files._fs_etag(target, st)


def reader(request):
    """Hermes' file reads for this request, or None when a file may not be previewed here.

    Only the gateway's own process reads: the one whose app serves Hermes' ``/api/fs/read-text``
    with the very function this module imports. A plugin host (a secondary profile, or
    ``plugins.isolation: host``) runs the plugin's routes on a bare app in a child process whose
    environment lacks the launch profile's ``.env``, so the same functions there could decide
    under another managed files root than the gateway does. None too when this Hermes does not
    have the reads as they are called here."""
    if os.environ.get(HOSTED) == "1":
        return None
    try:
        files = importlib.import_module("hermes_cli.web_routers.files")
    except Exception:  # noqa: BLE001 - any import failure means the same: no reader
        return None
    for name in READS:
        read = getattr(files, name, None)
        if not inspect.iscoroutinefunction(read):
            return None
        if any(argument not in inspect.signature(read).parameters for argument in TAKES):
            return None
    for name, takes in checks(vars(files)).items():
        check = getattr(files, name, None)
        if not callable(check) or any(a not in inspect.signature(check).parameters for a in takes):
            return None
    served = any(getattr(route, "path", None) == ROUTE
                 and getattr(route, "endpoint", None) is files.fs_read_text
                 for route in request.app.routes)
    return Reader(files) if served else None
