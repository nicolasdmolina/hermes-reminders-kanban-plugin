import copy
import json
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_delegation import ready, setup  # noqa: F401

from reminders_kanban.api.attention import router
from reminders_kanban.api.delegation import router as delegation_router
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import OperationConflict
from reminders_kanban.workflow.attention import Attention


@pytest.fixture
def conversation(setup):  # noqa: F811
    delegation, source, owner, admission = setup
    ready(setup)
    events, comments = [], {}
    admission.kb = SimpleNamespace(list_events=lambda *_: events,
                                   get_task=lambda _, task: SimpleNamespace(id=task))
    admission._parked = lambda conn, task: task.id in admission.queue
    original_observe = owner.observe
    owner.observe = lambda task: dict(
        original_observe(task), comments=list(comments.values()), runs=[])
    owner._workers_stopped = lambda task: True

    def comment(task, key, text, files=()):
        comments.setdefault(key, text.strip())
        return list(comments).index(key) + 1

    owner.comment = comment
    owner.commented = lambda task, key: list(comments).index(key) + 1 if key in comments else None
    owner.request_changes = lambda task, key, text, files=(): owner.resume(task)

    def phase(state):
        owner.tasks["0"] = state
        events.append(SimpleNamespace(
            id=len(events) + 1, run_id=len(events) + 1,
            kind={"question": "blocked", "result": "review_requested"}.get(state, "progress"),
            payload={"kind": "needs_input", "reason": "Which color?"},
        ))

    return Attention(delegation), source, owner, admission, phase, comments


def submission(attention, action="reply", key="one"):
    return dict(key=key, task_id="0", token=attention.feed()["tasks"][0]["attention"]["token"],
                action=action, text="blue")


def test_reply_changes_history_and_restart(conversation):
    attention, source, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    assert attention.submit(**body)["status"] == "submitted"
    restarted = Attention(attention.owner)
    assert restarted.submit(**body)["status"] == "submitted"
    assert len(comments) == 1 and admission.starts == 2
    phase("result")
    changes = submission(restarted, "request_changes", "two")
    assert restarted.submit(**changes)["status"] == "submitted"
    phase("result")
    assert restarted.submit(**changes)["status"] == "submitted"
    assert len(comments) == 2 and admission.starts == 3
    assert source.writes == 0
    assert source.rows[0]["notes"].startswith("My notes\n\nOpen in Hermes:")
    with pytest.raises(OperationConflict):
        restarted.submit(**dict(body, text="red"))


def test_feed_reconnect_and_progress(conversation):
    attention, _, _, _, phase, _ = conversation
    for state in ("active", "question", "ready", "result", "failed"):
        phase(state)
    feed = attention.feed()
    assert [e["kind"] for e in feed["events"]] == ["question", "result"]
    assert attention.feed()["events"] == feed["events"]
    assert Attention(attention.owner).feed(after=feed["cursor"])["events"] == []
    assert feed["tasks"][0]["required_action"] == "retry"
    assert feed["needs_you_count"] == 1


def test_a_result_that_becomes_held_after_it_was_announced_is_a_new_event(conversation):
    """Sol round 3, T11: "Result ready" went out for a result; then its run was marked as having
    taken a steered message (Accept found it, or the tick did). The result's own token was
    consumed long ago, so without an event of its own no client would ever say it is now held.
    The held event has its own token and names the result it is about; what replies and
    snoozes name (the task's attention token) stays the result's."""
    attention, _, owner, _, phase, _ = conversation
    phase("result")
    runs = [dict(id=1, outcome="review_requested", ended_at=1, metadata={})]
    owner.observe = lambda task: dict(state=owner.tasks[task], runs=runs, comments=[])
    first = attention.feed()
    assert [e["kind"] for e in first["events"]] == ["result"]
    token = first["events"][0]["token"]
    assert attention.feed(after=first["cursor"])["events"] == []
    runs[0]["metadata"] = {"steered": True}
    feed = attention.feed(after=first["cursor"])
    [held] = feed["events"]
    assert (held["kind"], held["result"], held["token"]) == ("result_held", token, token + ":held")
    assert held["task_id"] == "0" and held["reason"] == feed["tasks"][0]["accept_refused"]["reason"]
    assert feed["tasks"][0]["attention"]["token"] == token
    assert feed["tasks"][0]["required_action"] == "retry"
    # Said once, and again to a client that starts over.
    assert Attention(attention.owner).feed(after=feed["cursor"])["events"] == []
    assert [e["kind"] for e in attention.feed()["events"]] == ["result", "result_held"]
    # A new result is not the held one.
    owner.tasks["0"] = "active"
    phase("result")
    runs.append(dict(id=2, outcome="review_requested", ended_at=2, metadata={}))
    later = attention.feed(after=feed["cursor"])
    assert [e["kind"] for e in later["events"]] == ["result"]


