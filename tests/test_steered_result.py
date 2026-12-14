"""A result whose turn took a steered message is held for Retry, never accepted (ADR 004,
decided 2026-12-08 with ticket 02): through the board's own routes, with native admission and
a stand-in chat."""

import pytest
from fake_chat import FakeChat, FakeCron, handback
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import wait_for
from test_resume_first import Board
from test_two_macs import LOW, reminder
from test_two_macs import world as world

from reminders_kanban.api import attention, delegation, recovery
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import STEERED_RESULT, TaskControl, board
from reminders_kanban.execution.admission import Admission
from reminders_kanban.execution.runner import STEERED_RETRY


@pytest.fixture
def routes(world, monkeypatch):
    mac = world("Studio", [reminder("a", "Paint the shed")], owner=LOW)
    chats = FakeChat()
    mac.admission = Admission(mac.home, chats=chats, cron=FakeCron())
    mac.restart(control_factory=TaskControl)
    monkeypatch.setattr("reminders_kanban.workflow.delegation.mac_name", lambda: mac.name)
    monkeypatch.setattr("reminders_kanban.execution.runner.POLL", 0.01)
    app = FastAPI()
    for part in (attention, delegation, recovery):
        app.include_router(part.router)
    app.dependency_overrides[service] = lambda: mac.d
    with TestClient(app) as client:
        b = Board(mac, chats, client)
        assert b.act("activate")["status"] == "ok"
        b.ready("a")
        b.act("tick")
        yield b
    chats.release_all()


def card(b):
    """The task as the board's read shows it, with no tick in between."""
    return next(t for t in b.client.get("/delegation").json()["tasks"]
                if t.get("task_id") == b.task("a"))


def status(b):
    with b.mac.admission.reading() as conn:
        return board.get_task(conn, b.task("a")).status


def steer(b, text="Use red"):
    """The person queues a message behind the running turn and steers it in; the turn takes it."""
    chat = b.chat("a")
    wait_for(lambda: "started" in b.chats.statuses(chat))
    b.chats.steer_in_desktop(b.chats.type(chat, text))


def accept(b, **named):
    """A direct call to the accept route, as a popup that still shows Accept would make."""
    return b.client.post("/delegation/actions", json=dict(
        named, action="accept", expected=b.mac.snap("a"))).json()


def held(b):
    """The card holds the result with Retry in Accept's place, and says why."""
    seen = card(b)
    assert seen["state"] == "result" and seen["required_action"] == "retry", seen
    refused = seen["accept_refused"]
    assert refused["reason"] == STEERED_RESULT and refused["kind"] == "retry"
    return refused["run_id"]


def never_accepted(b, *runs):
    for named in ({}, *({"run_id": run} for run in runs)):
        answer = accept(b, **named)
        assert answer["status"] in ("attention", "conflict"), answer
        assert status(b) == "review" and not b.mac.snap("a")["completed"]
        assert not b.mac.row("a")["accepted"]


def test_a_result_handed_back_after_a_steer_shows_retry_from_the_first_read(routes):
    b = routes
    steer(b)
    b.hand_back("a", summary="Blue")
    run = held(b)  # before any tick, and before anyone pressed Accept
    assert accept(b, run_id=run) == {"status": "attention", "reason": STEERED_RESULT}
    never_accepted(b, run)
    b.act("tick")
    assert held(b) == run and b.mac.row("a")["accept_refused"]["run_id"] == run
    # Retry asks the same chat for a result that covers every message; that one is accepted.
    chat = b.chat("a")
    answer = b.client.post("/recovery/actions", json=dict(
        action="retry", source_id=b.mac.snap("a")["id"], run_id=run)).json()
    assert answer["status"] == "ok", answer
    wait_for(lambda: b.chats.last(chat) == STEERED_RETRY)
    assert b.chat("a") == chat
    b.hand_back("a", summary="Red")
    seen = card(b)
    assert seen["state"] == "result" and seen["required_action"] == "review"
    assert seen["accept_refused"] is None
    assert accept(b)["status"] == "ok" and b.mac.snap("a")["completed"]


def test_a_popup_still_showing_accept_cannot_take_a_result_steered_since(routes):
    """The result shows while its turn winds down, and the popup offers Accept for that run.
    A message is then steered into that turn. Whenever the stale popup's Accept arrives, nothing
    is accepted, and the card ends holding the result with Retry."""
    b = routes
    chat = b.chat("a")
    wait_for(lambda: "started" in b.chats.statuses(chat))
    assert handback(b.mac.home, chat, b.chats, summary="Blue")["ok"]
    shown = card(b)
    assert shown["state"] == "result" and shown["required_action"] == "review"
    with b.mac.admission.reading() as conn:
        first = board.list_runs(conn, b.task("a"))[-1].id
    steer(b)
    never_accepted(b, first)  # while Hermes hands the message over
    b.chats.finish(chat)
    wait_for(lambda: not b.chats.busy(chat))
    never_accepted(b, first)  # once the turn took it, before the board looked again
    b.act("tick")
    wait_for(lambda: status(b) == "review")
    run = held(b)
    never_accepted(b, first, run)


def test_ask_for_changes_still_works_on_a_held_result(routes):
    b = routes
    steer(b)
    b.hand_back("a", summary="Blue")
    held(b)
    chat = b.answer("a", action="request_changes", text="Two coats please")
    b.act("tick")
    wait_for(lambda: b.chats.last(chat) == "Two coats please")
    b.hand_back("a", summary="Red, two coats")
    assert card(b)["required_action"] == "review"
    assert accept(b)["status"] == "ok" and b.mac.snap("a")["completed"]
