"""Every task state a link read can answer, and whether the popup gets a message box for it.

The popup's box follows the link read alone (``actions``, ``state``), so the list of states is
one file both sides read: ``ui/test/fixtures/link-states.json``. This module builds each state
in a real store and holds the backend to the file; ``ui/test/link-states.test.js`` holds the
popup to the same file. Only a task working in its chat is offered the Message Hermes box. One
Hermes has not started has none and takes no message (typing before Hermes starts is #254)."""

import json
from pathlib import Path

import pytest
import test_execution
from test_execution import hand, result_in_chat, running, settle, start, wait_for

from reminders_kanban.api import task_links
from reminders_kanban.execution import board, tools, typed
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution.admission import Admission
from reminders_kanban.links import Links
from reminders_kanban.runtime import board_for

world = test_execution.world
KEY = "key-0001"

SHARED = json.loads(
    (Path(__file__).parent.parent / "ui/test/fixtures/link-states.json").read_text())
STATES = {case["name"]: case for case in SHARED["states"]}


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def read(world, task):
    """The link read as the popup gets it, cut to what decides the box."""
    owner, link = Links(world.home).bind("r", f"o-{task}", board_for(world.home), task, "default")
    seen = Links(world.home).resolve(
        owner, link, lambda **binding: task_links.observe(**binding, home=world.home))
    assert seen["status"] == "resolved"
    assert "starting" not in seen
    return {name: seen[name] for name in ("state", "actions")}


def new(world):
    return world.control.create("op", "title", "Paint it", assignee="default")


def working(world):
    task = new(world)
    _, chat_id = start(world, task)
    running(world, chat_id)
    return task, chat_id


def waiting_for_a_start(world, admission, monkeypatch):
    task = new(world)
    admission.ready(task)
    return read(world, task)


def ready_not_parked(world, admission, monkeypatch):
    return read(world, new(world))


def chat_being_created(world, admission, monkeypatch):
    """``Runner.start`` commits the attempt before the chat exists. A link read takes no lock, so
    it can land in between: Hermes has the chat and the board has not bound it yet."""
    task, seen = new(world), []
    world.chats.on_begin = lambda chat_id: seen.append(read(world, task))
    start(world, task)
    world.chats.on_begin = None
    assert len(seen) == 1
    return seen[0]


def working_in_its_chat(world, admission, monkeypatch):
    return read(world, working(world)[0])


def first_prompt_not_confirmed(world, admission, monkeypatch):
    """The attempt's prompt went out and Hermes has not answered for it yet."""
    task = new(world)
    world.chats.submit = "late"
    start(world, task, run=False)
    return read(world, task)


def stop_still_clearing(world, admission, monkeypatch):
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 30)
    task, _ = working(world)
    world.chats.down = True
    assert not world.control.stop(task)["worker_stop_verified"]
    seen = read(world, task)
    world.chats.down = False
    return seen


def stop_gave_up(world, admission, monkeypatch):
    task, _ = working(world)
    world.chats.down = True
    assert not world.control.stop(task)["worker_stop_verified"]
    wait_for(lambda: world.control.stop_progress(task) != "stopping")
    seen = read(world, task)
    world.chats.down = False
    return seen


def could_not_start(world, admission, monkeypatch):
    task = new(world)
    world.chats.fail_create = True
    start(world, task, run=False)
    return read(world, task)


def answered_and_waiting_for_a_slot(world, admission, monkeypatch):
    task, chat_id = working(world)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    world.control.comment(task, "answer", "Navy")
    assert world.control.resume(task)
    return read(world, task)


def asked_a_question(world, admission, monkeypatch):
    task, chat_id = working(world)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    return read(world, task)


def handed_back_a_result(world, admission, monkeypatch):
    return read(world, result_in_chat(world)[0])


def failed(world, admission, monkeypatch):
    task, chat_id = working(world)
    settle(world, task, error="The model stopped answering.")
    return read(world, task)


def paused(world, admission, monkeypatch):
    task, _ = working(world)
    assert world.control.pause(task)
    return read(world, task)


