"""Review round 9: one owner for stop and pause (``execution/stop.py``), on the real store,
admission and controls, with Hermes' chats stood in by ``FakeChat``. One-off (``Delegation``),
recurring (``OccurrenceDelegation``) and task-link surfaces."""

import copy
import threading
import time
from types import SimpleNamespace

import pytest
from fake_chat import FakeChat, FakeCron, handback
from test_delegation import Source
from test_occurrence import RecurringSource
from test_recurring import enable

from reminders_kanban.execution import TaskControl, board
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import runner as runner_module
from reminders_kanban.execution import stop as stop_module
from reminders_kanban.execution.admission import Admission
from reminders_kanban.runtime import board_for
from reminders_kanban.workflow.delegation import Delegation
from reminders_kanban.workflow.occurrence import OccurrenceDelegation


def wait_for(predicate, seconds=5):
    deadline = time.monotonic() + seconds
    while not predicate():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


@pytest.fixture
def hermes(tmp_path, monkeypatch):
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 1)
    monkeypatch.setattr(chat_module, "WATCH", 0.01)
    monkeypatch.setattr(runner_module, "POLL", 0.01)
    chats = FakeChat()
    home = tmp_path / "home"
    admission = Admission(home, chats=chats, cron=FakeCron())
    runner_module._SWEPT.discard(str(admission.path))
    runner_module._CHECKED.clear()
    yield SimpleNamespace(tmp=tmp_path, home=home, chats=chats, admission=admission)
    chats.release_all()


def one_off(hermes):
    source = Source()
    service = Delegation(hermes.tmp, hermes.admission, origin="https://owner.example",
                         call=source, write_link=source.link)
    with service.setup.locked() as db:
        state = service.setup.read(db)
        state.update(selected_list_ids=["list"], selection_saved=True)
        service.setup.save(db, state)
    service.apply("activate")
    service.apply("ready", expected=copy.deepcopy(source.rows[0]))
    service.apply("tick")
    return service, source


def recurring(hermes):
    source = RecurringSource()
    kwargs = dict(origin="https://owner.example", call=source, write_link=source.link)
    base = Delegation(hermes.tmp, hermes.admission, **kwargs)
    with base.setup.locked() as db:
        state = base.setup.read(db)
        state.update(selected_list_ids=["list"], selection_saved=True)
        base.setup.save(db, state)
    base.apply("activate")
    service = OccurrenceDelegation(hermes.tmp, hermes.admission, **kwargs)
    enable((service, source, None, None))
    return service, source


def task_of(service):
    with service.store.connection() as db:
        return service._rows(db)[0]["task_id"]


def chat_of(hermes, task):
    with board.connect_closing(hermes.admission.path) as conn:
        return board.get_task(conn, task).session_id


def control(hermes, read):
    with hermes.admission.serialized() as conn:
        return read(TaskControl(conn, hermes.admission.kb))


def running(hermes, service):
    """The task's first board turn runs in its chat."""
    task = task_of(service)
    wait_for(lambda: chat_of(hermes, task)
             and "started" in hermes.chats.statuses(chat_of(hermes, task)))
    return task, chat_of(hermes, task)


def last_run(hermes, task):
    with board.connect_closing(hermes.admission.path) as conn:
        return board.list_runs(conn, task)[-1]


def verdict_clock(monkeypatch):
    """``time.monotonic()`` as each stop verdict is written, not when a test reads it."""
    written = []
    write = stop_module._verdict

    def timed(*args, **kwargs):
        written.append(time.monotonic())
        return write(*args, **kwargs)

    monkeypatch.setattr(stop_module, "_verdict", timed)
    return written


def link_state(hermes, task):
    from reminders_kanban.api.task_links import observe

    return observe(board=board_for(hermes.home), task=task, profile="default",
                   home=hermes.home)["state"]


@pytest.fixture(params=["one-off", "recurring"])
def surface(request, hermes):
    return one_off(hermes) if request.param == "one-off" else recurring(hermes)


# A: an automatic stop is sent at most once per run; only a new press of Stop sends again.

def test_a_tick_never_resends_a_stop_whose_receipt_was_lost(hermes, surface, monkeypatch):
    """Item 1 (delegation.py:1082): Stop gave up while Hermes was down, and the process died
    before the board saved its receipt. After the restart a tick only re-reads the verdict:
    the message the person typed since is left alone."""
    service, _ = surface
    task, chat_id = running(hermes, service)
    hermes.chats.down = True
    key = service.apply("stop", occurrence_id=service.preview()["tasks"][0]["key"]) \
        if isinstance(service, OccurrenceDelegation) else service.stop(task)
    assert key["outcome"] in ("stopping", "needs_reconciliation")
    wait_for(lambda: last_run(hermes, task).metadata["stop"] == "unverified")
    with service.store.locked() as db:  # the receipt never reached the board's row
        row = service._rows(db)[0]
        row.pop("stop_receipt", None)
        service._save(db, row)
    hermes.chats.down = False
    hermes.chats.interrupt(chat_id)  # the person stops that turn in Desktop, then types
    typed = hermes.chats.type(chat_id, "My own message")
    wait_for(lambda: typed["status"] == "started")
    stops = list(hermes.chats.stops)
    for _ in range(2):
        service.apply("tick")
    time.sleep(0.3)
    assert typed["status"] == "started" and hermes.chats.stops == stops
    assert service.preview()["tasks"][0]["state"] == "needs_reconciliation"
    assert link_state(hermes, task) == "needs_reconciliation"


