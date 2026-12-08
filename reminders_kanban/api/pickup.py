"""Profile-scoped pickup discovery, handoff and selected-Mac settings."""

import sqlite3

from fastapi import APIRouter, Response

from reminders_kanban.api.delegation import service
from reminders_kanban.api.preview import Home
from reminders_kanban.workflow.handoff import Handoff

router = APIRouter()


def call(home, method, params):
    try:
        owner = service(home)
        if owner is None:
            return dict(status="setup_required", reason="owner_board_unavailable")
        return Handoff(owner).call(method, params)
    except (ValueError, OSError, sqlite3.Error):
        return dict(status="unavailable", reason="owner_board_unavailable")


@router.get("/pickup-owner")
def status(response: Response, home: Home):
    response.headers["Cache-Control"] = "no-store"
    return call(home, "status", {})


def rpc(home, method, params, *, session_id=None):
    if session_id or (isinstance(params, dict) and params.get("session_id")):
        return dict(status="conflict", reason="sessionless_required")
    if isinstance(params, dict) and "session_id" in params:
        params = {k: v for k, v in params.items() if k != "session_id"}
    return call(home, method, params)
