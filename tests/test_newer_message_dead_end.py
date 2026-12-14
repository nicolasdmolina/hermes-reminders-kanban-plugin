"""A message queued behind a handback either answers the task or leaves a result to update."""

from uuid import uuid4

import pytest
from fake_chat import FakeChat, FakeCron, handback
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import wait_for
from test_resume_first import Board
from test_two_macs import LOW, reminder
from test_two_macs import world as world

from reminders_kanban.api import attention, delegation, occurrence, recovery, recurring
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import TaskControl, board, runner, typed
from reminders_kanban.execution.admission import Admission


class RecurringBoard(Board):
    def task(self, rid):
        return self.mac.row(rid, service=self.mac.o)["task_id"]


@pytest.fixture
def routes(world, monkeypatch, request):
    repeats = getattr(request, "param", False)
    mac = world("Studio", [
        reminder("a", "Pick a poster color", repeats=repeats),
        reminder("b", "Sketch a layout"),
    ], owner=LOW)
    chats = FakeChat()
    mac.admission = Admission(mac.home, chats=chats, cron=FakeCron())
    mac.restart(control_factory=TaskControl)
    monkeypatch.setattr("reminders_kanban.workflow.delegation.mac_name", lambda: mac.name)
    monkeypatch.setattr("reminders_kanban.execution.runner.POLL", 0.01)
    app = FastAPI()
    for part in (attention, delegation, occurrence, recovery, recurring):
        app.include_router(part.router)
    app.dependency_overrides[service] = lambda: mac.d
    app.dependency_overrides[occurrence.service] = lambda: mac.o
    try:
        with TestClient(app) as client:
            b = (RecurringBoard if repeats else Board)(mac, chats, client)
            b.act("activate")
            if repeats:
                assert mac.occ("every", "a")["status"] == "ok"
            else:
                b.ready("a")
                b.act("tick")
            yield b
    finally:
        chats.release_all()


def card(b, path="/delegation"):
    return next(t for t in b.client.get(path).json()["tasks"] if t.get("task_id") == b.task("a"))


def status(b):
    with b.mac.admission.reading() as conn:
        return board.get_task(conn, b.task("a")).status


def accept(b, **fields):
    return b.client.post("/delegation/actions", json=dict(
        action="accept", expected=b.mac.snap("a"), **fields)).json()


def retry(b, run_id):
    return b.client.post("/recovery/actions", json=dict(
        action="retry", source_id=b.mac.snap("a")["id"], run_id=run_id)).json()


def queued_behind_a_handback(b):
    chat = b.chat("a")
    wait_for(lambda: "started" in b.chats.statuses(chat))
    sent = typed.send(b.mac.admission, b.task("a"), key=str(uuid4()), text="Actually, use red")
    assert sent["state"] == "queued", sent
    assert "not final" in handback(b.mac.home, chat, b.chats, summary="Blue")["message"]
    b.chats.finish(chat)
    entry = next(e for e in b.chats.entries(chat) if e["admission_id"] == sent["id"])
    wait_for(lambda: entry["status"] == "started")
    return chat


def failed_handback(b, ending="silent", path="/delegation"):
    chat = queued_behind_a_handback(b)
    b.chats.finish(chat, error="model error" if ending == "failed" else None)
    wait_for(lambda: status(b) == "blocked")
    wait_for(lambda: not card(b, path)["recovery"]["occupied"])
    return chat, card(b, path)["recovery"]["run_id"]


def test_a_queued_popup_message_answered_in_plain_words_is_the_result(routes):
    b = routes
    chat = queued_behind_a_handback(b)
    b.chats.answer(chat, "Red it is.")
    b.chats.finish(chat)
    wait_for(lambda: status(b) == "review")
    seen = card(b)
    assert seen["state"] == "result" and seen["required_action"] == "review", seen
    assert accept(b)["status"] == "ok"
    assert b.mac.snap("a")["completed"]


