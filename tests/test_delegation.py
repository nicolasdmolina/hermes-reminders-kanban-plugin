import copy
import sqlite3
from contextlib import contextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from reminders_kanban.reminders.helper import HelperError
from reminders_kanban.workflow.delegation import Delegation


class Source:
    def __init__(self):
        self.rows = [
            dict(
                id="a",
                externalId="ext",
                calendarId="list",
                title="Task",
                notes="My notes",
                url="https://original.example",
                due=None,
                rules=[],
                completed=False,
                modified="before",
            )
        ]
        self.writes = 0
        self.denied = False
        self.uncertain = False

    def __call__(self, op, **fields):
        if self.denied:
            # True, or the helper's own code for the outage (uncertain is a timeout).
            raise HelperError(self.denied if isinstance(self.denied, str) else "access_denied",
                              "denied")
        if op == "lists":
            return [dict(id="list", writable=True)]
        if op in {"read_many", "completion-read"}:
            return copy.deepcopy(self.rows)
        row = next((r for r in self.rows if r["id"] == fields.get("id", "a")), None)
        if row is None:
            raise HelperError("not_found", "deleted")
        if op == "read":
            return copy.deepcopy(row)
        assert op == "complete-occurrence"
        assert fields["expected"] == row
        self.writes += 1
        if self.uncertain:
            raise HelperError("uncertain", "timeout")
        row["completed"] = True

    def link(self, expected, notes):
        assert self.rows[0] == expected
        self.rows[0]["notes"] = notes
        return copy.deepcopy(self.rows[0])


class Owner:
    def __init__(self):
        self.tasks = {}
        self.keys = {}
        self.accepts = 0
        self.typed = set()  # tasks whose running attempt follows a turn the person typed
        self.results = {}  # task -> the id of the run whose result is on the card
        self.marks = []  # what each tick told the board of the reminder's check-off, in turn

    def following(self, task):
        return self.tasks[task] == "active" and task in self.typed

    def checked_off(self, task):
        self.marks.append(self.tasks[task] == "result" or self.following(task))
        return self.marks[-1]

    def unchecked(self, task):
        self.marks.append(False)

    def create(self, key, title, body, **kwargs):
        if key not in self.keys:
            self.keys[key] = str(len(self.tasks))
            self.tasks[self.keys[key]] = "ready"
        self.created = kwargs
        return self.keys[key]

    def observe(self, task):
        if task in self.results:  # the run whose result is on the card (recovery.result_run)
            return dict(state=self.tasks[task],
                        runs=[dict(id=self.results[task], outcome="review_requested")])
        return dict(state=self.tasks[task])

    def _workers_stopped(self, task):
        return True

    def chat_quiet(self, task):
        return True

    def pause(self, task, **_):
        self.tasks[task] = "paused"
        return dict(worker_stop_verified=True)

    def stop(self, task, **_):
        self.tasks[task] = "stopped"
        return dict(worker_stop_verified=True)

    def accept(self, task, checked_off=False, result=None):
        assert self.tasks[task] == "result"
        self.tasks[task] = "done"
        self.accepts += 1
        return True

    def comment(self, *args):
        pass

    def resume(self, task):
        self.tasks[task] = "ready"
        return True


class Admission:
    board = "rk-test-12"
    kb = SimpleNamespace(get_task=lambda _, task: SimpleNamespace(id=task))

    def __init__(self, owner):
        self.owner = owner
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.execute("CREATE TABLE rk_admission (task_id TEXT, park_event INTEGER)")
        self.queue = set()
        self.starts = 0
        self.held = False

    @contextmanager
    def serialized(self):
        # Like the real one, a file lock no caller may take twice: ready() and admit() take it
        # themselves, so calling them inside serialized() would hang a real install.
        assert not self.held, "admission lock taken twice (it is not re-entrant)"
        self.held = True
        try:
            yield self.conn
        finally:
            self.held = False

    @contextmanager
    def reading(self):
        yield self.conn

    def _parked(self, conn, task):
        return task.id in self.queue

    def hold(self, conn, task):
        self.owner.tasks[task] = "paused"
        self.queue.discard(task)

    def observe(self):
        return dict(effective_limit=3)

    def ready(self, task, **kwargs):
        assert not self.held, "Admission.ready takes the admission lock itself"
        self.queue.add(task)
        self.owner.tasks[task] = "paused"

    def admit(self, before_dispatch):
        assert not self.held, "Admission.admit takes the admission lock itself"
        for task in list(self.queue):
            if before_dispatch(self.conn, task):
                self.owner.tasks[task] = "active"
                self.starts += 1
                self.queue.remove(task)
        return self.observe()


@pytest.fixture
def setup(tmp_path):
    source, owner = Source(), Owner()
    admission = Admission(owner)
    service = Delegation(
        tmp_path,
        admission,
        origin="https://owner.example",
        call=source,
        write_link=source.link,
        control_factory=lambda *_: owner,
    )
    with service.setup.locked() as db:
        state = service.setup.read(db)
        state.update(selected_list_ids=["list"], selection_saved=True)
        service.setup.save(db, state)
    return service, source, owner, admission


def ready(setup):
    service, source, owner, admission = setup
    expected = copy.deepcopy(source.rows[0])
    service.apply("activate")
    service.apply("ready", expected=expected)
    service.apply("tick")
    return expected


