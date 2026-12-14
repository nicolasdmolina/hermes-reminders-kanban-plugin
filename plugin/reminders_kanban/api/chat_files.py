"""One file a chat message names, for preview, read by Hermes' own file read.
See chat-files-contract.md."""

import asyncio
import base64
import json
import os

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from reminders_kanban.api import host_files
from reminders_kanban.api.preview import profile_home
from reminders_kanban.api.result_files import IMAGE_LIMIT, IMAGES, TEXT_LIMIT, kind_of
from reminders_kanban.api.task_chat import read_chat
from reminders_kanban.chat_preview.files import name_of, paths
from reminders_kanban.execution.chat import Chats

router = APIRouter()

SAID = {"user", "assistant", "handback"}  # the entries whose words can name a file
# What Hermes' refusal means to the person. Anything else is "unavailable".
REFUSALS = {400: "not_previewable", 403: "refused", 404: "missing", 413: "too_large"}


def named(chat, entry_id, index):
    """The path at ``index`` among those the message ``entry_id`` of this chat writes, or None.
    The path comes from the stored message and nowhere else."""
    for entry in chat["entries"]:
        if entry["id"] == entry_id and entry["kind"] in SAID:
            found = paths(entry.get("text"))
            return found[index] if 0 <= index < len(found) else None
    return None


def _image(answer):
    """``(base64 bytes, validator)`` of Hermes' data-URL answer: the bytes are None when it is
    anything else, the validator when Hermes sent none (a read from an SSH workspace)."""
    tag = None
    if isinstance(answer, JSONResponse) and answer.status_code == 200:
        answer, tag = json.loads(answer.body), answer.headers.get("etag")
    url = answer.get("dataUrl") if isinstance(answer, dict) else None
    head, marker, data = (url or "").partition(";base64,")
    return (data if head.startswith("data:") and marker else None), tag


async def read_file(reader, token, request, profile, session):
    """What Preview shows for the path ``token``, as Hermes reads it for this caller. Hermes
    resolves the path (``~``, the chat's workspace) and refuses what it refuses for the regular
    chat; a refusal carries no bytes. The answer names the resolved ``path`` (what Open launches)
    only for a file Hermes read from this machine's own disk, before and after the read."""
    name = name_of(token)
    kind = kind_of(name)
    refused = {"name": name}
    if reader is None:
        return {"status": "unavailable", **refused}
    ask = {"path": token, "request": request, "profile": profile, "session_id": session}
    try:
        here = await asyncio.to_thread(reader.here, token, profile)
        text = await reader.text(**ask)
        seen = None
        if kind == "image" and text["byteSize"] <= IMAGE_LIMIT:
            seen = await reader.image(**ask)
        here = here and await asyncio.to_thread(reader.here, token, profile)
        path = str(text["path"])
        allowed = {"name": name, **({"path": path} if here else {})}
        if kind is None or (kind != "image" and text["binary"]):
            return {"status": "not_previewable", **allowed}
        if kind == "image":
            if seen is None:
                return {"status": "too_large", **allowed}
            data, tag = _image(seen)
            if data is None:
                return {"status": "unavailable", **refused}
            # Two reads: the first resolved the path, the second sent the picture. They are one
            # file only when the picture's validator is the one for the file now at that path.
            if here and tag != await asyncio.to_thread(reader.stamp, path):
                return {"status": "unavailable", **refused}
            size = len(base64.b64decode(data, validate=True))  # the picture's own length
            if size > IMAGE_LIMIT:
                return {"status": "too_large", **allowed}
            media = IMAGES[os.path.splitext(name)[1].lower()]
            return {"status": "ok", **allowed, "size": size, "kind": kind,
                    "media_type": media, "data": data}
        if text["byteSize"] > TEXT_LIMIT or text["truncated"]:
            return {"status": "too_large", **allowed}
        return {"status": "ok", **allowed, "size": text["byteSize"], "kind": kind,
                "text": text["text"]}
    except HTTPException as error:
        return {"status": REFUSALS.get(error.status_code, "unavailable"), **refused}
    except Exception:  # noqa: BLE001 - a Hermes that answers some other way previews nothing
        return {"status": "unavailable", **refused}


@router.get("/task-links/{owner_id}/{link_id}/chat/files/{entry_id:path}/{index}")
async def chat_file(owner_id: str, link_id: str, entry_id: str, index: int, request: Request,
                    occurrence: str | None = None, profile: str | None = None):
    # Async: Hermes' reads are coroutines, awaited on the request's own task and profile scope.
    home = profile_home()
    if home is None:
        body = {"status": "unavailable_owner"}
    else:
        chat = await asyncio.to_thread(
            lambda: read_chat(home, owner_id, link_id, occurrence, Chats(home)))
        token = named(chat["chat"], entry_id, index) if chat.get("chat") else None
        if chat["status"] != "resolved":
            body = {"status": chat["status"]}
        elif token is None:
            body = {"status": "not_found"}
        else:
            body = await read_file(host_files.reader(request), token, request, profile,
                                   chat["chat"]["session"])
    code = 404 if body["status"] == "not_found" else 200
    return JSONResponse(body, status_code=code, headers={"Cache-Control": "no-store"})
