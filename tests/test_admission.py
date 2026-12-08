"""Ordered, bounded starts over the plugin's own store with stand-in Hermes chats."""

import time

import pytest
from fake_chat import FakeChat, handback

from reminders_kanban.execution import TaskControl, UnsupportedControl, board, runner
from reminders_kanban.execution.admission import DEFAULT_MAXIMUM, DEFER, Admission, profile_for


@pytest.fixture
def admission(tmp_path):
    chats = FakeChat()
    a = Admission(tmp_path / "home", chats=chats)
    runner._SWEPT.discard(str(a.path))
    yield a
    chats.release_all()


def new_task(a, key, resources=()):
    with a.serialized() as conn:
        task = TaskControl(conn, a.kb).create(key, f"[RK] {key}", "Synthetic",
                                              assignee="default")
    a.ready(task, resources=resources)
    return task


def settle(a, task):
    with a.serialized() as conn:
        chat = board.get_task(conn, task).session_id
        a.runner.chats.finish(chat)
        deadline = time.monotonic() + 5
        while (a.runner.chats.busy(chat)
               or any(board.run_in_flight(conn, run.id) for run in board.list_runs(conn, task))):
            assert time.monotonic() < deadline
            time.sleep(0.01)


def test_profiles_get_their_own_store(tmp_path):
    assert profile_for(tmp_path / ".hermes") == "default"
    assert profile_for(tmp_path / ".hermes/profiles/work") == "work"
    assert (Admission(tmp_path / ".hermes").path
            != Admission(tmp_path / ".hermes/profiles/work").path)


def test_fifo_resources_and_maximum(admission):
    a = admission
    ids = [new_task(a, str(i), ["shared"] if i < 2 else []) for i in range(4)]
    assert a.observe()["board_maximum"] == DEFAULT_MAXIMUM
    a.set_maximum(2)
    result = a.admit()
    assert [s["task_id"] for s in result["started"]] == [ids[0], ids[2]]
    assert result["running"] == 2
    assert result["queue"] == [
        {"task_id": ids[1], "reason": "resource_busy", "resumed": False},
        {"task_id": ids[3], "reason": "board_capacity", "resumed": False}]
    assert not a.admit()["started"]
    a.set_maximum(1)
    assert a.admit()["running"] == 2  # lowering never stops running work
    a.set_maximum(3)
    assert [s["task_id"] for s in a.admit()["started"]] == [ids[3]]
    with pytest.raises(ValueError):
        a.set_maximum(0)


def test_a_result_frees_its_resource_once_the_turn_ends(admission):
    a = admission
    first, second = new_task(a, "a", ["shared"]), new_task(a, "b", ["shared"])
    a.admit()
    with a.serialized() as conn:
        chat = board.get_task(conn, first).session_id
    deadline = time.monotonic() + 5
    while "started" not in a.runner.chats.statuses(chat):  # a handback comes from a running turn
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert handback(a.home, chat, a.runner.chats, summary="Done")["ok"]
    assert a.observe()["queue"] == [
        {"task_id": second, "reason": "resource_busy", "resumed": False}]
    settle(a, first)
    assert [s["task_id"] for s in a.admit()["started"]] == [second]


def test_ready_keeps_its_place_and_refuses_ineligible_tasks(admission):
    a = admission
    first, second = new_task(a, "a"), new_task(a, "b")
    a.ready(first)
    assert [q["task_id"] for q in a.observe()["queue"]] == [first, second]
    a.set_maximum(1)
    a.admit()
    with pytest.raises(UnsupportedControl):
        a.ready(first)  # running
    with pytest.raises(KeyError):
        a.ready("missing")
    with pytest.raises(ValueError):
        a.ready(second, resources=[" "])


def test_pause_revokes_a_queued_start(admission):
    a = admission
    a.set_maximum(1)
    first, second = new_task(a, "a"), new_task(a, "b")
    a.admit()
    assert a.pause(second)["state"] == "paused"
    a.pause(first)
    assert not a.admit()["started"]
    assert len(a.runner.chats.cancelled) == 1  # only the started one had a chat to clear


def test_unregistered_tasks_refuse_admission(admission):
    with admission.serialized() as conn:
        board.create_task(conn, title="stray", body="x", assignee="default",
                          idempotency_key="stray")
    with pytest.raises(UnsupportedControl, match="unregistered"):
        admission.admit()


def test_hold_parks_without_granting_a_start(admission):
    a = admission
    with a.serialized() as conn:
        task = TaskControl(conn, a.kb).create("h", "[RK] h", "Synthetic", assignee="default")
        a.hold(conn, task)
    assert a.observe()["queue"] == []
    assert not a.admit()["started"]


def test_a_failed_start_is_reported_and_does_not_block_the_queue(tmp_path):
    a = Admission(tmp_path / "home", chats=FakeChat(fail_create=True))
    task = new_task(a, "a")
    result = a.admit()
    assert result["started"] == [{"task_id": task, "run_id": 1}]
    with a.reading() as conn:
        assert TaskControl(conn, a.kb).observe(task)["state"] == "failed"
    assert result["running"] == 0


