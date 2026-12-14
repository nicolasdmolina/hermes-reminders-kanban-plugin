import sqlite3
from typing import Annotated, Any

from fastapi import APIRouter, Body, Response

from reminders_kanban import agent_settings
from reminders_kanban.api.preview import Home
from reminders_kanban.workflow import pickup

router = APIRouter()

UNAVAILABLE = {"status": "setup_required", "reason": "owner_board_unavailable"}
# One model menu's worth: every model of every provider Hermes lists.
EFFORTS_AT_ONCE = 5000


def _answer(settings):
    return {"status": "ok", **settings}


@router.get("/agent-settings")
def read(response: Response, home: Home):
    response.headers["Cache-Control"] = "no-store"
    if home is None:
        return UNAVAILABLE
    try:
        return _answer(agent_settings.read(home, strict=True))
    except agent_settings.Unreadable:
        return {"status": "failed", "reason": "unreadable"}


@router.post("/agent-settings")
def save(response: Response, home: Home, patch: Annotated[dict[str, Any], Body()]):
    """Merges the fields sent (any of ``pickup_lists``, ``model``, ``reasoning``; null resets
    one to its default) and answers with every saved setting."""
    response.headers["Cache-Control"] = "no-store"
    if home is None:
        return UNAVAILABLE
    try:
        ownership = patch.pop("ownership", None)
        with pickup.delegation_store(home).locked() as db:
            db.executescript(pickup.SCHEMA)
            pickup.standalone_settings(db, home, ownership)
            return _answer(agent_settings.save(home, patch))
    except pickup.Refusal as exc:
        return exc.answer
    except agent_settings.Unreadable:
        return {"status": "failed", "reason": "unreadable"}
    except agent_settings.Invalid as exc:
        return {"status": "attention", "reason": str(exc)}
    except (OSError, sqlite3.Error):
        return {"status": "failed", "reason": "persistence_failed"}


@router.get("/agent-settings/efforts")
def efforts(response: Response, home: Home, provider: str = "", model: str = ""):
    """The reasoning levels Hermes sends on this model's route (``route_supported_efforts``);
    ``efforts: null`` when this Hermes cannot say."""
    response.headers["Cache-Control"] = "no-store"
    if home is None:
        return UNAVAILABLE
    return {"status": "ok", "efforts": agent_settings.supported_efforts(provider, model, home=home)}


@router.post("/agent-settings/efforts")
def efforts_each(response: Response, home: Home, asked: Annotated[dict[str, Any], Body()]):
    """The same answer for many models in one request: ``{"models": [{"provider", "model"}, ...]}``
    gives ``efforts`` as a list in that order, each the levels or null."""
    response.headers["Cache-Control"] = "no-store"
    if home is None:
        return UNAVAILABLE
    models = asked.get("models")
    if not (isinstance(models, list) and len(models) <= EFFORTS_AT_ONCE and all(
            isinstance(row, dict) and isinstance(row.get("provider"), str)
            and isinstance(row.get("model"), str) for row in models)):
        return {"status": "attention", "reason": "invalid_request"}
    pairs = [(row["provider"], row["model"]) for row in models]
    return {"status": "ok", "efforts": agent_settings.supported_efforts_each(pairs, home=home)}
