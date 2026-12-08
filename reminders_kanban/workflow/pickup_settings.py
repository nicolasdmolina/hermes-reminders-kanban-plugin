"""Read and edit the selected pickup Mac's settings from another board."""

import sqlite3

from reminders_kanban import agent_settings
from reminders_kanban.claims import classify
from reminders_kanban.execution import UnsupportedControl
from reminders_kanban.reminders.helper import HelperError
from reminders_kanban.workflow import pickup

FIELDS = {
    "settings": (),
    "efforts": ("provider", "model"),
    "save_settings": ("revision", "patch"),
    "maximum": ("revision", "maximum"),
}


def _owner_revision(db, owner):
    state = pickup.guard(db, owner)
    if not state["peer"]:
        raise pickup.Refusal("not_paired")
    return state["revision"]


def _board_options(owner, settings):
    with owner.setup.connection() as db:
        board = owner.setup.read(db)
    selected = board["selected_list_ids"]
    if not selected:
        return [], 0
    names = {row["id"]: row["title"] for row in board.get("lists", ()) if row.get("writable")}
    if not set(selected).issubset(names):
        names = {row["id"]: row["title"] for row in owner.call("lists") if row["writable"]}
    if not set(selected).issubset(names):
        return None, None
    lists = [{"id": key, "title": names[key]} for key in selected]
    if not board.get("observed_at"):
        return lists, None
    picked = set(selected)
    if settings["pickup_lists"] is not None:
        picked.intersection_update(settings["pickup_lists"])
    label = owner._ready_label()
    count = 0
    for card in board["cards"]:
        source = card["source"]
        if owner._pickup_candidate(source, picked, label):
            claims = classify(source.get("notes"), owner.install, owner.links.known, owner.mac)
            if not claims["foreign"]:
                count += 1
    return lists, count


def _limits(owner):
    try:
        limits = owner.admission.observe()
        return {key: limits[key] for key in ("board_maximum", "effective_limit", "running")}
    except (UnsupportedControl, sqlite3.Error, OSError, KeyError):
        return None


def _read(owner, method, params):
    if method == "efforts":
        provider, model = params["provider"], params["model"]
        if not isinstance(provider, str) or not isinstance(model, str):
            raise pickup.Refusal("invalid_request")
        return {"efforts": agent_settings.supported_efforts(provider, model, home=owner.home)}
    settings = agent_settings.read(owner.home, strict=True)
    try:
        lists, count = _board_options(owner, settings)
    except (HelperError, sqlite3.Error, OSError, ValueError, KeyError):
        lists, count = None, None
    return {"settings": settings, "lists": lists, "ready_count": count,
            "limits": _limits(owner)}


def call(owner, method, params):
    try:
        if method in ("settings", "efforts"):
            with owner.store.connection() as db:
                generation = _owner_revision(db, owner)
                data = _read(owner, method, params)
                if _owner_revision(db, owner) != generation:
                    raise pickup.Refusal("stale_revision")
                return {"status": "ok", "revision": generation, **data}
        with owner.store.locked() as db:
            generation = _owner_revision(db, owner)
            if params["revision"] != generation:
                raise pickup.Refusal("stale_revision")
            if method == "maximum":
                maximum = params["maximum"]
                if type(maximum) is not int or not 1 <= maximum < 2**53:
                    raise pickup.Refusal("invalid_maximum", "attention")
                owner.admission.set_maximum(maximum)
                return {"status": "ok", "limits": _limits(owner)}
            patch = params["patch"]
            if not isinstance(patch, dict) or not patch:
                raise pickup.Refusal("invalid_request")
            saved = agent_settings.save(owner.home, patch, board_lists=owner._selected)
            return {"status": "ok", **saved}
    except agent_settings.Unreadable:
        return {"status": "failed", "reason": "unreadable"}
    except agent_settings.Invalid as exc:
        return {"status": "attention", "reason": str(exc)}
    except UnsupportedControl as exc:
        return {"status": "attention", "reason": str(exc)}
