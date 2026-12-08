"""Undo for a repeating reminder marked done here (#221), against a helper that does what
EventKit was seen to do: the reminder keeps its id and moves on, one completed copy keeps the old
date."""
import copy
import json
import sqlite3
from uuid import uuid4

import pytest

from reminders_kanban.api.human import Action, Human
from reminders_kanban.reminders import helper


def day(n, hour=None):
    return {"year": 2030, "month": 3, "day": n, "hour": hour, "minute": None, "second": None,
            "timeZone": None, "calendar": "gregorian", "isLeapMonth": None}


SOURCE = {
    "id": "one", "externalId": "one", "calendarId": "list", "calendarTitle": "Test",
    "title": "Water plants", "notes": None, "url": None, "location": None, "priority": 0,
    "completed": False, "created": "2030-01-01T00:00:00Z", "modified": "m1", "completedAt": None,
    "start": day(1, 0), "due": day(1), "alarms": [], "rules": [{"frequency": 0, "interval": 1}],
}


@pytest.fixture
def world(tmp_path, monkeypatch):
    store = {"one": copy.deepcopy(SOURCE)}
    calls = []
    plain = {"undoable": True}

    def call(op, **kw):
        calls.append(op)
        if op == "lists":
            return [{"id": "list", "title": "Test", "writable": True}]
        if op in {"read_many", "completion-read"}:
            return copy.deepcopy(list(store.values()))
        if op == "read":
            if kw["id"] not in store:
                raise helper.HelperError("not_found", "gone")
            return copy.deepcopy(store[kw["id"]])
        if op == "complete-occurrence":
            before = kw["expected"]
            store["copy"] = {**before, "id": "copy", "externalId": "copy", "completed": True,
                             "completedAt": "2030-03-01T09:00:00Z", "rules": [], "modified": "c1"}
            store["one"] = {**before, "due": day(2), "start": day(2, 0), "modified": "m2"}
            receipt = {"saved": True, "rows": copy.deepcopy(list(store.values()))}
            if plain["undoable"]:
                receipt["undo"] = {"after": copy.deepcopy(store["one"]),
                                   "copy": copy.deepcopy(store["copy"])}
            return receipt
        if op == "undo-completion":
            if store.get("copy") != kw["copy"] or store["one"] != kw["after"]:
                raise helper.HelperError("conflict", "changed", current=store["one"])
            del store["copy"]
            store["one"] = {**kw["before"], "modified": "m3"}
            return copy.deepcopy(store["one"])
        raise AssertionError(op)

    monkeypatch.setattr(helper, "run", call)
    human = Human(tmp_path, call=call)
    with human.store.locked() as db:
        state = human.store.read(db)
        state["selected_list_ids"] = ["list"]
        state["selection_saved"] = True
        human.store.save(db, state)
    return human, store, calls, plain


def act(kind, expected=None, operation_id=None, **fields):
    return Action(operation_id=operation_id or str(uuid4()),
                  action=kind, expected=copy.deepcopy(expected), fields=fields)


def mark_done(human, store):
    done = human.apply(act("complete", store["one"]))
    assert done["status"] == "ok"
    return done


def test_undo_puts_the_date_back_removes_only_that_copy_and_keeps_in_progress(world):
    human, store, calls, _ = world
    assert human.apply(act("progress", store["one"], column="In progress"))["status"] == "ok"
    done = mark_done(human, store)
    assert done["undo"] is True and done["current"] == store["one"]  # what the undo names
    assert human.board()["cards"][0]["column"] == "To do"  # rolled on to the next date

    request = act("undo", store["one"], completion=done["operation_id"])
    undone = human.apply(request)
    assert undone["status"] == "ok" and undone["column"] == "In progress"
    assert "copy" not in store and store["one"] == {**SOURCE, "modified": "m3"}
    assert [c["column"] for c in human.board()["cards"]] == ["In progress"]
    # Replaying the same request answers from the record and never writes again.
    assert human.apply(request) == undone
    assert calls.count("undo-completion") == 1


def test_a_completion_the_helper_could_not_put_back_offers_no_undo(world):
    human, store, calls, plain = world
    plain["undoable"] = False  # a count-ended repeat, a fixed-time alarm or the last time
    done = mark_done(human, store)
    assert done["undo"] is False
    result = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert result["status"] == "undo_unavailable"
    assert "undo-completion" not in calls and "copy" in store


