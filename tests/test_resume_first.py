"""Answer keeps my place (#155, #26): a task the person answered resumes ahead of work that has
never started, through the board's own routes, with native admission and stand-in chats."""

from uuid import uuid4

import pytest
from fake_chat import FakeChat, FakeCron, handback
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import wait_for
from test_two_macs import LOW, reminder
from test_two_macs import world as world

from reminders_kanban.api import attention, delegation
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import TaskControl, board
from reminders_kanban.execution.admission import Admission

TITLES = {"a": "Pick a poster color", "b": "Plan the trip", "c": "Book the dentist",
          "d": "Renew the passport", "e": "Order printer ink"}


@pytest.fixture
def routes(world, monkeypatch):
    mac = world("Studio", [reminder(rid, title) for rid, title in TITLES.items()], owner=LOW)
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
        board_ = Board(mac, chats, client)
        assert board_.act("activate")["status"] == "ok"
        yield board_
    chats.release_all()


class Board:
    def __init__(self, mac, chats, client):
        self.mac, self.chats, self.client = mac, chats, client

    def act(self, action, rid=None, **fields):
        if rid:
            fields["expected"] = self.mac.snap(rid)
        answer = self.client.post("/delegation/actions", json=dict(fields, action=action)).json()
        assert answer["status"] == "ok", answer
        return answer

    def ready(self, *rids, resources=()):
        for rid in rids:
            self.act("ready", rid, resources=list(resources))

    def task(self, rid):
        return self.mac.row(rid)["task_id"]

    def chat(self, rid):
        with self.mac.admission.reading() as conn:
            return board.get_task(conn, self.task(rid)).session_id

    def running(self):
        """Which reminders have an attempt running now, read from the task store."""
        with self.mac.admission.reading() as conn:
            return {rid for rid in TITLES if self.mac.row(rid) and board.get_task(
                conn, self.task(rid)).status == "running"}

    def queue(self):
        """Ready for Agent as GET /delegation reports it: (reminder, wait reason, resumed)."""
        names = {self.task(rid): rid for rid in TITLES if self.mac.row(rid)}
        limits = self.client.get("/delegation").json()["limits"]
        return [(names[q["task_id"]], q["reason"], q["resumed"]) for q in limits["queue"]]

    def hand_back(self, rid, **args):
        """The running attempt asks a question or delivers a result, and its turn ends."""
        chat, task = self.chat(rid), self.task(rid)
        wait_for(lambda: "started" in self.chats.statuses(chat))
        assert handback(self.mac.home, chat, self.chats, **args)["ok"]
        self.chats.finish(chat)

        def quiet():
            with self.mac.admission.reading() as conn:
                return TaskControl(conn, self.mac.admission.kb)._workers_stopped(task)
        wait_for(lambda: not self.chats.busy(chat) and quiet())

    def answer(self, rid, action="reply", text="Navy"):
        task = self.task(rid)
        item = next(t for t in self.client.get("/attention").json()["tasks"]
                    if t["task_id"] == task)
        body = dict(key=str(uuid4()), task_id=task, token=item["attention"]["token"],
                    action=action, text=text)
        receipt = self.client.post("/attention/submissions", json=body).json()
        assert receipt["status"] == "submitted", receipt
        return self.chat(rid)


@pytest.mark.parametrize(("action", "handed"), [
    ("reply", {"question": "Navy or teal?"}),
    ("request_changes", {"summary": "Teal poster"}),
])
def test_an_answered_task_starts_before_older_work_once_a_slot_frees(routes, action, handed):
    b = routes
    b.act("maximum", maximum=1)
    b.ready("a", "b", "c")
    b.act("tick")
    assert b.running() == {"a"}
    b.hand_back("a", **handed)
    b.act("tick")  # the free slot goes to the oldest waiting work
    assert b.running() == {"b"}
    assert b.queue() == [("c", "board_capacity", False)]

    chat = b.answer("a", action)
    # At the maximum it waits, ahead of the older task that never started.
    assert b.running() == {"b"}
    assert b.queue() == [("a", "board_capacity", True), ("c", "board_capacity", False)]

    b.hand_back("b", summary="Trip planned")
    b.act("tick")
    assert b.running() == {"a"}
    wait_for(lambda: b.chats.chats[chat]["messages"][-1] == "Navy")
    assert b.queue() == [("c", "board_capacity", False)]


def test_a_slot_that_frees_mid_tick_still_goes_to_the_answered_task(routes, monkeypatch):
    b = routes
    b.act("maximum", maximum=1)
    b.ready("a", "b", "c")
    b.act("tick")
    b.hand_back("a", question="Navy or teal?")
    b.act("tick")
    b.answer("a")
    assert b.queue() == [("a", "board_capacity", True), ("c", "board_capacity", False)]

    own_pass, answered = b.mac.d._tick, b.mac.row("a")["key"]

    def then_free_a_slot(db, *, keys=None, **rest):
        result = own_pass(db, keys=keys, **rest)
        if keys == {answered}:  # after the answered task's own pass found no slot
            b.mac.admission.set_maximum(2)
        return result
    monkeypatch.setattr(b.mac.d, "_tick", then_free_a_slot)
    b.act("tick")
    assert b.running() == {"a", "b"}
    assert b.queue() == [("c", "board_capacity", False)]


def test_answered_tasks_resume_in_the_order_they_were_answered(routes):
    b = routes
    b.act("maximum", maximum=2)
    b.ready("a", "b", "c", "d", "e")
    b.act("tick")
    assert b.running() == {"a", "b"}
    b.hand_back("a", question="Navy or teal?")
    b.hand_back("b", question="Which week?")
    b.act("tick")
    assert b.running() == {"c", "d"}

    b.answer("b", text="The first week")
    b.answer("a")
    assert b.queue() == [("b", "board_capacity", True), ("a", "board_capacity", True),
                         ("e", "board_capacity", False)]
    b.hand_back("c", summary="Booked")
    b.act("tick")
    assert b.running() == {"b", "d"}
    b.hand_back("d", summary="Renewed")
    b.act("tick")
    assert b.running() == {"b", "a"}
    assert b.queue() == [("e", "board_capacity", False)]


def test_an_answered_task_still_waits_for_shared_work(routes):
    b = routes
    b.ready("a", resources=["account:poster-shop"])
    b.act("tick")
    b.hand_back("a", question="Navy or teal?")
    b.ready("b", resources=["account:poster-shop"])
    b.act("tick")
    assert b.running() == {"b"}

    b.answer("a")
    b.ready("c")
    b.act("tick")
    # Slots are free, but its shared account is busy: younger independent work goes first.
    assert b.running() == {"b", "c"}
    assert b.queue() == [("a", "resource_busy", True)]
    b.hand_back("b", summary="Ordered")
    b.act("tick")
    assert b.running() == {"a", "c"}


def test_only_the_task_that_starts_next_waits_without_a_reason(routes):
    b = routes
    b.act("maximum", maximum=1)
    b.ready("a", "b", "c", "d")
    b.act("tick")
    b.hand_back("a", summary="Poster done")
    # The slot is free before any pass: the board names one task, the one the pass starts.
    assert b.queue() == [("b", None, False), ("c", "board_capacity", False),
                         ("d", "board_capacity", False)]
    b.act("tick")
    assert b.running() == {"b"}
    assert b.queue() == [("c", "board_capacity", False), ("d", "board_capacity", False)]
