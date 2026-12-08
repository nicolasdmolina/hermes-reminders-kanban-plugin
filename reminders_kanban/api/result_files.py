"""One file a result handed back, for preview. See result-files-contract.md."""

import base64
import json
import os
import sqlite3
from contextlib import closing

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from reminders_kanban.api.preview import profile_home
from reminders_kanban.execution import board
from reminders_kanban.execution.result_files import recorded

router = APIRouter()

# Kept in step with ui/src/lib/result-files.js, which decides what the dialog offers.
TEXT_LIMIT = 256 * 1024
IMAGE_LIMIT = 4 * 1024 * 1024
MARKDOWN = {".md", ".markdown"}
TEXT = {".txt", ".log", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml", ".xml", ".ini",
        ".html", ".css", ".js", ".ts", ".py", ".sh"}
IMAGES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
          ".webp": "image/webp"}


def kind_of(name):
    extension = os.path.splitext(name or "")[1].lower()
    if extension in MARKDOWN:
        return "markdown"
    if extension in TEXT:
        return "text"
    return "image" if extension in IMAGES else None


def read_file(home, task_id, run_id, index):
    """The file at ``index`` among those recorded on ``run_id`` of ``task_id``, or a status
    saying why not. Never a path from the request."""
    path = board.path_for(home)
    if not path.exists():
        return {"status": "not_found"}
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as conn:
        row = conn.execute("SELECT metadata FROM task_runs WHERE id=? AND task_id=?",
                           (run_id, task_id)).fetchone()
    files = recorded({"metadata": json.loads(row[0]) if row and row[0] else None})
    if not 0 <= index < len(files):
        return {"status": "not_found"}
    entry = files[index]
    name, where = entry.get("name") or "", entry.get("path") or ""
    kind = kind_of(name)
    if not os.path.isfile(where):
        return {"status": "missing", "name": name}
    if kind is None:
        return {"status": "not_previewable", "name": name}
    limit = IMAGE_LIMIT if kind == "image" else TEXT_LIMIT
    try:
        with open(where, "rb") as handle:
            data = handle.read(limit + 1)
    except OSError:
        return {"status": "missing", "name": name}
    if len(data) > limit:
        return {"status": "too_large", "name": name}
    body = {"status": "ok", "name": name, "size": len(data), "kind": kind}
    if kind == "image":
        media = IMAGES[os.path.splitext(name)[1].lower()]
        return {**body, "media_type": media, "data": base64.b64encode(data).decode()}
    return {**body, "text": data.decode("utf-8", errors="replace")}


@router.get("/result-files/{task_id}/{run_id}/{index}")
def result_file(task_id: str, run_id: int, index: int):
    home = profile_home()
    body = read_file(home, task_id, run_id, index) if home else {"status": "unavailable_owner"}
    code = 404 if body["status"] == "not_found" else 200
    return JSONResponse(body, status_code=code, headers={"Cache-Control": "no-store"})