def test_a_repeated_source_edit_never_resends_the_automatic_pause(hermes, surface):
    """Item 1 (source.py:103): an edit paused the task while Hermes was down, so that pause
    gave up. Editing the reminder again, and every tick after, only re-reads its verdict."""
    service, source = surface
    task, chat_id = running(hermes, service)
    hermes.chats.down = True
    source.rows[0]["notes"] = "Changed notes"
    service.apply("tick")
    wait_for(lambda: last_run(hermes, task).metadata.get("stop") == "unverified")
    hermes.chats.down = False
    hermes.chats.interrupt(chat_id)  # the person stops that turn in Desktop, then types
    typed = hermes.chats.type(chat_id, "My own message")
    wait_for(lambda: typed["status"] == "started")
    stops = list(hermes.chats.stops)
    source.rows[0]["notes"] = "Changed again"
    for _ in range(3):
        service.apply("tick")
    time.sleep(0.3)
    assert typed["status"] == "started" and hermes.chats.stops == stops
    assert service.preview()["tasks"][0]["state"] == "needs_reconciliation"
    assert link_state(hermes, task) == "needs_reconciliation"


def test_a_press_while_the_board_stop_works_is_never_sent_later_by_a_tick(hermes,
                                                                          monkeypatch):
    """The board's own pause is still working (Hermes is down) when the person presses Stop:
    that stop answers the press. Once it gives up, ticks replay the press and only re-read; a
    new press sends."""
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 7)  # outlasts the tick's own wait
    service, source = one_off(hermes)
    task, chat_id = running(hermes, service)
    hermes.chats.down = True
    source.rows[0]["notes"] = "Changed notes"
    service.apply("tick")
    assert control(hermes, lambda tc: tc.stop_progress(task)) == "stopping"
    assert service.stop(task)["outcome"] == "stopping"
    wait_for(lambda: last_run(hermes, task).metadata.get("stop") == "unverified", 10)
    hermes.chats.down = False
    hermes.chats.interrupt(chat_id)
    typed = hermes.chats.type(chat_id, "My own message")
    wait_for(lambda: typed["status"] == "started")
    for _ in range(2):
        service.apply("tick")
    time.sleep(0.3)
    assert typed["status"] == "started" and hermes.chats.stops == []
    assert service.stop(task)["outcome"] == "stopped"  # a new press sends
    assert typed["outcome"] == "interrupted"


# B: a parked board reply never hides a turn still running in the chat.

def test_a_source_edit_stops_a_live_turn_behind_a_parked_reply(hermes, surface):
    """Item 3 (occurrence.py:615): the agent asked and its turn is still winding down; the
    person's reply parked the task for admission. A source edit then must stop that turn, and
    the task shows Paused only once that stop is verified."""
    service, source = surface
    task, chat_id = running(hermes, service)
    assert handback(hermes.home, chat_id, hermes.chats, question="Which blue?")["ok"]
    with hermes.admission.serialized() as conn:
        tc = TaskControl(conn, hermes.admission.kb)
        wait_for(lambda: tc.observe(task)["state"] == "question" and tc._workers_stopped(task))
        tc.comment(task, "reply", "Navy")
        assert tc.resume(task)
    hermes.admission.ready(task)
    ask = hermes.chats.entries(chat_id)[0]
    assert ask["status"] == "started"  # the asking turn is still running
    source.rows[0]["notes"] = "Changed notes"
    service.apply("tick")
    wait_for(lambda: ask["status"] == "terminal")
    assert ask["outcome"] == "interrupted"
    wait_for(lambda: service.preview()["tasks"][0]["state"] in ("paused", "needs_reconciliation")
             and link_state(hermes, task) == "paused")
    assert last_run(hermes, task).metadata["stop"] == "verified"
    assert control(hermes, lambda tc: tc._workers_stopped(task))


def test_a_crash_before_the_paused_row_is_saved_still_stops_the_chat(hermes, monkeypatch):
    """occurrence.py: the source-edit pause records its stop request before the paused row.
    A crash between the two writes leaves a stop that was sent, never a Paused card whose
    chat was never stopped; the next tick only re-reads that stop and saves the row."""
    service, source = recurring(hermes)
    task, chat_id = running(hermes, service)
    save = service._save
    crashed = []

    def crash(db, row):
        if row.get("status") == "needs_reconciliation" and not crashed:
            crashed.append(True)
            raise RuntimeError("crashed")
        return save(db, row)

    monkeypatch.setattr(service, "_save", crash)
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 60)  # a stop that verifies never races it
    source.rows[0]["notes"] = "Changed notes"
    with pytest.raises(RuntimeError):
        service.apply("tick")
    assert last_run(hermes, task).metadata.get("stop_request")  # the stop went out first
    sent = len(hermes.chats.stops)
    wait_for(lambda: last_run(hermes, task).metadata.get("stop") == "verified")
    service.apply("tick")
    assert len(hermes.chats.stops) == sent  # the tick only re-read it
    wait_for(lambda: service.preview()["tasks"][0]["state"] in ("paused", "needs_reconciliation"))