@pytest.mark.parametrize("ending", ["failed", "silent"])
def test_a_queued_popup_message_whose_turn_gives_no_answer_still_offers_retry(routes, ending):
    b = routes
    chat, stale_run = failed_handback(b, ending)
    for path in ("/delegation", "/attention"):
        assert card(b, path)["required_action"] == "retry"
    accept(b, run_id=stale_run)
    assert not b.mac.row("a")["accepted"] and not b.mac.snap("a")["completed"]
    assert retry(b, stale_run + 1)["status"] == "attention"
    b.act("tick")
    assert card(b)["required_action"] == "retry"
    assert len(b.chats.entries(chat)) == 2 and not b.mac.snap("a")["completed"]

    assert retry(b, stale_run)["status"] == "ok"
    wait_for(lambda: len(b.chats.entries(chat)) == 3)
    assert b.chat("a") == chat and len(b.chats.chats) == 1
    assert b.chats.entries(chat)[-1]["text"] == (
        runner.UPDATE_RESULT + "\n\nMessage from the person:\nActually, use red"
    )
    assert retry(b, stale_run)["status"] == "attention"

    b.hand_back("a", summary="Red")
    result = card(b, "/attention")
    assert result["state"] == "result" and result["required_action"] == "review"
    assert result["history"]["summary"] == "Red"
    assert result["attention"]["run_id"] != stale_run
    assert accept(b, run_id=stale_run)["status"] == "conflict"
    assert not b.mac.snap("a")["completed"]
    assert accept(b)["status"] == "ok" and b.mac.snap("a")["completed"]
    with b.mac.admission.reading() as conn:
        assert not any("Verified previous attempt effects" in c.body
                       for c in board.list_comments(conn, b.task("a")))


def test_retry_never_creates_a_chat_when_the_original_is_deleted_at_dispatch(routes):
    b = routes
    chat, stale_run = failed_handback(b)
    assert card(b)["required_action"] == "retry"

    def delete_after_attach(attached):
        assert attached == chat
        b.chats.delete(chat)

    b.chats.on_begin = delete_after_attach
    assert retry(b, stale_run)["status"] == "ok"
    assert b.chat("a") == chat and len(b.chats.chats) == 1
    assert len(b.chats.entries(chat)) == 2 and not b.mac.snap("a")["completed"]


def test_retry_recovers_the_exact_native_message_even_if_it_never_appears_in_the_chat(routes):
    b = routes
    chat, stale_run = failed_handback(b, ending="failed")
    b.chats.chats[chat]["messages"].remove("Actually, use red")
    assert retry(b, stale_run)["status"] == "ok"
    assert "Actually, use red" in b.chats.entries(chat)[-1]["text"]
    assert len(b.chats.chats) == 1 and b.chat("a") == chat


def test_a_failed_turn_without_a_handback_still_needs_reconciliation(routes):
    b = routes
    chat = b.chat("a")
    wait_for(lambda: "started" in b.chats.statuses(chat))
    b.chats.finish(chat, error=runner.STALE)
    wait_for(lambda: status(b) == "blocked")
    failed = card(b)
    assert failed["required_action"] == "reconcile"
    assert retry(b, failed["recovery"]["run_id"])["status"] == "attention"
    b.act("tick")
    assert len(b.chats.entries(chat)) == 1


def test_an_older_blocked_handback_can_be_retried_using_its_recorded_admissions(routes):
    b = routes
    chat, stale_run = failed_handback(b)
    with b.mac.admission.serialized() as conn, board.write_txn(conn):
        conn.execute("UPDATE task_runs SET metadata=json_remove(metadata, '$.result_update') "
                     "WHERE id=?", (stale_run,))
    assert card(b)["required_action"] == "retry"
    assert retry(b, stale_run)["status"] == "ok"
    assert b.chats.entries(chat)[-1]["text"] == (
        runner.UPDATE_RESULT + "\n\nMessage from the person:\nActually, use red"
    )


def test_retry_is_refused_if_the_original_chat_is_already_gone(routes):
    b = routes
    chat, stale_run = failed_handback(b)
    b.chats.delete(chat)
    assert retry(b, stale_run)["status"] == "attention"
    assert card(b)["required_action"] == "reconcile"
    assert len(b.chats.chats) == 1 and len(b.chats.entries(chat)) == 2


@pytest.mark.parametrize("routes", [True], indirect=True)
def test_retry_updates_a_recurring_result_in_its_chat(routes):
    b = routes
    chat, stale_run = failed_handback(b, path="/occurrences")
    occurrence_id = card(b, "/occurrences")["key"]
    assert card(b, "/occurrences")["required_action"] == "retry"
    answer = b.client.post("/recurring/actions", json=dict(
        action="retry", occurrence_id=occurrence_id, run_id=stale_run)).json()
    assert answer["status"] == "ok", answer
    assert b.chats.entries(chat)[-1]["text"] == (
        runner.UPDATE_RESULT + "\n\nMessage from the person:\nActually, use red"
    )
    assert len(b.chats.chats) == 1 and not b.mac.snap("a")["completed"]


