"""The ``@`` references the task popup's box suggests (task chat parity, ticket 10), as the
regular chat's composer suggests them: Hermes' own ``complete.path`` for the task's chat
(``Chats.complete``), rooted in that chat's folder, where Hermes resolves the references when the
turn runs (``agent/context_references.py``). Names only: nothing here reads a file.

Only rows Hermes expands at turn time are kept: ``@diff``, ``@staged`` and ``@<kind>:<value>``
(file, folder, git, url, or a plugin's prefix). An agent mention (``@<profile>``) is Desktop's
routing, not a reference, and stays out. A word or a row that leaves the chat's folder (an
absolute path, ``~`` or a ``..`` step) lists nothing: Hermes refuses such a reference at turn time
(``allowed_root``).

A link does not leave it either. The folder Hermes names for the chat (``session.info``'s cwd, the
policy cwd ``complete.path`` lists in) is resolved first: the folder a word would have Hermes list
(``_listed``, as the gateway reads the word) must resolve inside it before Hermes is asked, and
each file or folder row must resolve inside it to be offered. A folder Hermes names none of, or
one that cannot be resolved, lists no path at all (``@`` alone still lists the kinds).

A word may hold spaces (a folder such as ``Trip Plans``), never a line break or a second ``@``.

Refusals (``typed.Refused``): ``invalid`` (not one ``@`` word), ``no_chat``, ``gone`` (Hermes no
longer has the chat) and ``unavailable`` (Hermes could not be reached).
"""

import os
import re
import time
from pathlib import Path, PurePosixPath

from reminders_kanban.execution.chat import ChatMissing, ChatUnavailable
from reminders_kanban.execution.chat_model import _chat
from reminders_kanban.execution.typed import WAIT, Refused

# One ``@`` word as the composer sends it: no line break, no second ``@``.
WORD = re.compile(r"@[^\n\r@]{0,255}")
# A row Hermes expands when the turn runs (``REFERENCE_PATTERN``, plus plugin prefixes).
EXPANDED = re.compile(r"@(?:diff|staged|[A-Za-z][\w-]*:.*)", re.S)
# Hermes lists at most 30; a row longer than this is not one a person picks.
ROWS, TEXT = 30, 1024
# A Windows drive the gateway reads as ``/mnt/<drive>/`` (``_normalize_completion_path``).
DRIVE = re.compile(r"([A-Za-z]):/")
# Hermes' reading of a reference when the turn runs (``agent/context_references.py``:
# ``_QUOTED_REFERENCE_VALUE``, ``REFERENCE_PATTERN``, ``_FILE_VALUE_PATTERN``,
# ``TRAILING_PUNCTUATION``, ``_OPENERS``, ``_NEEDS_QUOTING``), kept in step with it by
# tests/test_host_compatibility.py.
QUOTED = r'(?:`[^`\n]+`|"[^"\n]+"|\'[^\'\n]+\')'
REFERENCE = re.compile(
    rf"(?<![\w/])@(?:(?P<simple>diff|staged)\b|(?P<kind>file|folder|git|url):"
    rf"(?P<value>{QUOTED}(?::\d+(?:-\d+)?)?|\S+))")
FILE_VALUE = re.compile(
    r'^(?:(?P<quote>`|"|\')(?P<qpath>.+?)(?P=quote)|(?P<path>.+?))'
    r"(?::(?P<start>\d+)(?:-(?P<end>\d+))?)?$")
TRAILING = ",.;!?"
OPENERS = {")": "(", "]": "[", "}": "{"}
NEEDS_QUOTING = re.compile(r"""[\s()\[\]{}<>"'`]""")
# Where Hermes may start reading a reference (``REFERENCE_PATTERN`` and a plugin's prefix).
STARTS = re.compile(r"(?<![\w/])@")
RANGE = re.compile(r":\d+(?:-\d+)?$")


def _inside(text):
    """Whether a word or row stays in the chat's folder: a path (a bare word, ``file:`` or
    ``folder:``) that is not absolute, not under ``~`` and takes no ``..`` step."""
    kind, colon, value = text[1:].partition(":")
    if colon and kind not in ("file", "folder"):
        return True
    path = (value if colon else text[1:]).strip("`\"'")
    return not path.startswith(("/", "~")) and ".." not in PurePosixPath(path).parts


def _normal(path):
    """A path as the gateway reads it: ``~`` expanded, backslashes as slashes, a drive as WSL's."""
    path = os.path.expanduser(path).replace("\\", "/")
    drive = DRIVE.match(path)
    return f"/mnt/{drive[1].lower()}/{path[3:]}" if drive else path


def _listed(word):
    """The folder Hermes lists for ``word`` (``_path_completion_items``), relative to the chat's
    folder unless absolute; None for a bare ``@``, which lists none. Any other word may: a kind
    Hermes knows no plugin for (``@url:``, ``@git:``) falls through to a listing."""
    query = word[1:]
    if not query:
        return None
    scoped = query in ("file", "folder") or query.startswith(("file:", "folder:"))
    path = _normal(query.partition(":")[2] if scoped else query)
    if path in ("", ".") or path.endswith("/"):
        return path or "."
    return os.path.dirname(path) or "."