def test_board_reads_survive_a_refusing_store(admission):
    from reminders_kanban.execution.admission import board_status

    a = admission
    queued = new_task(a, "queued")
    with a.serialized() as conn, board.write_txn(conn):
        conn.execute("INSERT INTO tasks(id, title, status) VALUES ('t_stray', 'stray', 'review')")
    with pytest.raises(UnsupportedControl):
        a.admit()
    answer = board_status(a)
    assert answer["limits"] is None and "admission refused" in answer["blocked"]
    with a.serialized() as conn:
        conn.execute("DELETE FROM tasks WHERE id='t_stray'")
    assert board_status(a)["blocked"] is None
    assert [s["task_id"] for s in a.admit()["started"]] == [queued]


def events(*kinds):
    """Task events in order: a kind, or (kind, payload)."""
    made = []
    for at, kind in enumerate(kinds, 1):
        kind, payload = kind if isinstance(kind, tuple) else (kind, None)
        made.append(board.Event(id=at, task_id="t", kind=kind, payload=payload, created_at=at,
                                run_id=None))
    return made


ASKED = ("blocked", {"kind": "needs_input", "reason": "Which blue?"})
FAILED = ("blocked", {"kind": "failed", "reason": "Hermes could not start the work."})
REPLY = ("commented", {"author": runner.REPLY + "answer"})


@pytest.mark.parametrize(("history", "expected"), [
    (["created", "claimed", ASKED, REPLY, "unblocked"], 4),  # an answered question
    (["created", "claimed", "review_requested", REPLY, "review_reopened"], 4),  # changes asked
    (["claimed", ASKED, REPLY, "unblocked", "scheduled"], 3),  # parked in the queue
    (["claimed", ASKED, REPLY, "unblocked", "scheduled", "unblocked"], None),  # resumed otherwise
    (["claimed", ASKED, REPLY, "unblocked", "claimed"], None),  # its next attempt started
    (["claimed", FAILED, REPLY, "unblocked"], None),  # a retry with recovery notes
    (["claimed", ASKED, "scheduled", REPLY, "unblocked"], None),  # changed instructions
    (["claimed", "review_requested", "review_reopened"], None),  # retry of a refused result
    (["claimed", ASKED, ("commented", {"author": "someone"}), "unblocked"], None),
    (["created"], None),
])
def test_only_the_persons_answer_counts_as_resumed(history, expected):
    from reminders_kanban.execution.admission import resumed_by

    assert resumed_by(events(*history)) == expected


def free_the_slot(a, task):
    with a.serialized() as conn:
        chat = board.get_task(conn, task).session_id
    deadline = time.monotonic() + 5
    while "started" not in a.runner.chats.statuses(chat):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert handback(a.home, chat, a.runner.chats, summary="Done")["ok"]


def reasons(a):
    return [q["reason"] for q in a.observe()["queue"]]


def test_only_the_tasks_the_next_pass_starts_wait_without_a_reason(admission):
    a = admission
    a.set_maximum(1)
    running = new_task(a, "running")
    waiting = [new_task(a, key) for key in ("one", "two", "three")]
    a.admit()
    assert reasons(a) == ["board_capacity"] * 3
    free_the_slot(a, running)
    assert reasons(a) == [None, "board_capacity", "board_capacity"]
    assert [s["task_id"] for s in a.admit()["started"]] == waiting[:1]
    a.set_maximum(3)
    assert reasons(a) == [None, None]


def test_a_deferred_task_keeps_its_slot_for_its_own_owner(admission):
    a = admission
    a.set_maximum(1)
    first = new_task(a, "first")
    new_task(a, "second")
    assert not a.admit(before_dispatch=lambda conn, task: DEFER if task == first else True)[
        "started"]
    assert reasons(a) == [None, "board_capacity"]
    started = a.admit(before_dispatch=lambda conn, task: True if task == first else DEFER)
    assert [s["task_id"] for s in started["started"]] == [first]


def test_an_owner_holding_its_task_back_gives_up_only_the_slot_free_then(admission):
    a = admission
    a.set_maximum(1)
    held, other, last = new_task(a, "held"), new_task(a, "other"), new_task(a, "last")
    a.admit(before_dispatch=lambda conn, task: False if task == held else DEFER)
    # The slot passes to the next task, the only one that reads as next.
    assert reasons(a) == ["held_back", None, "board_capacity"]
    started = a.admit(before_dispatch=lambda conn, task: DEFER if task == held else True)
    assert [s["task_id"] for s in started["started"]] == [other]
    a.set_maximum(2)
    assert reasons(a) == [None, "board_capacity"]  # the next free slot is the held task's again
    assert [q["task_id"] for q in a.observe()["queue"]] == [held, last]


def test_a_task_no_owner_starts_holds_its_slot_only_for_a_while(admission, monkeypatch):
    import reminders_kanban.execution.admission as module

    monkeypatch.setattr(module, "RESERVE_SECONDS", 0)
    a = admission
    a.set_maximum(1)
    orphan, other = new_task(a, "orphan"), new_task(a, "other")
    started = a.admit(before_dispatch=lambda conn, task: DEFER if task == orphan else True)
    assert [s["task_id"] for s in started["started"]] == [other]