@pytest.mark.parametrize("change", ["deleted_chat", "edited_source"])
def test_an_authorized_result_update_rechecks_chat_and_source_when_pickup_resumes(routes, change):
    b = routes
    chat, stale_run = failed_handback(b)
    b.act("deactivate")
    assert retry(b, stale_run)["status"] == "ok"
    assert len(b.chats.entries(chat)) == 2

    if change == "deleted_chat":
        b.chats.delete(chat)
    else:
        source = b.mac.store.find("a")
        source["title"] = "Pick a different poster color"
        b.mac.store.touch(source)
    b.act("activate")
    b.act("tick")
    assert len(b.chats.chats) == 1 and len(b.chats.entries(chat)) == 2
    assert not b.mac.snap("a")["completed"]


def saved_reply(routes, monkeypatch, *, empty):
    b = routes
    chat = queued_behind_a_handback(b)
    admission_id = b.chats.entries(chat)[-1]["admission_id"]
    b.chats.answer(chat, "Hermes did not produce a response." if empty else "Red it is.")
    b.chats.finish(chat)
    wait_for(lambda: status(b) == "review")
    run_id = card(b, "/attention")["attention"]["run_id"]
    with b.mac.admission.serialized() as conn, board.write_txn(conn):
        conn.execute(
            "UPDATE task_runs SET metadata=json_remove(metadata, '$.handback.reply_validated') "
            "WHERE id=?", (run_id,),
        )
    monkeypatch.setattr(b.chats, "reply_status", lambda admission: {
        admission_id: "empty" if empty else "answered",
    }.get(admission, "unknown"))
    return chat, run_id


@pytest.mark.parametrize("attempt_accept", [False, True])
def test_a_saved_empty_turn_notice_offers_retry_before_a_tick(routes, monkeypatch, attempt_accept):
    b = routes
    chat, run_id = saved_reply(b, monkeypatch, empty=True)
    for path in ("/delegation", "/attention"):
        shown = card(b, path)
        assert shown["required_action"] == "retry"
        assert shown["accept_refused"]["run_id"] == run_id
    if attempt_accept:
        assert accept(b, run_id=run_id)["status"] == "attention"
        assert not b.mac.snap("a")["completed"] and not b.mac.row("a")["accepted"]
    assert retry(b, run_id)["status"] == "ok"
    assert "Actually, use red" in b.chats.entries(chat)[-1]["text"]
    b.hand_back("a", summary="Red")
    assert card(b, "/attention")["history"]["summary"] == "Red"
    assert accept(b)["status"] == "ok" and b.mac.snap("a")["completed"]


def test_a_saved_genuine_reply_remains_reviewable(routes, monkeypatch):
    b = routes
    _, run_id = saved_reply(b, monkeypatch, empty=False)
    assert card(b)["required_action"] == "review"
    assert accept(b, run_id=run_id)["status"] == "ok" and b.mac.snap("a")["completed"]


def test_checking_off_in_reminders_still_works_with_a_saved_empty_notice(routes, monkeypatch):
    b = routes
    saved_reply(b, monkeypatch, empty=True)
    source = b.mac.store.find("a")
    source["completed"] = True
    b.mac.store.touch(source)
    b.act("tick")
    assert b.mac.row("a")["accepted"] and status(b) == "done"


def test_an_inspection_receipt_cannot_restart_a_result_update_in_a_new_chat(routes):
    from reminders_kanban.execution.recovery import reconcile

    b = routes
    chat, stale_run = failed_handback(b)
    b.chats.delete(chat)
    row = reconcile(b.mac.d, b.mac.snap("a")["id"], run_id=stale_run,
                    evidence="I checked the old run.")
    assert row["recovery"]["reconciliation"] == "resolved"
    assert retry(b, stale_run)["status"] == "attention"
    b.act("tick")
    assert len(b.chats.chats) == 1 and len(b.chats.entries(chat)) == 2


def test_a_missing_message_asks_for_a_resend_instead_of_offering_retry(routes):
    b = routes
    chat = queued_behind_a_handback(b)
    b.chats.entries(chat)[-1]["payload"]["text"] = ""
    b.chats.finish(chat, error="model error")
    wait_for(lambda: status(b) == "blocked")
    shown = card(b)
    assert shown["required_action"] == "reconcile"
    assert shown["recovery"]["reason"] == runner.RESULT_MESSAGE_MISSING
    assert retry(b, shown["recovery"]["run_id"])["reason"] == runner.RESULT_MESSAGE_MISSING
    assert len(b.chats.entries(chat)) == 2


