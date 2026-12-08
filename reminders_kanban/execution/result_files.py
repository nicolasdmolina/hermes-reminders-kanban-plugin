"""Files a task hands back with its result (spec #155, "Result files").

The finish tool may name up to ``LIMIT`` absolute paths. Each must be a regular file when the
tool is called; the run records each one's path, name and size (``metadata.files``). Nothing is
copied and nothing goes to the reminder: the person previews or opens the files where they are
(``api/result_files.py``).
"""

import os

LIMIT = 10


class Refused(ValueError):
    """A finish call named a file that cannot be handed back. The message names it."""


def checked(paths):
    """The files a finish call names, as ``[{"path", "name", "size"}]`` in the order given, each
    path once. Raises ``Refused`` naming the first path that is not an existing regular file."""
    if paths is None:
        return []
    if not isinstance(paths, list):
        raise Refused("files must be a list of absolute file paths")
    if len(paths) > LIMIT:
        raise Refused(f"Hand back at most {LIMIT} files")
    files, seen = [], set()
    for given in paths:
        if not isinstance(given, str) or not os.path.isabs(given):
            raise Refused(f"Not an absolute path: {given}")
        # Checked and recorded exactly as given, so the record names the file the OS resolved
        # (normalizing first could name another file through a symlink and "..").
        if not os.path.lexists(given):
            raise Refused(f"No file at {given}")
        if not os.path.isfile(given):
            raise Refused(f"Not a regular file: {given}")
        if given not in seen:
            seen.add(given)
            files.append({"path": given, "name": os.path.basename(given),
                          "size": os.path.getsize(given)})
    return files


def recorded(run):
    """The files recorded on a run (a ``Run`` or its ``asdict``)."""
    metadata = run.get("metadata") if isinstance(run, dict) else run.metadata
    files = (metadata or {}).get("files")
    return files if isinstance(files, list) else []


def listed(run):
    """The run's files as the attention feed shows them: ``{index, name, size, available,
    path}``, where ``available`` says the file is still there."""
    return [{"index": i, "name": f.get("name"), "size": f.get("size"),
             "available": os.path.isfile(f.get("path") or ""), "path": f.get("path")}
            for i, f in enumerate(recorded(run))]