# C: the minute is a hard wall clock for the whole stop.

def test_a_stop_gives_up_at_the_deadline_while_the_runs_lock_is_held(hermes, surface,
                                                                    monkeypatch):
    """Item 2 (board.py:545, runner.py:430): the run's watcher hangs holding the run's lock.
    The stop sends nothing and records that it gave up once its minute is over.
    Proven by order, not by the wall clock: the watcher holds the lock until the verdict is read."""
    service, _ = surface
    task, chat_id = running(hermes, service)
    release, inside, out = threading.Event(), threading.Event(), threading.Event()

    def hung(self, *args, **kwargs):
        inside.set()
        release.wait(30)
        out.set()
        return False

    monkeypatch.setattr(runner_module.Runner, "_advance", hung)
    assert inside.wait(5)
    try:
        hermes.chats.stops.clear()
        written, started = verdict_clock(monkeypatch), time.monotonic()
        control(hermes, lambda tc: tc.stop(task))
        wait_for(lambda: last_run(hermes, task).metadata.get("stop") == "unverified")
        assert not out.is_set()  # the watcher still holds the lock: the verdict did not wait
        assert written[0] - started >= chat_module.STOP_LIMIT  # nor was it written early
        assert hermes.chats.stops == []  # nothing was sent after the deadline
        service.apply("tick")
        assert service.preview()["tasks"][0]["state"] == "needs_reconciliation"
    finally:
        release.set()


def test_a_stop_records_its_verdict_at_the_deadline_whatever_hermes_does(hermes, surface,
                                                                        monkeypatch):
    """Item 2: a Hermes that takes the stop's calls and never answers them, nor the socket's
    close, still gets a verdict at the deadline (gave up), never a stop stuck at pending.
    Proven by order, not by the wall clock: Hermes holds the call until the verdict is read."""
    from contextlib import contextmanager

    # The stop's budget also pays for its own bookkeeping before the call; on a loaded machine
    # that took most of a second, so give it room to reach Hermes.
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 2)
    service, _ = surface
    task, chat_id = running(hermes, service)
    taken, answer = threading.Event(), threading.Event()

    @contextmanager
    def gateway(start=False, deadline=None):
        def call(method, **params):
            if method == "prompt.cancel":
                taken.set()
                answer.wait(30)  # taken, never answered (the real call's own wait is bounded)
            return {"stored_session_id": chat_id}

        try:
            yield call
        finally:
            answer.wait(30)  # nor the socket's close

    # The real stop round (``Chats.clear``) against that gateway.
    monkeypatch.setattr(hermes.chats, "_gateway", gateway)
    monkeypatch.setattr(hermes.chats, "clear",
                        lambda *args, **kwargs: chat_module.Chats.clear(hermes.chats, *args,
                                                                         **kwargs))
    written, started = verdict_clock(monkeypatch), time.monotonic()
    try:
        control(hermes, lambda tc: tc.stop(task))
        wait_for(lambda: last_run(hermes, task).metadata.get("stop") == "unverified")
        assert taken.is_set()  # Hermes took the call, and still holds it: the verdict did not wait
        assert written[0] - started >= chat_module.STOP_LIMIT  # nor was it written early
        assert link_state(hermes, task) == "needs_reconciliation"
    finally:
        answer.set()


# D: a check-off never finalizes while the chat still has a running turn.

def test_a_check_off_waits_for_the_running_turn(hermes, surface):
    """Item 4 (runner.py:352, execution/__init__.py:246): the agent handed back and its turn is
    still running when the person checks the reminder off. Nothing is in flight only once
    Hermes shows the chat quiet, so the check-off completes on a later tick."""
    service, source = surface
    task, chat_id = running(hermes, service)
    assert handback(hermes.home, chat_id, hermes.chats, summary="Blue")["ok"]
    # The watcher let go of the run's lock once the result was published.
    wait_for(lambda: control(hermes, lambda tc: tc.observe(task)["state"] == "result"
                             and tc._workers_stopped(task)))
    turn = hermes.chats.entries(chat_id)[0]
    assert turn["status"] == "started"
    if isinstance(service, OccurrenceDelegation):
        source("complete-occurrence", expected=copy.deepcopy(source.rows[0]))
    else:
        source.rows[0]["completed"] = True
    service.apply("tick")
    assert control(hermes, lambda tc: tc.observe(task)["state"]) == "result"
    # Meanwhile the card shows the result, never Paused: nothing was stopped.
    assert service.preview()["tasks"][0]["state"] == "result"
    assert link_state(hermes, task) == "result"
    hermes.chats.finish(chat_id)
    wait_for(lambda: not hermes.chats.busy(chat_id))
    service.apply("tick")
    assert control(hermes, lambda tc: tc.observe(task)["state"]) == "done"