def test_only_a_completion_of_this_reminder_can_be_undone(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    for fields in ({"completion": "never-sent"}, {"completion": done["operation_id"], "x": 1}, {}):
        result = human.apply(Action(operation_id=str(uuid4()), action="undo",
                                    expected=copy.deepcopy(store["one"]), fields=fields))
        assert result["status"] == "undo_unavailable"
    assert "undo-completion" not in calls


def test_a_reminder_hermes_has_had_is_not_undone_here(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    with sqlite3.connect(human.home / "reminders-kanban/delegation.sqlite3") as db:
        db.execute("CREATE TABLE delegated (source TEXT PRIMARY KEY, state TEXT)")
        db.execute("INSERT INTO delegated VALUES ('one', '{}')")
    result = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert result["status"] == "undo_unavailable"
    assert "undo-completion" not in calls and "copy" in store


def test_a_run_hermes_stopped_bars_undo_until_run_again_and_accepted(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    runs = human.home / "reminders-kanban/current-occurrences.sqlite3"
    with sqlite3.connect(runs) as db:
        db.execute("CREATE TABLE delegated (source TEXT PRIMARY KEY, state TEXT)")
        # Stopped and its claim taken off: nothing in the reminder says Hermes had it.
        db.execute("INSERT INTO delegated VALUES ('k1', ?)", (json.dumps(
            {"key": "k1", "status": "stopped", "expected": {"id": "one"}}),))
    result = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert result["status"] == "undo_unavailable"
    assert "undo-completion" not in calls and "copy" in store
    with sqlite3.connect(runs) as db:
        # Run again replaced it, and that run was accepted: both are history (occurrences.js).
        db.execute("INSERT INTO delegated VALUES ('k2', ?)", (json.dumps(
            {"key": "k2", "status": "done", "rerun_of": "k1", "expected": {"id": "one"}}),))
    assert human.apply(act("undo", store["one"], completion=done["operation_id"]))["status"] == "ok"


def test_a_reminder_changed_since_it_was_marked_done_is_refused_before_writing(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    seen = copy.deepcopy(store["one"])
    store["one"]["title"] = "Water plants twice"  # edited on the phone
    result = human.apply(act("undo", seen, completion=done["operation_id"]))
    assert result["status"] == "conflict" and result["reason"] == "changed_since_done"
    store["one"]["title"] = "Water plants"
    store["one"]["modified"] = "m9"
    result = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert result["status"] == "conflict" and result["reason"] == "changed_since_done"
    assert "undo-completion" not in calls and "copy" in store


def test_a_copy_changed_since_is_refused_by_the_helper(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    store["copy"]["notes"] = "synced from another device"
    result = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert result["status"] == "conflict" and result["reason"] == "changed_since_done"
    assert "copy" in store and store["one"]["due"] == day(2)
    # Refused before any write: the board is not left waiting on it.
    assert human.apply(act("progress", store["one"], column="In progress"))["status"] == "ok"


def test_undoing_twice_with_new_requests_never_writes_twice(world):
    human, store, calls, _ = world
    done = mark_done(human, store)
    assert human.apply(act("undo", store["one"], completion=done["operation_id"]))["status"] == "ok"
    again = human.apply(act("undo", store["one"], completion=done["operation_id"]))
    assert again["status"] == "conflict"
    assert calls.count("undo-completion") == 1


@pytest.mark.parametrize("landed", [True, False])
def test_an_unanswered_undo_settles_from_fresh_reads(world, landed):
    human, store, calls, _ = world
    human.running = lambda request: False
    human.grace = 0
    done = mark_done(human, store)
    real = human.call

    def lost(op, **kw):
        if op == "undo-completion":
            if landed:
                real(op, **kw)
            raise helper.HelperError("uncertain", "no answer", request="/tmp/rk-request.json")
        return real(op, **kw)

    human.call = lost
    request = act("undo", store["one"], completion=done["operation_id"])
    assert human.apply(request)["status"] == "uncertain"
    human.call = real
    settled = human.apply(request)
    assert settled["status"] == ("ok" if landed else "not_saved")
    assert ("copy" in store) is not landed