def test_an_event_written_while_a_feed_read_its_tasks_waits_for_the_next_read(
        conversation, monkeypatch):
    """Sol round 4, T20. One poll reads the task as ready for review. Before it reads the
    journal, another poll sees the same result held and writes the held event. The first answer
    must not carry that event beside the older task state: the client would find the task not
    held, drop the event and move its cursor past it for good. The event is left out and the
    cursor stops short of it, so the next read brings it with the task as it is then."""
    attention, _, owner, _, phase, _ = conversation
    phase("result")
    runs = [dict(id=1, outcome="review_requested", ended_at=1, metadata={})]
    owner.observe = lambda task: dict(state=owner.tasks[task], runs=runs, comments=[])
    first = attention.feed()
    token = first["events"][0]["token"]
    capture, raced = Attention._capture, []

    def then_another_poll(self, *args, **kwargs):
        view = capture(self, *args, **kwargs)
        if not raced:
            raced.append(True)
            runs[0]["metadata"] = {"steered": True}
            other = Attention(attention.owner).feed(after=first["cursor"])
            assert [e["kind"] for e in other["events"]] == ["result_held"]
            raced.append(other["events"][0]["id"])
        return view

    monkeypatch.setattr(Attention, "_capture", then_another_poll)
    feed = attention.feed(after=first["cursor"])
    assert raced and not feed["tasks"][0].get("accept_refused")
    assert feed["events"] == [] and first["cursor"] <= feed["cursor"] < raced[1]
    later = attention.feed(after=feed["cursor"])
    assert [(e["kind"], e["result"]) for e in later["events"]] == [("result_held", token)]
    assert later["tasks"][0]["accept_refused"] and later["cursor"] > feed["cursor"]
    assert attention.feed(after=later["cursor"])["events"] == []


def test_a_feed_never_carries_an_event_past_its_own_cursor(conversation, monkeypatch):
    """Sol round 5, T22. One poll notes where the journal stands. Another poll then journals the
    ordinary result. The first poll goes on to find that result held and writes the held event.
    Its answer must not carry that event with a cursor still before the ordinary result: the
    next read would bring the result, and the client would say "Needs a retry" a second time
    under that event's own token. An answer holds every event up to its cursor and none past
    it; the rest come with the next read, each once."""
    attention, _, owner, _, phase, _ = conversation
    start = attention.feed()
    assert start["events"] == []
    phase("result")
    runs = [dict(id=1, outcome="review_requested", ended_at=1, metadata={})]
    owner.observe = lambda task: dict(state=owner.tasks[task], runs=runs, comments=[])
    capture, raced = Attention._capture, []

    def after_another_poll(self, *args, **kwargs):
        if not raced:
            raced.append(True)
            other = Attention(attention.owner).feed(after=start["cursor"])
            assert [e["kind"] for e in other["events"]] == ["result"]
            runs[0]["metadata"] = {"steered": True}
        return capture(self, *args, **kwargs)

    monkeypatch.setattr(Attention, "_capture", after_another_poll)
    feed = attention.feed(after=start["cursor"])
    assert raced and feed["tasks"][0]["accept_refused"]
    assert all(event["id"] <= feed["cursor"] for event in feed["events"])
    later = attention.feed(after=feed["cursor"])
    told = [event["kind"] for event in [*feed["events"], *later["events"]]]
    assert told == ["result", "result_held"]  # each once, in the journal's order
    assert all(event["id"] <= later["cursor"] for event in later["events"])
    assert attention.feed(after=later["cursor"])["events"] == []