def test_import_activation_ready_restart_and_accept(setup):
    service, source, owner, admission = setup
    assert not service.preview()["pickup_enabled"]
    service.apply("activate")
    assert not owner.tasks
    expected = ready(setup)
    service.apply("ready", expected=expected)
    service.apply("activate")
    assert admission.starts == 1 and len(owner.tasks) == 1
    assert source.rows[0]["notes"].count("Open in Hermes:") == 1
    assert source.rows[0]["url"] == expected["url"]
    owner.tasks["0"] = "result"
    service.apply("tick")
    assert source.writes == 0
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    restarted.apply("accept", expected=expected)
    restarted.apply("accept", expected=expected)
    assert source.writes == owner.accepts == 1
    assert restarted.preview()["tasks"][0]["status"] == "done"


def test_the_board_never_finishes_an_accepted_result_whose_check_off_did_not_save(setup):
    """Sol round 4 (T9, T16, T17). Hermes accepted the result, then the write that checks the
    reminder off failed before it saved. The board's own complete still answers that Hermes has
    it and writes nothing: a second write from here could land beside a first one still under
    way, or on the wrong date of a repeating reminder. The card stays "Check what happened"
    (its text says to check the reminder off in Reminders, ui/test/unsaved-check-off.test.js),
    and that check-off is what finishes it."""
    from uuid import uuid4

    from reminders_kanban.api.human import Action, Human

    service, source, owner, admission = setup
    expected = ready(setup)
    owner.tasks["0"] = "result"
    service.apply("tick")
    source.uncertain = True  # the native write fails before it saves
    service.apply("accept", expected=expected)
    source.uncertain = False
    row = service.preview()["tasks"][0]
    assert row["accepted"] and row["status"] == "needs_reconciliation"
    assert source.writes == 1 and not source.rows[0]["completed"]
    result = Human(service.home, call=source).apply(Action(
        operation_id=str(uuid4()), action="complete", expected=copy.deepcopy(source.rows[0])))
    assert (result["status"], result["reason"]) == ("conflict", "agent_owned")
    assert source.writes == 1 and not source.rows[0]["completed"]
    source.rows[0]["completed"] = True  # the person checks it off in Reminders
    row = service.apply("tick")["tasks"][0]
    assert row["status"] == "done" and source.writes == 1


def test_failed_activation_does_not_enable(setup):
    service, source, owner, admission = setup
    source.denied = True
    with pytest.raises(HelperError):
        service.apply("activate")
    source.denied = False
    assert not service.preview()["pickup_enabled"]
    service.write_link = None
    assert service.apply("activate")["status"] == "setup_required"
    assert not service.preview()["pickup_enabled"]
    assert not owner.tasks


@pytest.mark.parametrize("phase,accepted", [("active", False), ("result", True)])
def test_source_completion_distinguishes_running_and_review(setup, phase, accepted):
    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = phase
    source.rows[0]["completed"] = True
    result = service.apply("tick")["tasks"][0]
    assert result["accepted"] == accepted
    assert result["status"] == ("done" if accepted else "stopped")
    assert source.writes == 0


def test_checking_off_a_reviewed_one_off_in_reminders_is_acceptance(setup):
    """Review round 8 (regression against main): the board's own Accept can never take this
    result (its turn was interrupted after it handed back). Nicky checking the reminder off in
    Reminders is his own decision: the tick accepts it with no staleness check and it is Done,
    instead of the tick failing on every pass."""
    from test_occurrence import refuse_unless_checked_off

    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = "result"
    asked = refuse_unless_checked_off(owner)
    source.rows[0]["completed"] = True  # Nicky, in Reminders
    row = service.apply("tick")["tasks"][0]
    assert row["status"] == "done" and row["accepted"] and not row.get("accept_refused")
    assert asked == [True] and owner.accepts == 1 and source.writes == 0
    assert service.apply("tick")["tasks"][0]["status"] == "done"


def chat_busy_until_told(owner):
    """Like the real control: a check-off's accept waits while the chat still runs a turn.
    Returns the list of stops and pauses sent, which a check-off must never add to."""
    from reminders_kanban.execution import UnsupportedControl

    accept, sent = owner.accept, []
    owner.busy = False

    def accept_when_quiet(task, checked_off=False, **kwargs):
        if checked_off and owner.busy:
            raise UnsupportedControl("the task's chat is still working")
        return accept(task, checked_off=checked_off, **kwargs)

    def stop(task, **_):
        sent.append(("stop", task))
        owner.tasks[task] = "stopped"
        return dict(worker_stop_verified=True)

    def pause(task, **_):
        sent.append(("pause", task))
        owner.tasks[task] = "paused"
        return dict(worker_stop_verified=True)

    owner.accept, owner.stop, owner.pause = accept_when_quiet, stop, pause
    return sent


