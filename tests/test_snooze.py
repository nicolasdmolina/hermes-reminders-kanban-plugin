import sqlite3
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_attention import conversation, submission  # noqa: F401
from test_delegation import setup  # noqa: F401

from reminders_kanban.api.attention import router as attention_router
from reminders_kanban.api.delegation import service
from reminders_kanban.api.snooze import router as snooze_router
from reminders_kanban.workflow import snooze as snoozes

NOW = datetime(2026, 12, 2, 15, 0, tzinfo=UTC)
LATER = "2026-12-02T18:00:00Z"


@pytest.fixture
def board(conversation, monkeypatch):  # noqa: F811
    attention, source, owner, admission, phase, comments = conversation
    clock = SimpleNamespace(now=NOW)
    monkeypatch.setattr(snoozes, "now", lambda: clock.now)
    app = FastAPI()
    app.include_router(attention_router)
    app.include_router(snooze_router)
    app.dependency_overrides[service] = lambda: attention.owner
    return SimpleNamespace(client=TestClient(app), attention=attention, source=source,
                           owner=owner, admission=admission, phase=phase, clock=clock)


def feed(board):
    return board.client.get("/attention").json()


def snooze(board, until=LATER, token=None, **extra):
    token = token or feed(board)["tasks"][0]["attention_token"]
    body = dict(task_id="0", token=token, **extra)
    if "clear" not in extra:
        body["until"] = until
    return board.client.post("/attention/snooze", json=body)


def test_snoozed_task_leaves_the_needs_you_count(board):
    board.phase("question")
    before = feed(board)
    task = before["tasks"][0]
    assert task["attention_token"] == task["attention"]["token"]
    assert task["snooze"] is None
    assert (before["needs_you_count"], before["snoozed_count"]) == (1, 0)

    answer = snooze(board).json()
    assert answer == dict(status="ok", task_id="0", token=task["attention_token"],
                          snooze={"until": LATER, "woke": False})
    after = feed(board)
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    assert (after["needs_you_count"], after["snoozed_count"]) == (0, 1)
    assert after["tasks"][0]["required_action"] == "reply"


def test_snooze_is_safe_to_repeat_and_clear(board):
    board.phase("question")
    token = feed(board)["tasks"][0]["attention_token"]
    assert snooze(board).json()["status"] == "ok"
    with board.attention.owner.store.connection() as db:
        created = db.execute("SELECT created_at FROM attention_snoozes").fetchone()[0]
    board.clock.now = NOW + timedelta(minutes=5)
    assert snooze(board).json()["snooze"] == {"until": LATER, "woke": False}
    with board.attention.owner.store.connection() as db:
        rows = db.execute("SELECT created_at FROM attention_snoozes").fetchall()
    assert [row[0] for row in rows] == [created]

    for _ in range(2):
        cleared = snooze(board, token=token, clear=True).json()
        assert cleared == dict(status="ok", task_id="0", token=token, snooze=None)
    after = feed(board)
    assert after["tasks"][0]["snooze"] is None
    assert (after["needs_you_count"], after["snoozed_count"]) == (1, 0)


def test_indefinite_snooze_never_runs_out(board):
    board.phase("question")
    assert snooze(board, until=None).json()["snooze"] == {"until": None, "woke": False}
    board.clock.now = NOW + timedelta(days=400)
    assert feed(board)["tasks"][0]["snooze"] == {"until": None, "woke": False}


def test_stale_token_and_past_time_are_refused(board):
    board.phase("question")
    old = feed(board)["tasks"][0]["attention_token"]
    board.phase("question")
    stale = snooze(board, token=old).json()
    assert (stale["status"], stale["reason"]) == ("conflict", "attention_changed")
    assert stale["task"]["attention_token"] != old
    past = snooze(board, until="2026-12-02T14:59:00Z").json()
    assert (past["status"], past["reason"]) == ("attention", "snooze_in_past")
    now = snooze(board, until="2026-12-02T15:00:00Z").json()
    assert now["reason"] == "snooze_in_past"
    assert feed(board)["snoozed_count"] == 0