def test_a_saved_reply_without_positive_evidence_cannot_be_accepted(routes, monkeypatch):
    b = routes
    _, run_id = saved_reply(b, monkeypatch, empty=False)
    monkeypatch.setattr(b.chats, "reply_status", lambda _: "unknown")
    shown = card(b)
    assert shown["status"] == "failed" and shown["required_action"] == "reconcile"
    assert accept(b, run_id=run_id)["status"] == "attention"
    assert not b.mac.snap("a")["completed"]


def test_a_failed_attach_keeps_the_result_update_queued(routes):
    b = routes
    chat, run_id = failed_handback(b)
    b.chats.fail_resume = True
    assert retry(b, run_id)["status"] == "ok"
    with b.mac.admission.reading() as conn:
        assert [r.id for r in board.list_runs(conn, b.task("a"))] == [run_id]
    assert len(b.chats.entries(chat)) == 2

    b.chats.fail_resume = False
    b.act("tick")
    wait_for(lambda: len(b.chats.entries(chat)) == 3)
    assert b.chat("a") == chat
    b.hand_back("a", summary="Red")


def test_an_arriving_message_gets_its_turn_before_the_update_can_submit(routes):
    b = routes
    chat, run_id = failed_handback(b)
    b.chats.on_begin = lambda session: b.chats.type(session, "One more detail")
    assert retry(b, run_id)["status"] == "ok"
    assert [e["text"] for e in b.chats.entries(chat)[2:]] == ["One more detail"]


@pytest.mark.parametrize("ending", ["refused", "failed"])
def test_a_failed_result_update_keeps_its_original_pin_after_reconciliation(routes, ending):
    from reminders_kanban.execution.recovery import reconcile

    b = routes
    chat, run_id = failed_handback(b)
    if ending == "refused":
        b.chats.submit = "refuse"
    assert retry(b, run_id)["status"] == "ok"
    if ending == "failed":
        wait_for(lambda: "started" in b.chats.statuses(chat))
        b.chats.finish(chat, error="model error")
    wait_for(lambda: status(b) == "blocked")
    wait_for(lambda: not card(b)["recovery"]["occupied"])
    failed = card(b)["recovery"]
    assert failed["run_id"] != run_id
    assert failed["result_update"] == {
        "session_id": chat, "admission_id": b.chats.entries(chat)[1]["admission_id"],
    }
    entries = len(b.chats.entries(chat))
    b.chats.submit = "ok"
    b.chats.delete(chat)
    reconcile(b.mac.d, b.mac.snap("a")["id"], run_id=failed["run_id"],
              evidence="I checked the old attempt.")
    assert retry(b, failed["run_id"])["status"] == "attention"
    b.act("tick")
    assert len(b.chats.chats) == 1 and len(b.chats.entries(chat)) == entries


@pytest.mark.parametrize("arrives", ["while_attaching", "during_bookkeeping", "while_queued"])
@pytest.mark.parametrize("ending", ["answer", "silent", "failed"])
def test_a_new_desktop_message_replaces_the_queued_retry(routes, monkeypatch, arrives, ending):
    b = routes
    chat, run_id = failed_handback(b)
    text = "One more detail: use teal"
    if arrives == "while_attaching":
        b.chats.on_begin = lambda session: b.chats.type(session, text)
    elif arrives == "during_bookkeeping":
        start_run = board.start_run

        def start_with_a_message(conn, task, profile):
            new_run = start_run(conn, task, profile)
            b.chats.type(chat, text)
            return new_run

        monkeypatch.setattr(board, "start_run", start_with_a_message)
    else:
        b.act("deactivate")
    assert retry(b, run_id)["status"] == "ok"
    if arrives == "while_queued":
        b.chats.type(chat, text)
    wait_for(lambda: "started" in b.chats.statuses(chat))
    assert [e["text"] for e in b.chats.entries(chat)[2:]] == [text]

    if ending == "answer":
        b.chats.answer(chat, "Teal it is.")
    b.chats.finish(chat, error="model error" if ending == "failed" else None)
    wait_for(lambda: not b.chats.busy(chat))
    tick = b.act("tick")
    if arrives == "while_queued":
        assert tick["pickup_enabled"] is False
    if ending == "answer":
        wait_for(lambda: status(b) == "review")
        result = card(b, "/attention")
        assert result["required_action"] == "review"
        assert result["history"]["summary"] == "Teal it is."
    else:
        wait_for(lambda: status(b) == "blocked")
        wait_for(lambda: not card(b)["recovery"]["occupied"])
        failed = card(b)
        assert failed["required_action"] == "retry" and failed["recovery"]["run_id"] != run_id
    assert retry(b, run_id)["status"] == "attention"
    assert [e["text"] for e in b.chats.entries(chat)[2:]] == [text]