def _root(folder):
    """The chat's folder resolved, or None when Hermes names none that can be checked."""
    if not (isinstance(folder, str) and os.path.isabs(folder)):
        return None
    try:
        root = Path(folder).resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    return str(root) if root.is_dir() else None


def _under(folder, root, path):
    """Whether the folder the gateway lists for ``path`` (joined to the chat's folder, tidied
    as ``_dir_listing_items`` tidies it) resolves inside ``root``."""
    found = os.path.realpath(os.path.normpath(os.path.join(folder, _normal(path))))
    return os.path.commonpath([root, found]) == root


def _listable(folder, word):
    """Whether Hermes may list for ``word`` in ``folder``: the folder it lists resolves inside."""
    path = _listed(word)
    if path is None:
        return True
    root = _root(folder)
    return root is not None and _under(folder, root, path)


def _quoted(value):
    """A value as the box puts it in (``mentions.js`` ``quotedValue``, Hermes'
    ``format_reference_value``): in the first quote it lacks when it has a space or bracket."""
    if not NEEDS_QUOTING.search(value):
        return value
    return next((f"{quote}{value}{quote}" for quote in "`\"'" if quote not in value), value)


def _trimmed(value):
    """A value without the punctuation that ends a sentence (``_strip_trailing_punctuation``)."""
    value = value.rstrip(TRAILING)
    while value.endswith((")", "]", "}")) and value.count(value[-1]) > value.count(
            OPENERS[value[-1]]):
        value = value[:-1]
    return value


def _target(kind, text):
    """The path Hermes reads in ``text`` when the turn runs (``parse_context_references``):
    without the sentence's punctuation, the quotes or a file's line range. None unless ``text``
    holds one reference, of ``kind``."""
    found = list(REFERENCE.finditer(text))
    if len(STARTS.findall(text)) != 1 or len(found) != 1 or found[0]["kind"] != kind:
        return None
    value = _trimmed(found[0]["value"])
    ranged = FILE_VALUE.match(value) if kind == "file" else None
    if ranged and ranged["start"]:
        return ranged["qpath"] or ranged["path"]
    wrapped = len(value) >= 2 and value[0] == value[-1] and value[0] in "`\"'"
    return value[1:-1] if wrapped else value


def _reads(kind, value):
    """Each path a file or folder row may be read as: the reference the box puts in for it (its
    value quoted as the box quotes it, then a space), the row as it stands, and the path Hermes
    listed, with and without a line range. None when the box or the row would have Hermes read
    anything but one reference of the row's kind."""
    put, row = _target(kind, f"@{kind}:{_quoted(value)} "), _target(kind, f"@{kind}:{value} ")
    # Even an in-folder target is wrong if Hermes strips part of the chosen filename.
    if put not in (value, RANGE.sub("", value)) or row is None:
        return None
    return {put, row, value, RANGE.sub("", value) or value}


def _resolves_inside(root, path):
    """Whether ``path``, joined to the chat's folder as Hermes joins it when the turn runs
    (``_resolve_path``: no backslash read as a slash), resolves inside it, links and all."""
    try:
        found = (Path(root) / Path(os.path.expanduser(path))).resolve()
    except (OSError, RuntimeError, ValueError):
        return False
    return found.is_relative_to(root)


def _row(item, root):
    text = item.get("text") if isinstance(item, dict) else None
    if not (isinstance(text, str) and len(text) <= TEXT and EXPANDED.fullmatch(text)
            and _inside(text)):
        return None
    kind, _, value = text[1:].partition(":")
    if kind in ("file", "folder") and value:
        paths = _reads(kind, value)
        if not (root and paths and all(_resolves_inside(root, path) for path in paths)):
            return None
    display, meta = item.get("display"), item.get("meta")
    return {"text": text, "display": display if isinstance(display, str) and display else text,
            "meta": meta if isinstance(meta, str) else ""}


def suggest(admission, task_id, word):
    """The rows for ``word`` in the task's chat: ``[{"text", "display", "meta"}]``."""
    if not (isinstance(word, str) and WORD.fullmatch(word)):
        raise Refused("invalid")
    with admission.reading() as conn:
        task = _chat(conn, task_id)
    if not _inside(word):
        return []
    try:
        folder, items = admission.runner.chats.complete(
            task.session_id, word, listable=lambda folder: _listable(folder, word),
            deadline=time.monotonic() + WAIT)
    except ChatMissing:
        raise Refused("gone") from None
    except ChatUnavailable:
        raise Refused("unavailable") from None
    root = _root(folder)
    return [row for row in (_row(item, root) for item in items) if row][:ROWS]