@pytest.mark.parametrize("order", ["typed_then_checked_off", "checked_off_then_typed"])
def test_a_check_off_while_a_typed_follow_up_runs_waits_then_accepts(setup, order):
    """Gate review at d7ce2e94: Nicky types a follow-up on a Review card and checks the reminder
    off while Hermes answers. The check-off is his acceptance: the board never stops the chat
    for it, the card stays Working, and once the turn's result lands the reminder is Done."""
    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = "result"
    sent = chat_busy_until_told(owner)
    if order == "checked_off_then_typed":
        owner.busy = True  # the typed message is queued in Hermes, not yet followed
        source.rows[0]["completed"] = True
        assert service.apply("tick")["tasks"][0]["status"] == "result"
    owner.tasks["0"] = "active"  # the typed turn took the task back (runner.adopt)
    owner.typed.add("0")
    source.rows[0]["completed"] = True  # Nicky, in Reminders
    for _ in range(2):
        row = service.apply("tick")["tasks"][0]
        assert row["status"] == "active" and not row["accepted"], row
        # C27: the board is told on the tick that reads it, before the tick returns to wait.
        assert owner.marks[-1] is True
    assert sent == [] and owner.accepts == 0
    owner.tasks["0"], owner.busy = "result", False  # the follow-up's result landed
    row = service.apply("tick")["tasks"][0]
    assert row["status"] == "done" and row["accepted"]
    assert sent == [] and owner.accepts == 1 and source.writes == 0


def test_a_check_off_is_told_to_the_board_before_the_accept_and_taken_back_when_unchecked(
        setup):
    """C27: the check-off stands from the tick that reads it, whatever the accept then does,
    and a reminder read unchecked again takes it back."""
    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = "result"
    service.apply("tick")
    assert owner.marks and not any(owner.marks)  # not checked off: nothing stands
    sent = chat_busy_until_told(owner)
    owner.busy, seen = True, []
    accept = owner.accept
    owner.accept = lambda task, **how: (seen.append(list(owner.marks)), accept(task, **how))[1]
    source.rows[0]["completed"] = True  # Nicky, in Reminders
    assert service.apply("tick")["tasks"][0]["status"] == "result"  # the accept waits
    assert seen and seen[-1][-1] is True and sent == []
    source.rows[0]["completed"] = False  # unchecked again
    service.apply("tick")
    assert owner.marks[-1] is False


def test_accept_refuses_a_result_newer_than_the_one_on_screen(setup):
    """Gate review at d7ce2e94: the popup still shows result A when a typed follow-up hands back
    B. Accept names the result on screen (its run id): the board refuses it, nothing is accepted
    or recorded as refused (no Retry), and the route answers ``conflict`` so the popup re-reads
    and shows B. Accepting B then goes through."""
    from reminders_kanban.api.delegation import Action, run
    from reminders_kanban.execution import ResultChanged

    service, source, owner, admission = setup
    expected = ready(setup)
    owner.tasks["0"], owner.results["0"] = "result", 7  # B landed; the popup shows run 5 (A)
    service.apply("tick")
    with pytest.raises(ResultChanged):
        service.apply("accept", expected=expected, run_id="5")
    answer = run(service, Action(action="accept", expected={"id": expected["id"]}, run_id=5))
    assert answer == {"status": "conflict", "reason": "result_changed"}
    row = service.preview()["tasks"][0]
    assert row["status"] == "result" and not row.get("accept_refused")
    assert not row.get("accept_intent") and owner.accepts == source.writes == 0
    row = service.apply("accept", expected=expected, run_id=7)["tasks"][0]
    assert row["status"] == "done" and owner.accepts == source.writes == 1


def test_deleted_source_stops(setup):
    service, source, owner, admission = setup
    ready(setup)
    source.rows.clear()
    assert service.apply("tick")["tasks"][0]["status"] == "deleted"
    assert owner.tasks["0"] == "stopped"