def test_a_failed_update_can_only_retry_the_same_message_in_the_same_chat(routes):
    b = routes
    chat, run_id = failed_handback(b)
    assert retry(b, run_id)["status"] == "ok"
    wait_for(lambda: "started" in b.chats.statuses(chat))
    b.chats.finish(chat, error="connection failed")
    wait_for(lambda: status(b) == "blocked")
    wait_for(lambda: not card(b)["recovery"]["occupied"])
    failed = card(b)["recovery"]

    assert retry(b, failed["run_id"])["status"] == "ok"
    assert b.chats.entries(chat)[-1]["text"] == b.chats.entries(chat)[-2]["text"]
    assert len(b.chats.chats) == 1
    b.hand_back("a", summary="Red")
    assert card(b)["required_action"] == "review"


def test_an_unconfirmed_result_update_is_never_sent_again(routes):
    b = routes
    chat, run_id = failed_handback(b)
    b.chats.submit = "late"
    assert retry(b, run_id)["status"] == "ok"
    assert len(b.chats.entries(chat)) == 2 and len(b.chats.begun) == 2

    b.act("tick")
    assert retry(b, run_id)["status"] == "attention"
    assert len(b.chats.entries(chat)) == 2 and len(b.chats.begun) == 2
    b.chats.commit_late()
    wait_for(lambda: len(b.chats.entries(chat)) == 3)
    b.hand_back("a", summary="Red")
    assert card(b)["required_action"] == "review"
    assert len(b.chats.chats) == 1 and len(b.chats.begun) == 2


def test_a_queued_result_update_follows_desktop_at_full_capacity(routes):
    b = routes
    chat, run_id = failed_handback(b)
    b.act("maximum", maximum=1)
    b.ready("b")
    b.act("tick")
    other = b.chat("b")
    wait_for(lambda: "started" in b.chats.statuses(other))
    assert retry(b, run_id)["status"] == "ok"
    assert status(b) == "scheduled" and len(b.chats.entries(chat)) == 2

    b.chats.type(chat, "Use teal")
    wait_for(lambda: "started" in b.chats.statuses(chat))
    b.chats.answer(chat, "Teal it is.")
    b.chats.finish(chat)
    wait_for(lambda: not b.chats.busy(chat))
    b.act("tick")
    wait_for(lambda: status(b) == "review")
    assert card(b, "/attention")["history"]["summary"] == "Teal it is."
    assert b.chats.statuses(other) == ["started"]
    assert [e["text"] for e in b.chats.entries(chat)[2:]] == ["Use teal"]
    assert len(b.chats.begun) == 2


@pytest.mark.parametrize("receipt", ["late", "gone_after_restart"])
def test_an_orphaned_result_update_waits_for_a_definite_admission_verdict(routes, monkeypatch,
                                                                       receipt):
    b = routes
    chat, run_id = failed_handback(b)
    runtime = b.mac.admission.runner
    monkeypatch.setattr(runtime, "_launch", lambda *_: None)
    monkeypatch.setattr(runner, "ORPHAN_LIMIT", 0)
    monkeypatch.setattr(runner, "ORPHAN_CHECK", 0)
    b.chats.submit = "late"
    assert retry(b, run_id)["status"] == "ok"

    b.act("tick")
    assert status(b) == "running"
    assert retry(b, run_id)["status"] == "attention"
    assert len(b.chats.entries(chat)) == 2 and len(b.chats.begun) == 2
    if receipt == "late":
        b.chats.commit_late()
        wait_for(lambda: "started" in b.chats.statuses(chat))
        b.act("tick")
        assert status(b) == "running"
        assert retry(b, run_id)["status"] == "attention"
        b.hand_back("a", summary="Red")
        assert card(b)["required_action"] == "review"
        assert len(b.chats.entries(chat)) == 3 and len(b.chats.begun) == 2
    else:
        b.chats.restart()
        b.act("tick")
        assert status(b) == "blocked"
        next_run = card(b)["recovery"]["run_id"]
        assert next_run != run_id
        b.chats.submit = "ok"
        assert retry(b, next_run)["status"] == "ok"
        assert b.chat("a") == chat and len(b.chats.entries(chat)) == 3