def test_malformed_requests_are_rejected(board):
    board.phase("question")
    token = feed(board)["tasks"][0]["attention_token"]
    post = lambda body: board.client.post("/attention/snooze", json=body).status_code  # noqa: E731
    assert post(dict(task_id="0", token=token)) == 422
    assert post(dict(task_id="0", token=token, until=LATER, clear=True)) == 422
    assert post(dict(task_id="0", token=token, until="2026-12-02T18:00:00")) == 422
    assert post(dict(task_id="0", token=token, until=LATER, board="other")) == 422
    unknown = board.client.post("/attention/snooze", json=dict(task_id="nope", token=token,
                                                               until=LATER)).json()
    assert unknown["status"] == "attention"


def test_snooze_runs_out_on_the_next_read_woke_and_silent(board):
    board.phase("question")
    cursor = feed(board)["cursor"]
    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 17, 59, tzinfo=UTC)
    assert feed(board)["snoozed_count"] == 1
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    after = board.client.get(f"/attention?after={cursor}").json()
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": True}
    assert (after["needs_you_count"], after["snoozed_count"]) == (1, 0)
    # A timed wake is no new attention: no event, so no notification.
    assert after["events"] == []
    assert after["cursor"] == cursor


def test_new_question_wakes_early_and_still_notifies(board):
    board.phase("question")
    cursor = feed(board)["cursor"]
    snooze(board)
    board.phase("question")
    after = board.client.get(f"/attention?after={cursor}").json()
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": True}
    assert (after["needs_you_count"], after["snoozed_count"]) == (1, 0)
    assert [event["kind"] for event in after["events"]] == ["question"]
    assert after["events"][0]["token"] == after["tasks"][0]["attention_token"]


def test_new_result_wakes_early(board):
    board.phase("result")
    snooze(board)
    board.phase("result")
    assert feed(board)["tasks"][0]["snooze"] == {"until": LATER, "woke": True}


def test_progress_never_wakes(board):
    board.phase("question")
    snooze(board)
    events = board.admission.kb.list_events()
    for kind in ("progress", "heartbeat", "commented"):
        events.append(SimpleNamespace(id=len(events) + 1, run_id=1, kind=kind, payload={}))
    after = feed(board)
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    assert after["needs_you_count"] == 0


def test_failure_has_a_token_and_a_new_failure_wakes(board):
    board.phase("failed")
    runs = [dict(id=1, ended_at=1, outcome="failed")]
    observe = board.owner.observe
    board.owner.observe = lambda task: dict(observe(task), runs=list(runs))
    task = feed(board)["tasks"][0]
    assert task["required_action"] == "reconcile" and task["attention"] is None
    assert task["attention_token"].endswith(":reconcile:1")
    snooze(board)
    assert feed(board)["snoozed_count"] == 1
    # The owner saving the failure's recovery is not a new need (#230), so the snooze holds.
    board.attention.owner.apply("tick")
    assert feed(board)["tasks"][0]["attention_token"] == task["attention_token"]
    assert feed(board)["snoozed_count"] == 1
    runs.append(dict(id=2, ended_at=None, outcome="scheduled"))
    assert feed(board)["snoozed_count"] == 1
    runs.append(dict(id=3, ended_at=3, outcome="failed"))
    after = feed(board)
    assert after["tasks"][0]["snooze"]["woke"] is True
    assert after["needs_you_count"] == 1


def test_snooze_ends_once_the_task_no_longer_needs_you(board):
    board.phase("question")
    snooze(board)
    assert board.attention.submit(**submission(board.attention))["status"] == "submitted"
    after = feed(board)
    assert after["tasks"][0]["required_action"] is None
    assert after["tasks"][0]["attention_token"] is None
    with board.attention.owner.store.connection() as db:
        assert db.execute("SELECT COUNT(*) FROM attention_snoozes").fetchone()[0] == 0


def saved_snoozes(board):
    with board.attention.owner.store.connection() as db:
        return [dict(row) for row in db.execute("SELECT * FROM attention_snoozes")]


def reminders(board, down):
    """The owner tick reads Reminders: an outage leaves the task waiting for Reminders."""
    board.source.denied = down
    board.attention.owner.apply("tick")


# Access denied (or a locked Mac), a timeout, and any other helper failure.
@pytest.mark.parametrize("outage", ["access_denied", "uncertain", "failed"])
def test_a_reminders_outage_keeps_the_snooze(board, outage):
    board.phase("question")
    snooze(board)
    saved = saved_snoozes(board)
    reminders(board, outage)
    for _ in range(2):
        during = feed(board)
        task = during["tasks"][0]
        assert (task["wait_reason"], task["required_action"]) == ("source_unavailable", None)
        assert (task["attention_token"], task["snooze"]) == (None, None)
        assert (during["needs_you_count"], during["snoozed_count"]) == (0, 0)
        assert saved_snoozes(board) == saved
    reminders(board, False)
    after = feed(board)
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    assert (after["needs_you_count"], after["snoozed_count"]) == (0, 1)


