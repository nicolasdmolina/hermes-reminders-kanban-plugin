"""One-off and repeating work share one queue (#200): a free slot goes to the task the queue
puts first, whichever owner ticks first, through the board's routes with native admission."""

import pytest
from fake_chat import FakeChat, FakeCron
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_resume_first import Board
from test_two_macs import LOW, reminder
from test_two_macs import world as world

from reminders_kanban.api import attention, delegation
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import TaskControl, board
from reminders_kanban.execution.admission import Admission

ROWS = [reminder("a", "Pick a poster color"), reminder("b", "Plan the trip"),
        reminder("r", "Water the plants", "Balcony", repeats=True)]


@pytest.fixture
def mixed(world, monkeypatch):
    mac = world("Studio", ROWS, owner=LOW)
    chats = FakeChat()
    mac.admission = Admission(mac.home, chats=chats, cron=FakeCron())
    mac.restart(control_factory=TaskControl)
    monkeypatch.setattr("reminders_kanban.workflow.delegation.mac_name", lambda: mac.name)
    monkeypatch.setattr("reminders_kanban.execution.runner.POLL", 0.01)
    app = FastAPI()
    app.include_router(attention.router)
    app.include_router(delegation.router)
    app.dependency_overrides[service] = lambda: mac.d
    with TestClient(app) as client:
        b = Board(mac, chats, client)
        assert b.act("activate")["status"] == "ok"
        yield b
    chats.release_all()


def names(mac):
    tasks = {mac.row(rid)["task_id"]: rid for rid in "ab"}
    tasks.update({r["task_id"]: "r" for r in mac.o.preview()["tasks"] if r.get("task_id")})
    return tasks


def running(mac):
    with mac.admission.reading() as conn:
        return {rid for task, rid in names(mac).items()
                if board.get_task(conn, task).status == "running"}


@pytest.mark.parametrize("first", ["one_off", "recurring"])
def test_a_free_slot_goes_to_the_older_task_whichever_owner_ticks_first(mixed, first):
    b, mac = mixed, mixed.mac
    b.act("maximum", maximum=1)
    b.ready("a")
    b.act("tick")
    assert mac.occ("ready", "r")["status"] == "ok"
    b.ready("b")
    b.hand_back("a", summary="Poster done")
    queue = [(names(mac)[q["task_id"]], q["reason"]) for q in mac.admission.observe()["queue"]]
    assert queue == [("r", None), ("b", "board_capacity")]
    for owner in ([mac.d, mac.o] if first == "one_off" else [mac.o, mac.d]):
        owner.apply("tick")
    assert running(mac) == {"r"}