def test_stale_token_and_source_veto(conversation):
    attention, source, _, admission, phase, comments = conversation
    phase("question")
    old = submission(attention)
    phase("question")
    assert attention.submit(**old)["status"] == "conflict"
    body = submission(attention)
    source.rows[0]["notes"] = "Changed instructions"
    assert attention.submit(**body)["reason"] == "source_veto"
    assert not comments and admission.starts == 1


def test_lost_comment_response_replays_once(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    original = owner.comment

    def lost(*args):
        original(*args)
        raise OSError("lost response")

    owner.comment = lost
    with pytest.raises(OSError):
        attention.submit(**body)
    owner.comment = original
    assert Attention(attention.owner).submit(**body)["status"] == "submitted"
    assert len(comments) == 1 and admission.starts == 2


def test_lost_transition_response_never_restarts_later_question(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    original = owner.resume

    def lost(*args):
        original(*args)
        raise OSError("lost response")

    owner.resume = lost
    with pytest.raises(OSError):
        attention.submit(**body)
    phase("question")
    owner.resume = original
    assert Attention(attention.owner).submit(**body)["status"] == "needs_reconciliation"
    assert len(comments) == 1 and admission.starts == 1


def test_http_contract(conversation):
    attention, _, _, _, phase, _ = conversation
    phase("question")
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    response = client.get("/attention")
    assert response.headers["cache-control"] == "no-store"
    body = submission(attention)
    assert client.post("/attention/submissions", json=body).json()["status"] == "submitted"
    assert client.post("/attention/submissions", json=dict(body, board="other")).status_code == 422
    assert client.get("/attention?after=-1").status_code == 422


def test_second_client_cannot_duplicate_pending_comment(conversation):
    attention, _, owner, _, phase, comments = conversation
    phase("question")
    body = submission(attention)
    original = owner.comment

    def lost(*args):
        original(*args)
        raise OSError("lost response")

    owner.comment = lost
    with pytest.raises(OSError):
        attention.submit(**body)
    assert attention.submit(**dict(body, key="other"))["reason"] == "attention_already_submitted"
    assert len(comments) == 1
    # The reply it found written is the answer: finished, never written twice.
    assert attention.feed()["submissions"][0]["status"] == "submitted"


def test_worker_exit_and_denied_source(conversation):
    attention, source, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    owner._workers_stopped = lambda _: False
    assert attention.submit(**body)["reason"] == "worker_still_alive"
    owner._workers_stopped = lambda _: True
    source.denied = True
    assert attention.submit(**body)["reason"] == "source_veto"
    assert not comments and admission.starts == 1


def test_queued_work_is_not_attention_but_source_pause_is(conversation):
    attention, source, owner, admission, phase, _ = conversation
    admission.ready("0")
    feed = attention.feed()
    assert feed["tasks"][0]["state"] == "ready"
    assert feed["needs_you_count"] == 0
    source.rows[0]["notes"] = "Changed"
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["guard"] = attention.owner._guard(owner).observe("0")
        attention.owner._save(db, row)
    assert attention.feed()["tasks"][0]["required_action"] == "resume"


def test_uncertain_completion_remains_attention(conversation):
    attention, source, _, _, phase, _ = conversation
    phase("result")
    source.uncertain = True
    attention.owner.apply("accept", expected={"id": "a"})
    feed = attention.feed()
    assert feed["tasks"][0]["state"] == "needs_reconciliation"
    assert feed["tasks"][0]["required_action"] == "reconcile"
    assert feed["needs_you_count"] == 1


def test_answered_question_is_not_reclassified_as_failed_work(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    observe = owner.observe
    owner.observe = lambda task: dict(
        observe(task), task={"block_kind": "needs_input"},
        runs=[dict(id=1, ended_at=1, outcome="blocked", metadata=None)],
    )
    assert attention.submit(**submission(attention))["status"] == "submitted"
    assert admission.starts == 2
    assert len(comments) == 1
    assert not attention.owner.preview()["tasks"][0].get("recovery")


@pytest.mark.parametrize("resolved,expected", [(True, "retry"), (False, "reconcile")])
@pytest.mark.parametrize("owner_state", ["failed", "ready"])
def test_recovery_attention_http(conversation, resolved, expected, owner_state):
    attention, _, control, _, phase, _ = conversation
    phase(owner_state)
    observe = control.observe
    control.observe = lambda task: dict(
        observe(task), runs=[dict(id=1, ended_at=1, outcome="crashed")])
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["recovery"] = dict(run_id=1, cause="ordinary", action=expected,
                               reconciliation="resolved" if resolved else "required")
        attention.owner._save(db, row)
    app = FastAPI()
    app.include_router(router)
    app.include_router(delegation_router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    feed = client.get("/attention").json()
    assert feed["needs_you_count"] == 1
    task = feed["tasks"][0]
    assert task["required_action"] == expected
    assert task["waiting"] is False
    assert task["recovery"]["cause"] == "ordinary"
    assert task["attention"] is None
    assert feed["events"] == []
    saved = client.get("/delegation").json()["tasks"][0]
    for field in ("state", "required_action", "waiting", "recovery"):
        assert saved[field] == task[field]


def test_old_recovery_does_not_hide_new_failure(conversation):
    attention, _, control, _, phase, _ = conversation
    phase("failed")
    observe = control.observe
    control.observe = lambda task: dict(
        observe(task), runs=[dict(id=2, ended_at=2, outcome="failed")])
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["recovery"] = dict(run_id=1, cause="ordinary", action="retry",
                               reconciliation="resolved")
        attention.owner._save(db, row)
    feed = attention.feed()
    assert feed["needs_you_count"] == 1
    # The new run's effects were never checked, so it needs a check, not the old run's Retry.
    assert feed["tasks"][0]["required_action"] == "reconcile"
    assert feed["tasks"][0]["recovery"]["run_id"] == 2
    assert feed["tasks"][0]["waiting"] is False


@pytest.mark.parametrize("occupied", [False, True])
def test_a_failure_reads_with_its_recovery_before_the_owner_saves_one(conversation, occupied):
    """#230: a run cut short read as Stopped before finishing with nothing to do until the owner's
    next tick saved its recovery. Every read now carries what the tick will save."""
    attention, _, control, _, phase, _ = conversation
    phase("failed")
    observe = control.observe
    control.observe = lambda task: dict(
        observe(task), runs=[dict(id=3, ended_at=3, outcome="crashed")])
    control._workers_stopped = lambda task: not occupied
    with attention.owner.store.locked() as db:
        assert "recovery" not in attention.owner._rows(db)[0]
    app = FastAPI()
    app.include_router(router)
    app.include_router(delegation_router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    task = client.get("/attention").json()["tasks"][0]
    saved = client.get("/delegation").json()["tasks"][0]
    assert task["state"] == "failed"
    assert task["required_action"] == "reconcile"
    assert task["recovery"]["run_id"] == 3
    assert task["recovery"]["column"] == "Needs you"
    assert task["recovery"]["occupied"] is occupied
    for field in ("state", "required_action", "recovery"):
        assert saved[field] == task[field]
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        assert "recovery" not in row
        with attention.owner.admission.serialized() as conn:
            row = attention.owner._observe(db, row, conn)
        assert row["recovery"] == task["recovery"]


@pytest.mark.parametrize("phase_name,runs,held,expected,recovery", [
    ("ready", [dict(id=1, ended_at=1, outcome="crashed"),
               dict(id=2, ended_at=2, outcome="scheduled")], False, "retry", True),
    ("active", [dict(id=1, ended_at=1, outcome="crashed"),
                dict(id=2, ended_at=None, outcome=None)], False, None, False),
    ("ready", [dict(id=2, ended_at=2, outcome="failed")], False, None, False),
    ("ready", [dict(id=1, ended_at=1, outcome="crashed")], True, "resume", True),
])
def test_recovery_views_follow_attempt_and_source(
    conversation, phase_name, runs, held, expected, recovery
):
    attention, _, control, _, phase, _ = conversation
    phase(phase_name)
    observe = control.observe
    control.observe = lambda task: dict(observe(task), runs=runs)
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["recovery"] = dict(run_id=1, cause="ordinary", action="retry",
                               reconciliation="resolved")
        if held:
            row["guard"] = dict(status="paused")
        attention.owner._save(db, row)
    app = FastAPI()
    app.include_router(router)
    app.include_router(delegation_router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    feed = client.get("/attention").json()
    task = feed["tasks"][0]
    saved = client.get("/delegation").json()["tasks"][0]
    assert task["required_action"] == expected
    assert task["waiting"] is False
    assert bool(task["recovery"]) is recovery
    assert feed["needs_you_count"] == int(expected is not None)
    for field in ("state", "required_action", "waiting", "recovery"):
        assert saved[field] == task[field]


def test_a_reply_interrupted_after_hermes_resumed_finishes_by_itself(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    original = admission.ready
    events = admission.kb.list_events()

    def lost(*args, **kwargs):
        # The task did resume (its own event says so); queueing never answered.
        events.append(SimpleNamespace(id=len(events) + 1, run_id=None, kind="unblocked",
                                      payload=None))
        raise OSError("lost response")

    admission.ready = lost
    with pytest.raises(OSError):
        attention.submit(**body)
    admission.ready = original
    starts = admission.starts
    # No press needed: the next feed read settles it, queues the task and ticks.
    feed = Attention(attention.owner).feed()
    assert [s["status"] for s in feed["submissions"]] == ["submitted"]
    assert len(comments) == 1 and admission.starts == starts + 1
    assert attention.submit(**body)["status"] == "submitted"


def test_a_reply_interrupted_before_hermes_resumed_is_applied_once(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)
    original = owner.resume
    resumes = []

    def refused(*args):
        raise OSError("lost before the task was resumed")

    owner.resume = refused
    with pytest.raises(OSError):
        attention.submit(**body)
    owner.resume = lambda *args: (resumes.append(args), original(*args))[1]
    feed = Attention(attention.owner).feed()
    assert [s["status"] for s in feed["submissions"]] == ["submitted"]
    assert len(resumes) == 1 and len(comments) == 1
    Attention(attention.owner).feed()
    assert len(resumes) == 1


def test_an_interrupted_reply_whose_task_is_gone_is_abandoned_and_not_retried(conversation):
    attention, _, owner, admission, phase, comments = conversation
    phase("question")
    body = submission(attention)

    def refused(*args):
        raise OSError("lost before the task was resumed")

    original = owner.resume
    owner.resume = refused
    with pytest.raises(OSError):
        attention.submit(**body)
    owner.resume = original
    admission.kb.get_task = lambda *_: None
    feed = Attention(attention.owner).feed()
    assert [s["status"] for s in feed["submissions"]] == ["abandoned"]
    assert owner.tasks["0"] == "question"  # nothing was resumed
    assert Attention(attention.owner).recover() is None


def _both(attention):
    app = FastAPI()
    app.include_router(router)
    app.include_router(delegation_router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    return client.get("/attention").json()["tasks"][0], client.get("/delegation").json()["tasks"][0]


@pytest.mark.parametrize("phase_name,runs,recovery,expected", [
    # The run that asked: a later synthetic scheduling record does not restart the wait.
    ("question", [dict(id=1, ended_at=100, outcome="completed"),
                  dict(id=2, ended_at=1_700_000_000, outcome="blocked"),
                  dict(id=3, ended_at=1_700_000_500, outcome="scheduled")], None,
     "2023-11-14T22:13:20+00:00"),
    # The run whose result is on the card, not a later one.
    ("result", [dict(id=1, ended_at=1_700_000_000, outcome="review_requested"),
                dict(id=2, ended_at=None, outcome=None)], None, "2023-11-14T22:13:20+00:00"),
    ("failed", [dict(id=1, ended_at=1_700_000_000, outcome="crashed")], "retry",
     "2023-11-14T22:13:20+00:00"),
    ("ready", [dict(id=1, ended_at=1_700_000_000, outcome="crashed"),
               dict(id=2, ended_at=1_700_000_900, outcome="scheduled")], "retry",
     "2023-11-14T22:13:20+00:00"),
    # Nothing needed from the person: no wait.
    ("active", [dict(id=1, ended_at=None, outcome=None)], None, None),
])
def test_waiting_since_is_the_end_of_the_run_that_asked_delivered_or_failed(
    conversation, phase_name, runs, recovery, expected
):
    attention, _, control, _, phase, _ = conversation
    phase(phase_name)
    observe = control.observe
    control.observe = lambda task: dict(observe(task), runs=runs)
    if recovery:
        with attention.owner.store.locked() as db:
            row = attention.owner._rows(db)[0]
            row["recovery"] = dict(run_id=1, cause="ordinary", action=recovery,
                                   reconciliation="resolved")
            attention.owner._save(db, row)
    task, saved = _both(attention)
    assert task["waiting_since"] == expected
    assert saved["waiting_since"] == expected


def test_a_paused_task_waits_from_when_it_paused(conversation):
    attention, source, owner, admission, _, _ = conversation
    admission.ready("0")
    assert _both(attention)[0]["waiting_since"] is None
    source.rows[0]["notes"] = "Changed"
    before = datetime.now(UTC)
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["guard"] = attention.owner._guard(owner).observe("0")
        attention.owner._save(db, row)
    task, saved = _both(attention)
    assert task["required_action"] == "resume"
    since = datetime.fromisoformat(task["waiting_since"])
    assert before <= since <= datetime.now(UTC)
    assert saved["waiting_since"] == task["waiting_since"]
    # Later saves of the same hold keep its start.
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["note"] = "touched"
        attention.owner._save(db, row)
    assert _both(attention)[0]["waiting_since"] == task["waiting_since"]
    # The hold ends: its start goes with it.
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["guard"] = dict(row["guard"], status="active", reason=None)
        attention.owner._save(db, row)
        assert "held_since" not in attention.owner._rows(db)[0]


def test_a_hold_from_before_starts_were_recorded_shows_no_wait(conversation):
    attention, _, _, admission, _, _ = conversation
    admission.ready("0")
    with attention.owner.store.locked() as db:
        row = attention.owner._rows(db)[0]
        row["guard"] = dict(row.get("guard") or {}, status="paused", reason="instructions_changed")
        db.execute("UPDATE delegated SET state=?", (json.dumps(row),))
        db.commit()
        # Saved again by a later tick: the time of that save is not when it paused.
        attention.owner._save(db, attention.owner._rows(db)[0])
    task, saved = _both(attention)
    assert task["required_action"] == "resume"
    assert task["waiting_since"] is None and saved["waiting_since"] is None


def test_a_stopped_task_run_again_names_the_task_that_replaced_it(conversation):
    # Run again keeps the stopped task in the feed beside the new one, so an open request for the
    # stopped one (its chat's card, an older notification) can land on the run that replaced it.
    attention, source, owner, _, _, _ = conversation
    delegation = attention.owner
    assert delegation.stop("0")["outcome"] == "stopped"
    owner.tasks["0"] = "stopped"
    delegation.apply("ready", expected=copy.deepcopy(source.rows[0]))
    delegation.apply("tick")
    tasks = {task["task_id"]: task for task in attention.feed()["tasks"]}
    assert set(tasks) == {"0", "1"}, tasks
    assert tasks["0"]["replaced_by"] == "1"
    assert tasks["1"]["replaced_by"] is None
    # Stopped and run again once more: both earlier runs name the newest one.
    assert delegation.stop("1")["outcome"] == "stopped"
    owner.tasks["1"] = "stopped"
    delegation.apply("ready", expected=copy.deepcopy(source.rows[0]))
    delegation.apply("tick")
    tasks = {task["task_id"]: task for task in attention.feed()["tasks"]}
    assert [tasks[t]["replaced_by"] for t in ("0", "1", "2")] == ["2", "2", None]