def test_uncertain_completion_never_rewrites(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    owner.tasks["0"] = "result"
    source.uncertain = True
    service.apply("accept", expected=expected)
    service.apply("accept", expected=expected)
    assert source.writes == 1
    assert service.preview()["tasks"][0]["status"] == "needs_reconciliation"
    source.rows[0]["completed"] = True
    assert service.apply("tick")["tasks"][0]["status"] == "done"


def test_instruction_resume_requires_owner_reconciliation(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    source.rows[0]["notes"] += "\nChanged instructions"
    service.apply("tick")
    assert owner.tasks["0"] == "paused"
    service.apply("resume", expected=expected, instruction_version=2)
    assert admission.starts == 1
    service._guard(owner).reconcile("0", instruction_version=2, evidence="No external effects")
    service.apply("resume", expected=expected, instruction_version=2)
    assert admission.starts == 2


def test_resumed_instructions_can_be_accepted(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    source.rows[0]["notes"] += "\nNew instruction"
    service.apply("tick")
    service._guard(owner).reconcile("0", instruction_version=2, evidence="No external effects")
    service.apply("resume", expected=expected, instruction_version=2)
    service.apply("resume", expected=expected, instruction_version=2)
    assert admission.starts == 2
    owner.tasks["0"] = "result"
    assert service.apply("accept", expected=expected)["tasks"][0]["status"] == "done"


def test_removed_selection_stops_execution(setup):
    service, source, owner, admission = setup
    ready(setup)
    with service.setup.locked() as db:
        state = service.setup.read(db)
        state["selected_list_ids"] = []
        service.setup.save(db, state)
    assert service.apply("tick")["tasks"][0]["status"] == "paused"
    assert owner.tasks["0"] == "paused"


@pytest.mark.parametrize(
    "field,value",
    [("title", "Changed"), ("due", {"day": 5}), ("externalId", "other"), ("rules", ["daily"])],
)
def test_changed_completed_source_does_not_accept_review(setup, field, value):
    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = "result"
    source.rows[0].update({field: value, "completed": True})
    result = service.apply("tick")["tasks"][0]
    assert not result["accepted"]
    assert owner.accepts == 0
    assert result["status"] == ("paused" if field == "externalId" else "stopped")


def test_priority_edit_still_completes_review_once(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    owner.tasks["0"] = "result"
    source.rows[0]["priority"] = 1
    result = service.apply("accept", expected=expected)["tasks"][0]
    assert result["status"] == "done"
    service.apply("accept", expected=expected)
    assert source.writes == owner.accepts == 1


def test_link_conflict_stays_parked_and_can_recover(setup):
    service, source, owner, admission = setup
    service.apply("activate")
    original = copy.deepcopy(source.rows[0])
    target = []

    def uncertain(expected, notes):
        target.append(notes)
        raise HelperError("uncertain", "late save")

    service.write_link = uncertain
    with pytest.raises(HelperError):
        service.apply("ready", expected=original)
    assert owner.tasks["0"] == "paused"
    result = service.apply("tick")
    assert result["tasks"][0]["status"] == "preparation_attention"
    assert admission.starts == 0
    source.rows[0]["notes"] = target[0]
    service.apply("tick")
    assert len(target) == 1
    assert admission.starts == 1


def test_a_preparation_held_before_its_task_exists_waits_from_its_hold(setup):
    service, source, owner, admission = setup
    expected = copy.deepcopy(source.rows[0])
    service.apply("activate")

    def refused(*args, **kwargs):
        raise ValueError("source changed")

    owner.create = refused
    before = datetime.now(UTC)
    try:
        service.apply("ready", expected=expected)
    except ValueError:
        pass
    service.apply("tick")
    row = service.preview()["tasks"][0]
    assert row["status"] == "preparation_attention" and not row.get("task_id")
    assert before <= datetime.fromisoformat(row["waiting_since"]) <= datetime.now(UTC)


def test_stop_replay_and_refresh_never_restart_or_complete(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    response = service.stop("0")
    assert response["outcome"] == "stopped"
    assert response["column"] == "To do" and response["label"] == "Stopped"
    assert response["reminder_owner"] == "human"
    assert not source.rows[0]["completed"] and source.writes == 0
    owner.stop = lambda *_, **__: pytest.fail("duplicate stop")
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    assert restarted.stop("0")["outcome"] == "already_stopped"
    restarted.apply("tick")
    restarted.apply("resume", expected=expected, instruction_version=1)
    restarted.apply("accept", expected=expected)
    assert restarted.preview()["tasks"][0]["state"] == "stopped"
    assert admission.starts == 1 and source.writes == 0


@pytest.mark.parametrize(
    "state,outcome",
    [("done", "already_finished"), ("stopped", "already_stopped"), ("deleted", "already_deleted")],
)
def test_stop_terminal_noops(setup, state, outcome):
    service, source, owner, admission = setup
    ready(setup)
    if state == "deleted":
        source.rows.clear()
        service.apply("tick")
    else:
        owner.tasks["0"] = state
    owner.stop = lambda *_, **__: pytest.fail("terminal task must not be stopped again")
    assert service.stop("0")["outcome"] == outcome
    assert source.writes == 0


def test_stop_lost_response_reconciles_termination_only(setup):
    service, source, owner, admission = setup
    ready(setup)
    original = owner.stop

    def lost(task, **_):
        original(task)
        raise TimeoutError("lost receipt")

    owner.stop = lost
    assert service.stop("0")["outcome"] == "needs_reconciliation"
    assert service.preview()["tasks"][0]["required_action"] == "reconcile"
    assert service.preview()["tasks"][0]["stopped_at"] is None
    owner.stop = original
    assert service.stop("0")["outcome"] == "stopped"
    assert service.stop("0")["outcome"] == "already_stopped"
    assert admission.starts == 1 and source.writes == 0


def test_stop_route_scopes_id_and_disables_cache(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban.api.delegation import router
    from reminders_kanban.api.delegation import service as dependency

    service, source, owner, admission = setup
    ready(setup)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[dependency] = lambda: service
    client = TestClient(app)
    assert client.post("/delegation/foreign/stop").json()["outcome"] == "not_found"
    response = client.post("/delegation/0/stop")
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["outcome"] == "stopped"


def chat_of(admission, task_chat):
    """The board's task with a chat (``task_chat``: task id to conversation id)."""
    admission.kb = SimpleNamespace(get_task=lambda _, task: SimpleNamespace(
        id=task, session_id=f"s-{task_chat[task]}", conversation_id=task_chat[task]))


def test_a_stop_for_the_chat_a_popup_showed_does_nothing_once_the_task_has_another(setup):
    """The popup's /stop names the chat it showed. Under the lock that records the stop, a task
    bound to another chat since refuses ``moved``: nothing pressed, nothing recorded, also for a
    stop asked again after a lost answer. Stop without a chat (the board's own) is unchanged."""
    service, source, owner, admission = setup
    ready(setup)
    chats = {"0": "c-new"}
    chat_of(admission, chats)
    owner.stop = lambda *_, **__: pytest.fail("nothing is stopped for another chat")
    assert service.stop("0", conversation="c-old") == dict(
        status="refused", reason="moved", outcome="moved")
    [row] = service.preview()["tasks"]
    assert not row.get("stop_intent") and row["status"] != "stopped"

    original = Owner.stop.__get__(owner)

    def lost(task, **_):
        original(task)
        raise TimeoutError("lost receipt")

    owner.stop = lost
    assert service.stop("0", conversation="c-new")["outcome"] == "needs_reconciliation"
    press = service.preview()["tasks"][0]["stop_press"]
    chats["0"] = "c-newer"  # replaced between the lost answer and the retry
    owner.stop = lambda *_, **__: pytest.fail("a retry for another chat presses nothing")
    assert service.stop("0", conversation="c-new")["outcome"] == "moved"
    assert service.preview()["tasks"][0]["stop_press"] == press
    owner.stop = original
    assert service.stop("0")["outcome"] == "stopped"  # the board's own Stop names no chat


def test_a_stop_for_the_chat_on_screen_stops_as_the_board_does(setup):
    service, source, owner, admission = setup
    ready(setup)
    chat_of(admission, {"0": "c1"})
    assert service.stop("0", conversation="c1")["outcome"] == "stopped"
    assert service.stop("0", conversation="c1")["outcome"] == "already_stopped"
    assert admission.starts == 1 and source.writes == 0


def test_the_stop_route_takes_the_chat_a_popup_showed(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban.api.delegation import router
    from reminders_kanban.api.delegation import service as dependency

    service, source, owner, admission = setup
    ready(setup)
    chat_of(admission, {"0": "c-new"})
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[dependency] = lambda: service
    client = TestClient(app)
    assert client.post("/delegation/0/stop", json={"conversation": "c-old"}).json()[
        "outcome"] == "moved"
    for body in ({"conversation": 3}, {"conversation": "c-new", "session_id": "s"}):
        assert client.post("/delegation/0/stop", json=body).status_code == 422
    assert not service.preview()["tasks"][0].get("stop_intent")
    assert client.post("/delegation/0/stop", json={"conversation": "c-new"}).json()[
        "outcome"] == "stopped"


def test_terminal_stop_does_not_reread_source(setup):
    service, source, owner, admission = setup
    ready(setup)
    service.stop("0")
    owner.stop = lambda *_, **__: pytest.fail("verified stop must not repeat")
    source.rows.clear()
    row = service.apply("tick")["tasks"][0]
    assert row["status"] == "stopped"
    assert row["stop_receipt"]["worker_stop_verified"] and row["stop_intent"]
    assert service.preview()["tasks"][0]["state"] == "stopped"
    assert service.stop("0")["outcome"] == "already_stopped"
    assert admission.starts == 1 and source.writes == 0


@pytest.mark.parametrize("running", [False, True], ids=["queued", "running"])
def test_stop_timestamp_persists_in_delegation_and_attention(setup, monkeypatch, running):
    from datetime import datetime

    from reminders_kanban.workflow.attention import Attention

    service, source, owner, admission = setup
    if not running:
        monkeypatch.setattr(admission, "admit", lambda **_: admission.observe())
    monkeypatch.setattr(admission.kb, "list_events", lambda *_: [], raising=False)
    ready(setup)
    assert admission.starts == int(running)
    before = datetime.now(UTC)
    response = service.stop("0")
    stopped_at = response["task"]["stopped_at"]
    parsed = datetime.fromisoformat(stopped_at)
    assert parsed.utcoffset().total_seconds() == 0
    assert before <= parsed <= datetime.now(UTC)
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    owner.stop = lambda *_, **__: pytest.fail("duplicate stop")
    repeated = restarted.stop("0")
    assert repeated["outcome"] == "already_stopped"
    assert repeated["task"]["stopped_at"] == stopped_at
    assert restarted.apply("tick")["tasks"][0]["stopped_at"] == stopped_at
    assert restarted.preview()["tasks"][0]["stopped_at"] == stopped_at
    assert Attention(restarted).feed()["tasks"][0]["stopped_at"] == stopped_at
    assert admission.starts == int(running) and source.writes == 0


def test_explicit_ready_after_stop_keeps_history(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban.api import delegation

    service, source, owner, admission = setup
    ready(setup)
    stopped = service.stop("0")
    assert stopped["column"] == "To do"
    app = FastAPI()
    app.include_router(delegation.router)
    app.dependency_overrides[delegation.service] = lambda: service
    client = TestClient(app)
    body = dict(action="ready", expected=copy.deepcopy(source.rows[0]))
    result = client.post("/delegation/actions", json=body).json()
    assert result["status"] == "ok", result
    assert len(result["tasks"]) == 2
    assert result["tasks"][0]["stopped_at"] == stopped["task"]["stopped_at"]
    assert (
        client.post("/delegation/actions", json=body).json()["tasks"][-1]["key"]
        == result["tasks"][-1]["key"]
    )
    service.apply("tick")
    assert admission.starts == 2 and source.writes == 0
    assert source.rows[0]["notes"].count("Open in Hermes:") == 1


@pytest.mark.parametrize("case", ["stale", "identity", "alive", "effects", "recurring"])
def test_reready_refuses_unsafe_source_or_effects(setup, case):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban.api import delegation

    service, source, owner, admission = setup
    ready(setup)
    service.stop("0")
    expected = copy.deepcopy(source.rows[0])
    if case == "stale":
        source.rows[0]["title"] = "changed"
    elif case == "identity":
        source.rows[0]["externalId"] = "replacement"
        expected = copy.deepcopy(source.rows[0])
    elif case == "alive":
        owner._workers_stopped = lambda _: False
    elif case == "effects":
        observe = owner.observe
        owner.observe = lambda task: dict(observe(task), runs=[{"id": 1}])
    else:
        source.rows[0]["rules"] = ["daily"]
        expected = copy.deepcopy(source.rows[0])
    app = FastAPI()
    app.include_router(delegation.router)
    app.dependency_overrides[delegation.service] = lambda: service
    response = TestClient(app).post(
        "/delegation/actions", json=dict(action="ready", expected=expected)
    )
    assert response.json()["status"] != "ok"
    assert admission.starts == len(owner.tasks) == 1 and source.writes == 0


@pytest.mark.parametrize("action", ["stop", "accept", "run_again"])
def test_action_does_not_wait_for_background_snapshot(setup, action):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    service, source, owner, admission = setup
    expected = ready(setup)
    if action == "accept":
        owner.tasks["0"] = "result"
    if action == "run_again":
        service.stop("0")
        observe = owner.observe
        owner.observe = lambda task: dict(observe(task), runs=[dict(id="run", ended_at=1)])
        background_source = dict(source.rows[0], id="b", externalId="background",
                                 notes="Background")
        source.rows.append(background_source)
        owner.tasks["background"] = "active"
        service._guard(owner).bind("background", background_source)
        with service.store.locked() as db:
            service._save(db, dict(expected=background_source, source=background_source,
                                   key="background", task_id="background", status="active",
                                   accepted=False, resources=[]))
    entered, release = threading.Event(), threading.Event()
    original = service.call

    def held_read(op, **fields):
        if threading.current_thread().name.startswith("background") and op == "read_many":
            result = original(op, **fields)
            entered.set()
            assert release.wait(5)
            return result
        return original(op, **fields)

    service.call = held_read
    with ThreadPoolExecutor(thread_name_prefix="background") as background:
        pending = background.submit(service.apply, "tick")
        assert entered.wait(2)
        try:
            with ThreadPoolExecutor() as actions:
                if action == "stop":
                    result = actions.submit(service.stop, "0").result(timeout=1)
                    assert result["task"]["status"] == "stopped"
                elif action == "accept":
                    result = actions.submit(service.apply, "accept", expected=expected).result(1)
                    assert result["tasks"][0]["status"] == "done"
                else:
                    def rerun():
                        consent = service.confirm_rerun(task_id="0", run_id="run")
                        assert consent["status"] == "ok"
                        return service.apply("ready", expected=copy.deepcopy(source.rows[0]))
                    result = actions.submit(rerun).result(1)
                    assert any(r["status"] == "ready" for r in result["tasks"])
        finally:
            release.set()
        pending.result(timeout=2)
    if action != "run_again":
        wanted = "stopped" if action == "stop" else "done"
        assert service.preview()["tasks"][0]["status"] == wanted
    assert admission.starts == 1


def test_stale_accept_cannot_override_stop_intent(setup):
    service, source, owner, _ = setup
    expected = ready(setup)
    service.stop("0")
    owner.tasks["0"] = "result"
    service.apply("accept", expected=expected)
    assert source.writes == owner.accepts == 0
    assert service.preview()["tasks"][0]["status"] == "stopped"


def test_stop_does_not_require_reminders_access(setup):
    service, _, _, _ = setup
    ready(setup)
    service.call = lambda *args, **kwargs: pytest.fail("Stop must not wait for Reminders")
    assert service.stop("0")["outcome"] == "stopped"


def test_pickup_off_route_is_idempotent_durable_and_does_not_import(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban.api import delegation

    service, source, owner, admission = setup
    source.rows[0]['title'] = '[Agent · Ready] Task'
    original = copy.deepcopy(source.rows)
    app = FastAPI()
    app.include_router(delegation.router)
    app.dependency_overrides[delegation.service] = lambda: service
    client = TestClient(app)
    for _ in range(2):
        response = client.post('/delegation/actions', json={'action': 'deactivate'})
        assert response.status_code == 200
        assert response.json()['pickup_enabled'] is False
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    assert not restarted.preview()['pickup_enabled']
    assert restarted.apply('ready', expected=source.rows[0]) == {'status': 'inactive'}
    restarted.apply('tick')
    assert not owner.tasks and source.rows == original
    service.apply('activate')
    assert admission.starts == 1


def test_pickup_off_holds_queue_then_reactivates_same_task(setup):
    service, source, owner, admission = setup
    service.apply('activate')
    row = service.apply('ready', expected=copy.deepcopy(source.rows[0]))['tasks'][0]
    original = copy.deepcopy(source.rows)
    service.apply('deactivate')
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    assert not restarted.preview()['pickup_enabled']
    for _ in range(2):
        assert not service.apply('tick')['pickup_enabled']
    assert admission.starts == 0 and source.rows == original
    assert service.apply('activate')['tasks'][0]['key'] == row['key']
    assert admission.starts == 1 and len(owner.tasks) == 1


def test_pickup_off_keeps_running_observation_and_acceptance(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    service.apply('deactivate')
    assert owner.tasks['0'] == 'active'
    owner.tasks['0'] = 'question'
    assert service.apply('tick')['tasks'][0]['status'] == 'question'
    owner.tasks['0'] = 'result'
    assert service.apply('tick')['tasks'][0]['status'] == 'result'
    assert service.apply('accept', expected=expected)['tasks'][0]['status'] == 'done'
    assert source.writes == owner.accepts == admission.starts == 1


def test_pickup_off_still_observes_source_stop(setup):
    service, source, owner, admission = setup
    ready(setup)
    service.apply('deactivate')
    source.rows[0]['completed'] = True
    assert service.apply('tick')['tasks'][0]['status'] == 'stopped'
    assert owner.tasks['0'] == 'stopped' and admission.starts == 1


def test_pickup_off_resume_and_stop_keep_existing_task_controls(setup):
    service, source, owner, admission = setup
    expected = ready(setup)
    service.apply('deactivate')
    source.rows[0]['notes'] += '\nChanged instructions'
    service.apply('tick')
    service._guard(owner).reconcile('0', instruction_version=2, evidence='No external effects')
    response = service.apply('resume', expected=expected, instruction_version=2)
    assert response['tasks'][0]['guard']['status'] == 'active'
    assert not response['pickup_enabled'] and admission.starts == 1
    assert '0' in admission.queue
    assert service.stop('0')['outcome'] == 'stopped'
    observe = owner.observe
    owner.observe = lambda task: dict(observe(task), runs=[dict(id='run', ended_at=1)])
    assert service.apply('confirm_rerun', task_id='0', run_id='run')['status'] == 'ok'


def test_pickup_off_defers_interrupted_preparation(setup):
    service, source, owner, admission = setup
    service.apply('activate')
    service.write_link = lambda *_: (_ for _ in ()).throw(HelperError('uncertain', 'lost'))
    with pytest.raises(HelperError):
        service.apply('ready', expected=copy.deepcopy(source.rows[0]))
    service.apply('deactivate')
    service._prepare = lambda *_: pytest.fail('preparation while pickup is off')
    service.apply('tick')
    assert admission.starts == 0


def test_activation_schema_upgrade_preserves_enabled_board(setup):
    service, source, owner, admission = setup
    with service.store.locked() as db:
        db.execute('DROP TABLE activation')
        db.execute('CREATE TABLE activation (id INTEGER PRIMARY KEY, board TEXT)')
        db.execute('INSERT INTO activation VALUES (1, ?)', (admission.board,))
        db.commit()
    restarted = Delegation(service.home, admission, call=source, control_factory=lambda *_: owner)
    assert restarted.preview()['pickup_enabled']
    restarted.apply('deactivate')
    assert not restarted.preview()['pickup_enabled']


def test_tick_passes_follow_open_work_not_history(setup):
    service, source, owner, admission = setup
    ready(setup)
    passes, real = [], service._tick

    def counted(db, *, keys=None, **rest):
        passes.append(keys)
        return real(db, keys=keys, **rest)

    service._tick = counted
    key = service.preview()["tasks"][0]["key"]
    service.apply("tick")
    assert passes == [{key}]  # Open work: its own pass.
    service.stop("0")
    passes.clear()
    assert service.apply("tick")["tasks"][0]["status"] == "stopped"
    # Finished: no pass of its own, only the one that keeps admission moving.
    assert passes == [{None}]


class Stopping:
    """A stop Hermes is still clearing (``stop_progress``): verified only when the test says.
    ``stops`` counts what the one owner of stops would send: each press (its key) once."""

    def __init__(self, owner):
        self.owner, self.progress, self.stops, self.keys = owner, "stopping", 0, set()
        owner.stop_progress = lambda task: self.progress
        owner._workers_stopped = lambda task: self.progress is None
        owner.stop = self.stop

    def stop(self, task, origin="user", key=None):
        self.owner.tasks[task] = "stopped"
        if origin == "user" and key not in self.keys:
            self.keys.add(key)
            self.stops += 1
            if self.progress == "unverified":
                self.progress = "stopping"  # a new press tries again
        return dict(worker_stop_verified=self.progress is None)


def _feed_state(service):
    from reminders_kanban.workflow.attention import Attention

    return Attention(service).feed()["tasks"][0]["state"]


def test_card_is_never_stopped_before_the_stop_is_verified(setup, monkeypatch):
    """Desktop proof at 34c808e3: the card said Stopped while the run's stop was pending."""
    service, source, owner, admission = setup
    monkeypatch.setattr(admission.kb, "list_events", lambda *_: [], raising=False)
    ready(setup)
    stopping = Stopping(owner)
    response = service.stop("0")
    assert response["outcome"] == "stopping" and response["label"] is None
    assert response["task"]["status"] == "active"
    for _ in range(2):  # ticks only re-read the verdict: they never send the stop again
        row = service.apply("tick")["tasks"][0]
        assert row["status"] == "active"
        assert service.preview()["tasks"][0]["state"] == "active"
        assert _feed_state(service) == "active"
    assert stopping.stops == 1
    stopping.progress = None
    assert service.apply("tick")["tasks"][0]["status"] == "stopped"
    assert service.preview()["tasks"][0]["state"] == "stopped"
    assert _feed_state(service) == "stopped"
    assert stopping.stops == 1 and source.writes == 0


def test_a_stop_that_gave_up_needs_attention_and_only_stop_retries_it(setup, monkeypatch):
    service, source, owner, admission = setup
    monkeypatch.setattr(admission.kb, "list_events", lambda *_: [], raising=False)
    ready(setup)
    stopping = Stopping(owner)
    service.stop("0")
    stopping.progress = "unverified"
    for _ in range(2):
        assert service.apply("tick")["tasks"][0]["status"] == "needs_reconciliation"
        view = service.preview()["tasks"][0]
        assert view["state"] == "needs_reconciliation" and view["required_action"] == "reconcile"
        assert _feed_state(service) == "needs_reconciliation"
    assert stopping.stops == 1
    assert service.stop("0")["outcome"] == "stopping" and stopping.stops == 2
    stopping.progress = None
    assert service.stop("0")["outcome"] == "stopped"
    assert service.preview()["tasks"][0]["state"] == "stopped"


def test_a_pause_shows_working_until_verified(setup, monkeypatch):
    service, source, owner, admission = setup
    monkeypatch.setattr(admission.kb, "list_events", lambda *_: [], raising=False)
    expected = ready(setup)
    stopping = Stopping(owner)
    pauses = []

    def pause(task, origin="user", key=None):
        pauses.append((task, origin))
        owner.tasks[task] = "paused"
        return dict(worker_stop_verified=False)

    owner.pause = pause
    source.rows[0]["notes"] = "Changed notes"
    service.apply("tick")
    view = service.preview()["tasks"][0]
    assert view["state"] == "active" and view["stop_progress"] == "stopping"
    assert _feed_state(service) == "active"
    service.apply("tick")
    # Only ever the board's own pause, which the owner sends once and then only re-reads.
    assert set(pauses) == {("0", "automatic")}
    stopping.progress = "unverified"  # it gave up: Needs you, never Paused
    view = service.preview()["tasks"][0]
    assert view["state"] == "needs_reconciliation" and view["stop_progress"] == "unverified"
    stopping.progress = None
    service.apply("tick")
    view = service.preview()["tasks"][0]
    assert view["state"] == "paused" and view["stop_progress"] is None
    assert expected["id"] == "a"


def test_a_result_held_after_a_steer_offers_retry_before_accept_is_pressed(setup):
    """Decided 2026-12-08 with ticket 02: the result's run carries the steer, so the row reads
    with Retry in Accept's place from the first read, and the recovery route's Retry asks the
    chat again. Nobody pressed Accept. An unmarked result still offers Accept."""
    from reminders_kanban.api.recovery import retry
    from reminders_kanban.execution import STEERED_RESULT

    service, source, owner, admission = setup
    ready(setup)
    owner.tasks["0"] = "result"
    runs = [dict(id=4, outcome="review_requested", ended_at=1, metadata={"steered": True})]
    owner.observe = lambda task: dict(state=owner.tasks[task], runs=runs)
    held = dict(run_id=4, reason=STEERED_RESULT, kind="retry")
    row = service.preview()["tasks"][0]
    assert row["state"] == "result" and row["required_action"] == "retry"
    assert row["accept_refused"] == held
    assert service.apply("tick")["tasks"][0]["accept_refused"] == held
    assert owner.accepts == source.writes == 0
    reopened = []
    owner.retry_result = lambda task: reopened.append(task) or True
    assert retry(service, "a", 3)["status"] == "attention"  # another run: not this result's
    assert retry(service, "a", 4)["status"] == "ok"
    assert reopened == ["0"] and admission.starts == 2
    runs.append(dict(id=5, outcome="review_requested", ended_at=2, metadata={}))
    owner.tasks["0"] = "result"
    row = service.preview()["tasks"][0]
    assert row["accept_refused"] is None and row["required_action"] == "review"


@pytest.mark.parametrize("why", ["stale", "removed"])
def test_a_refused_accept_offers_retry_and_says_why(setup, why):
    from reminders_kanban.api.recovery import retry
    from reminders_kanban.execution import CHAT_REMOVED, STALE_RESULT, AcceptRefused

    service, source, owner, admission = setup
    expected = ready(setup)
    owner.tasks["0"] = "result"
    runs = [dict(id=4, outcome="review_requested", ended_at=1)]
    owner.observe = lambda task: dict(state=owner.tasks[task], runs=runs)
    reason = STALE_RESULT if why == "stale" else CHAT_REMOVED
    kind = "stale" if why == "stale" else "retry"

    def refuse(task, **_):
        raise AcceptRefused(reason, kind=kind)

    owner.accept = refuse
    with pytest.raises(AcceptRefused):
        service.apply("accept", expected=expected)
    row = service.preview()["tasks"][0]
    assert row["accept_refused"] == dict(run_id=4, reason=reason, kind=kind)
    assert row["state"] == "result" and row["required_action"] == "retry"
    assert not row.get("accept_intent") and source.writes == 0
    reopened = []
    owner.retry_result = lambda task: reopened.append(task) or True
    assert retry(service, "a", 3)["status"] == "attention"  # another run: not this result's
    assert retry(service, "a", 4)["status"] == "ok"
    assert reopened == ["0"] and admission.starts == 2
    # A newer result is not the refused one: Accept is offered for it again.
    runs.append(dict(id=5, outcome="review_requested", ended_at=2))
    owner.tasks["0"] = "result"
    row = service.preview()["tasks"][0]
    assert row["accept_refused"] is None and row["required_action"] == "review"