def stopped(world, admission, monkeypatch):
    task, _ = working(world)
    assert world.control.stop(task)["worker_stop_verified"]
    return read(world, task)


def done(world, admission, monkeypatch):
    task, _ = result_in_chat(world)
    assert world.control.accept(task)
    return read(world, task)


BUILD = {
    "ready, not parked": ready_not_parked,
    "waiting for a start": waiting_for_a_start,
    "chat being created": chat_being_created,
    "working in its chat": working_in_its_chat,
    "first prompt not confirmed": first_prompt_not_confirmed,
    "stop still clearing": stop_still_clearing,
    "stop gave up": stop_gave_up,
    "could not start": could_not_start,
    "answered, waiting for a slot": answered_and_waiting_for_a_slot,
    "asked a question": asked_a_question,
    "handed back a result": handed_back_a_result,
    "failed": failed,
    "paused": paused,
    "stopped": stopped,
    "done": done,
}


# Every state ``TaskControl.observe`` and the link's own observer can name.
EVERY = {"ready", "active", "question", "result", "failed", "paused", "stopped", "done",
         "needs_reconciliation"}


def test_the_shared_list_names_every_state_the_backend_can_answer():
    assert set(STATES) == set(BUILD)
    assert {case["link"]["state"] for case in STATES.values()} == EVERY


@pytest.mark.parametrize("name", sorted(BUILD))
def test_the_link_read_answers_each_state_as_the_shared_list_says(
        name, world, admission, monkeypatch):
    assert BUILD[name](world, admission, monkeypatch) == STATES[name]["link"]


def test_only_a_task_working_in_its_chat_is_offered_a_message():
    """The Message Hermes box follows ``say`` alone: there while the task works in its chat,
    and never before Hermes has started it."""
    for case in STATES.values():
        assert ("say" in case["link"]["actions"]) == (case["box"] == "working"), case["name"]
    started = {case["name"] for case in STATES.values() if case.get("not_started")}
    assert started == {"ready, not parked", "waiting for a start", "chat being created",
                       "answered, waiting for a slot"}


class Crash(Exception):
    """The process dies here."""


def sent(world, admission, monkeypatch, name):
    """What a message sent through the API in this state is answered with: ``queued`` (in
    Hermes' own queue), or the refusal."""
    if name == "chat being created":
        # Sends and starts share the board's lock, so a send meets this state only after a
        # start died half way: the attempt is open and no chat is bound.
        task = new(world)

        def crash(chat_id):
            raise Crash

        world.chats.on_begin = crash
        with pytest.raises(Crash):
            start(world, task, run=False)
        world.chats.on_begin = None
    else:
        BUILD[name](world, admission, monkeypatch)
    [task] = [t.id for t in board.list_tasks(world.conn, include_archived=True)]
    world.chats.submit = "late" if name == "first prompt not confirmed" else "ok"
    try:
        row = typed.send(admission, task, key=KEY, text="Use red")
    except typed.Refused as refused:
        return refused.reason
    # An idle chat takes the message from its queue at once, maybe before the send reads it back.
    # One still working must leave it queued.
    if name != "working in its chat" and row["state"] == "running":
        return "queued"
    return row["state"]


@pytest.mark.parametrize("name", sorted(BUILD))
def test_a_message_sent_in_each_state_is_answered_as_the_shared_list_says(
        name, world, admission, monkeypatch):
    """Over every state: Hermes' own queue once the chat runs, a definite ``not_yet`` until
    Hermes shows the attempt's own prompt, and a definite refusal with nothing on record for a
    task Hermes has not started."""
    case = STATES[name]
    assert sent(world, admission, monkeypatch, name) == case["send"]
    [task] = [t.id for t in board.list_tasks(world.conn, include_archived=True)]
    if case.get("not_started") or case["send"] == "not_yet":
        assert case["send"] == ("closed" if case.get("not_started") else "not_yet")
        assert board.list_comments(world.conn, task) == [
            c for c in board.list_comments(world.conn, task) if c.author.endswith("answer")]
        assert world.chats.said == []
        assert all(not (run.metadata or {}).get("says")
                   for run in board.list_runs(world.conn, task))