def test_a_reminders_outage_keeps_the_woke_mark(board):
    board.phase("question")
    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    assert feed(board)["tasks"][0]["snooze"] == {"until": LATER, "woke": True}
    reminders(board, True)
    feed(board)
    reminders(board, False)
    after = feed(board)
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": True}
    assert (after["needs_you_count"], after["snoozed_count"]) == (1, 0)


def test_a_result_checked_off_during_an_outage_ends_its_snooze_once_accepted(board):
    board.phase("result")
    snooze(board)
    reminders(board, True)
    board.source.rows[0]["completed"] = True
    reminders(board, False)
    task = feed(board)["tasks"][0]
    assert (task["state"], task["wait_reason"], task["snooze"]) == ("done", None, None)
    assert saved_snoozes(board) == []


def test_opening_a_card_while_reminders_is_unavailable_keeps_its_snooze(board):
    board.phase("question")
    snooze(board)
    reminders(board, True)
    assert acknowledge(board).json()["cleared"] is False
    reminders(board, False)
    assert feed(board)["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    # A snooze whose time has run out is over whatever Reminders says: opening clears the mark.
    reminders(board, True)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    assert acknowledge(board).json()["cleared"] is True
    reminders(board, False)
    assert feed(board)["tasks"][0]["snooze"] is None


def test_every_desktop_reading_this_hermes_sees_the_snooze(board):
    board.phase("question")
    snooze(board)
    other = FastAPI()
    other.include_router(attention_router)
    other.dependency_overrides[service] = lambda: board.attention.owner
    assert TestClient(other).get("/attention").json()["tasks"][0]["snooze"] == {"until": LATER,
                                                                              "woke": False}


def desktop(board):
    """A second Desktop on the same Hermes: its own client over the same owner store."""
    other = FastAPI()
    other.include_router(attention_router)
    other.include_router(snooze_router)
    other.dependency_overrides[service] = lambda: board.attention.owner
    return TestClient(other)


def test_a_read_keeps_a_snooze_another_desktop_saves_while_it_looks(board, monkeypatch):
    board.phase("active")
    other = desktop(board)
    derive = snoozes.derive

    def meanwhile(db, tasks, *args, **kwargs):
        # This Desktop's read has its tasks: none needs you. Then Hermes asks, and the other
        # Desktop snoozes the new question before this read finishes.
        monkeypatch.setattr(snoozes, "derive", derive)
        assert tasks[0]["required_action"] is None
        board.phase("question")
        token = other.get("/attention").json()["tasks"][0]["attention_token"]
        saved = other.post("/attention/snooze", json=dict(task_id="0", token=token, until=LATER))
        assert saved.json()["status"] == "ok"
        return derive(db, tasks, *args, **kwargs)

    monkeypatch.setattr(snoozes, "derive", meanwhile)
    assert feed(board)["tasks"][0]["required_action"] is None
    after = feed(board)
    assert after["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    assert (after["needs_you_count"], after["snoozed_count"]) == (0, 1)
    assert other.get("/attention").json()["snoozed_count"] == 1


def test_a_woke_task_another_desktop_snoozes_again_stays_snoozed_when_opened_here(board):
    board.phase("question")
    other = desktop(board)
    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    token = other.get("/attention").json()["tasks"][0]["attention_token"]
    assert feed(board)["tasks"][0]["snooze"] == {"until": LATER, "woke": True}
    again = other.post("/attention/snooze",
                       json=dict(task_id="0", token=token, until="2026-12-03T09:00:00Z")).json()
    assert again["snooze"] == {"until": "2026-12-03T09:00:00Z", "woke": False}
    # This Desktop opens the card it still shows Woke.
    assert acknowledge(board).json()["cleared"] is False
    for read in (feed(board), other.get("/attention").json()):
        assert read["tasks"][0]["snooze"] == {"until": "2026-12-03T09:00:00Z", "woke": False}
        assert (read["needs_you_count"], read["snoozed_count"]) == (0, 1)


def test_snooze_never_writes_the_reminder(board):
    board.phase("question")
    before = [dict(row) for row in board.source.rows]
    writes = board.source.writes
    snooze(board)
    feed(board)
    snooze(board, token=feed(board)["tasks"][0]["attention_token"], clear=True)
    assert board.source.writes == writes
    assert [dict(row) for row in board.source.rows] == before


def acknowledge(board, task_id="0"):
    return board.client.post("/attention/snooze/acknowledge", json=dict(task_id=task_id))


def test_opening_a_woke_task_clears_the_mark_for_every_desktop_once(board):
    board.phase("question")
    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    other = FastAPI()
    other.include_router(attention_router)
    other.dependency_overrides[service] = lambda: board.attention.owner
    elsewhere = lambda: TestClient(other).get("/attention").json()["tasks"][0]["snooze"]  # noqa: E731
    assert elsewhere() == {"until": LATER, "woke": True}

    assert acknowledge(board).json() == dict(status="ok", task_id="0", cleared=True)
    assert acknowledge(board).json() == dict(status="ok", task_id="0", cleared=False)
    assert elsewhere() is None
    board.clock.now = NOW + timedelta(days=2)
    after = feed(board)
    assert after["tasks"][0]["snooze"] is None
    assert (after["needs_you_count"], after["snoozed_count"]) == (1, 0)


def test_acknowledge_keeps_a_running_snooze_and_clears_an_early_wake(board):
    board.phase("question")
    snooze(board)
    assert acknowledge(board).json()["cleared"] is False
    assert feed(board)["tasks"][0]["snooze"] == {"until": LATER, "woke": False}
    board.phase("question")
    assert feed(board)["tasks"][0]["snooze"]["woke"] is True
    assert acknowledge(board).json()["cleared"] is True
    assert feed(board)["tasks"][0]["snooze"] is None


def test_acknowledge_keeps_a_snooze_saved_after_it_looked(tmp_path):
    db = sqlite3.connect(tmp_path / "store.sqlite3")
    db.row_factory = sqlite3.Row
    db.executescript(snoozes.SCHEMA)
    db.execute("INSERT INTO attention_snoozes VALUES ('0', 'o', 'old', ?, ?)", (LATER, LATER))

    def token_now():
        # Meanwhile Hermes asks something new, and another Desktop snoozes it.
        db.execute("INSERT OR REPLACE INTO attention_snoozes VALUES ('0', 'o', 'new', NULL, ?)",
                   (LATER,))
        return "new"

    assert snoozes.acknowledge(db, "0", token_now, NOW) is False
    assert dict(db.execute("SELECT token, until FROM attention_snoozes").fetchone()) == \
        dict(token="new", until=None)


def test_wake_by_hand_leaves_no_mark_and_a_woke_task_snoozes_again(board):
    board.phase("question")
    token = feed(board)["tasks"][0]["attention_token"]
    snooze(board)
    snooze(board, token=token, clear=True)
    assert feed(board)["tasks"][0]["snooze"] is None

    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    assert feed(board)["tasks"][0]["snooze"]["woke"] is True
    again = snooze(board, until="2026-12-03T09:00:00Z").json()
    assert again["snooze"] == {"until": "2026-12-03T09:00:00Z", "woke": False}
    assert feed(board)["snoozed_count"] == 1


def test_a_woke_task_that_no_longer_needs_you_has_no_mark(board):
    board.phase("question")
    snooze(board)
    board.clock.now = datetime(2026, 12, 2, 18, 0, tzinfo=UTC)
    assert feed(board)["tasks"][0]["snooze"]["woke"] is True
    assert board.attention.submit(**submission(board.attention))["status"] == "submitted"
    assert feed(board)["tasks"][0]["snooze"] is None
    with board.attention.owner.store.connection() as db:
        assert db.execute("SELECT COUNT(*) FROM attention_snoozes").fetchone()[0] == 0


def test_acknowledge_is_safe_for_unknown_tasks_and_rejects_bad_bodies(board):
    board.phase("question")
    assert acknowledge(board, "nope").json() == dict(status="ok", task_id="nope", cleared=False)
    post = lambda body: board.client.post("/attention/snooze/acknowledge",  # noqa: E731
                                          json=body).status_code
    assert post({}) == 422
    assert post(dict(task_id="")) == 422
    assert post(dict(task_id="0", token="x")) == 422
