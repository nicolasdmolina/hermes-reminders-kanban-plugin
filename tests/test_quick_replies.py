"""Quick replies (#155, #171): a question's choices reach the board on its attention entry, and
picking one is an ordinary reply through the board's own routes."""

from uuid import uuid4

import pytest
from test_execution import wait_for
from test_resume_first import routes as routes
from test_resume_first import world as world

from reminders_kanban.execution import TaskControl


def asked(b, rid):
    task = b.task(rid)
    return next(t for t in b.client.get("/attention").json()["tasks"]
                if t["task_id"] == task)["attention"]


def test_a_picked_choice_is_the_reply_and_the_task_resumes(routes):
    b = routes
    b.ready("a")
    b.act("tick")
    b.hand_back("a", question="Which blue?", choices=["Navy", "Teal"])
    attention = asked(b, "a")
    assert attention["kind"] == "question"
    assert attention["payload"] == {"kind": "needs_input", "reason": "Which blue?",
                                    "choices": ["Navy", "Teal"]}

    chat = b.answer("a", text="Teal")
    b.act("tick")
    wait_for(lambda: b.chats.chats[chat]["messages"][-1] == "Teal")
    assert b.running() == {"a"}


def test_a_question_without_choices_reaches_the_board_as_before(routes):
    b = routes
    b.ready("a")
    b.act("tick")
    b.hand_back("a", question="Which blue?")
    assert "choices" not in asked(b, "a")["payload"]


def test_a_picked_choice_whose_send_failed_is_sent_again_once(routes, monkeypatch):
    """The app's Retry on a picked choice (#171) resends the same key and text (nextSubmission):
    a send cut off before Hermes had it goes through, and a send whose answer was lost after it
    went through is the same receipt, never a second reply."""
    b = routes
    b.ready("a")
    b.act("tick")
    b.hand_back("a", question="Which blue?", choices=["Navy", "Teal"])
    pick = dict(key=str(uuid4()), task_id=b.task("a"), token=asked(b, "a")["token"],
                action="reply", text="Teal")

    # Cut off before Hermes had the reply: the app saw no answer and offers Retry.
    comment = TaskControl.comment

    def cut_off(*args):
        raise ConnectionError("connection lost")
    monkeypatch.setattr(TaskControl, "comment", cut_off)
    with pytest.raises(ConnectionError):
        b.client.post("/attention/submissions", json=pick)
    monkeypatch.setattr(TaskControl, "comment", comment)

    sent = b.client.post("/attention/submissions", json=pick).json()
    assert sent["status"] == "submitted"
    # That answer lost too: the same pick again is the same receipt.
    assert b.client.post("/attention/submissions", json=pick).json() == sent
    # A new key can't answer the same question twice.
    again = b.client.post("/attention/submissions",
                          json=dict(pick, key=str(uuid4()), text="Navy")).json()
    assert again["reason"] == "attention_already_submitted"

    chat = b.chat("a")
    b.act("tick")
    wait_for(lambda: b.chats.chats[chat]["messages"][-1] == "Teal")
    assert b.chats.chats[chat]["messages"].count("Teal") == 1
    assert "Navy" not in b.chats.chats[chat]["messages"]
