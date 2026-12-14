import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from reminders_kanban.api import task_links
from reminders_kanban.links import Links, link_url


def observation(**binding):
    return dict(
        task={"assignee": binding["profile"], "block_reason": "Color?"},
        state="question",
        summary="Color?",
        comments=[],
        runs=[{"session_id": "one"}],
    )


def test_identity_history_and_replay(tmp_path):
    store = Links(tmp_path)
    owner, link = store.bind("reminder", "first", "board", "task-1", "default")
    assert store.bind("reminder", "first", "board", "task-1", "default") == (owner, link)
    assert store.bind("reminder", "second", "board", "task-2", "default") == (owner, link)
    store.bind("reminder", "first", "board", "task-1", "default")
    current = store.resolve(owner, link, observation)
    assert current["current_occurrence_id"] == "second"
    assert current["question"] == "Color?" and current["result"] is None
    assert current["actions"] == ["comment", "resume"]
    history = store.resolve(owner, link, observation, "first")
    assert history["historical"] and history["actions"] == []
    assert history["binding"]["task"] == "task-1"
    with pytest.raises(ValueError):
        store.bind("reminder", "first", "board", "different", "default")
    assert store.bind("copied-reminder", "first", "board", "task-3", "default")[1] != link


def test_a_working_task_with_a_chat_offers_a_message(tmp_path):
    store = Links(tmp_path)
    owner, link = store.bind("reminder", "first", "board", "task-1", "default")

    def working(session_id):
        return lambda **binding: dict(
            task={"assignee": binding["profile"], "session_id": session_id}, state="active",
            host_status="running", summary=None, comments=[], runs=[])

    assert store.resolve(owner, link, working("chat-1"))["actions"] == ["pause", "stop", "say"]
    assert store.resolve(owner, link, working(None))["actions"] == ["pause", "stop"]
    store.bind("reminder", "second", "board", "task-2", "default")
    assert store.resolve(owner, link, working("chat-1"), "first")["actions"] == []


def test_owner_and_reconnect(tmp_path):
    store = Links(tmp_path)
    owner, link = store.bind("r", "o", "b", "t", "default")

    def forbidden(**kwargs):
        pytest.fail("wrong owner must not read a task")

    assert store.resolve("other", link, forbidden)["status"] == "wrong_owner"
    assert (
        Links(tmp_path / "another-profile").resolve(owner, link, forbidden)["status"]
        == "wrong_owner"
    )

    def offline(**kwargs):
        raise OSError("offline")

    failed = store.resolve(owner, link, offline)
    restored = Links(tmp_path).resolve(owner, link, observation)
    assert failed["status"] == "unavailable_owner"
    assert failed["destination"] == restored["destination"]

    def reassigned(**kwargs):
        return {**observation(**kwargs), "task": {"assignee": "another"}}

    assert store.resolve(owner, link, reassigned)["status"] == "wrong_owner"


@pytest.mark.parametrize(
    "origin",
    [
        "http://mac",
        "https://localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://user:pass@mac",
        "https://mac?token=x",
        "https://mac/#token",
    ],
)
def test_links_reject_credentials_and_localhost(origin):
    with pytest.raises(ValueError):
        link_url(origin, "owner", "link", "default")


def test_route_boundary(tmp_path, monkeypatch):
    store = Links(tmp_path)
    owner, link = store.bind("r", "o", "b", "t", "default")
    app = FastAPI()
    app.include_router(task_links.router)
    client = TestClient(app)
    url = f"/task-links/{owner}/{link}"

    # Sign-in is Hermes' own: its dashboard answers 401 before any plugin route runs.
    monkeypatch.setattr(task_links, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(task_links, "observe", observation)
    response = client.get(url)
    assert response.json()["status"] == "resolved"
    assert "title" in response.json()
    assert response.headers["cache-control"] == "no-store"
    assert client.post(url).status_code == 405
    assert link_url("https://owner.example", owner, link, "default") == (
        f"https://owner.example/reminders?owner={owner}&link={link}&profile=default"
    )


def test_accepted_and_historical_results_keep_delivery(tmp_path):
    links = Links(tmp_path)
    owner, link = links.bind("r", "first", "b", "t", "default")
    work = observation(profile="default")
    work.update(
        state="result",
        summary="Actual delivered blue result",
        runs=[
            dict(
                id=1,
                profile="default",
                outcome="review_requested",
                summary="Actual delivered blue result",
                metadata=None,
            ),
        ],
    )

    def read(**kwargs):
        return work

    assert links.resolve(owner, link, read)["result"] == "Actual delivered blue result"
    work.update(state="done", summary="Review approved without additional evidence.")
    work["runs"].append(
        dict(
            id=2,
            profile="default",
            outcome="completed",
            summary=work["summary"],
            metadata={"source_status": "review", "approval": "manual"},
        )
    )
    assert links.resolve(owner, link, read)["result"] == "Actual delivered blue result"
    links.bind("r", "second", "b", "t2", "default")
    history = links.resolve(owner, link, read, "first")
    assert history["historical"] and history["result"] == "Actual delivered blue result"


LEGACY_SCHEMA = """
CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, assignee TEXT,
    status TEXT NOT NULL, priority INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER NOT NULL,
    started_at INTEGER, completed_at INTEGER, workspace_kind TEXT NOT NULL DEFAULT 'scratch',
    workspace_path TEXT, claim_lock TEXT, result TEXT, idempotency_key TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, current_run_id INTEGER, block_kind TEXT,
    max_retries INTEGER);
CREATE TABLE task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
    profile TEXT, step_key TEXT, status TEXT NOT NULL, worker_pid INTEGER,
    started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, summary TEXT, metadata TEXT,
    error TEXT);
CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
    author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
    run_id INTEGER, kind TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL);
"""


def legacy_board(home, board="reminders-kanban"):
    """A task delegated before beta.3, still on its Hermes Kanban board, ending in a result."""
    import sqlite3

    path = home / "kanban" / "boards" / board / "kanban.db"
    path.parent.mkdir(parents=True)
    with sqlite3.connect(path) as db:
        db.executescript(LEGACY_SCHEMA)
        db.execute("INSERT INTO task_runs(id, task_id, profile, status, started_at, ended_at, "
                   "outcome, summary) VALUES (7, 't_old', 'default', 'review', 1, 2, "
                   "'review_requested', 'Keep Markdown.')")
        db.execute("INSERT INTO tasks(id, title, body, assignee, status, created_at, result, "
                   "idempotency_key, current_run_id, max_retries) VALUES ('t_old', 'Memory?', "
                   "'Ask a council', 'default', 'review', 1, 'Keep Markdown.', 'occ-1', NULL, 1)")
        db.execute("INSERT INTO task_comments(task_id, author, body, created_at) "
                   "VALUES ('t_old', 'user', 'thanks', 3)")
        db.execute("INSERT INTO task_events(task_id, run_id, kind, created_at) "
                   "VALUES ('t_old', 7, 'review_requested', 2)")
    return path


def test_a_task_from_before_the_store_moved_still_opens(tmp_path):
    from reminders_kanban.execution import board

    home = tmp_path / "hermes"
    legacy_board(home)
    owner, link = Links(home).bind("reminder", "occ-1", "reminders-kanban", "t_old", "default")

    opened = Links(home).resolve(owner, link, lambda **kw: task_links.observe(home=home, **kw))

    assert opened["status"] == "resolved"
    assert opened["state"] == "result" and opened["result"] == "Keep Markdown."
    with board.connect_closing(board.path_for(home)) as conn:
        [run] = conn.execute("SELECT * FROM task_runs").fetchall()
        assert run["summary"] == "Keep Markdown." and run["job_removed"] == 1
        assert [e.run_id for e in board.list_events(conn, "t_old")] == [run["id"]]
        assert [c.body for c in board.list_comments(conn, "t_old")] == ["thanks"]


def test_old_tasks_come_over_once_and_never_over_newer_work(tmp_path):
    from reminders_kanban.execution import board

    home = tmp_path / "hermes"
    legacy_board(home)
    path = board.path_for(home)
    path.parent.mkdir(parents=True)
    import sqlite3

    with sqlite3.connect(path) as fresh:  # a store opened before the carry-over existed
        fresh.executescript(board.SCHEMA)
        fresh.execute("INSERT INTO tasks(id, title, status, idempotency_key) "
                      "VALUES ('t_new', 'Memory?', 'running', 'occ-1')")
    with board.connect_closing(path) as conn:
        assert [t.id for t in board.list_tasks(conn)] == ["t_new"]
    with board.connect_closing(path) as conn:
        conn.execute("DELETE FROM tasks")
    with board.connect_closing(path) as conn:
        assert board.list_tasks(conn) == []


def test_a_profile_takes_only_its_own_board(tmp_path):
    from reminders_kanban.execution import board
    from reminders_kanban.runtime import board_for

    profile = tmp_path / "hermes" / "profiles" / "school"
    profile.mkdir(parents=True)
    legacy_board(tmp_path / "hermes", board_for(profile))
    legacy_board(tmp_path / "other", "reminders-kanban")
    with board.connect_closing(board.path_for(profile)) as conn:
        assert [t.id for t in board.list_tasks(conn)] == ["t_old"]


def test_a_task_link_shows_a_stop_still_being_cleared_as_working(tmp_path):
    """The dialog reads the task as the card does: archived, but its stop not verified yet."""
    import time

    from reminders_kanban.execution import board, runner

    home = tmp_path / "hermes"
    with board.connect_closing(board.path_for(home)) as conn:
        task = board.create_task(conn, title="Paint", body="Blue", assignee="default",
                                 idempotency_key="occ-1", workspace_kind="scratch")
        run = board.start_run(conn, task, "default")
        board.archive_task(conn, task)
        runner._note(conn, run, stop="pending", stop_marked=time.time())
    owner, link = Links(home).bind("reminder", "occ-1", "reminders-kanban", task, "default")

    def look():
        return Links(home).resolve(owner, link,
                                   lambda **kw: task_links.observe(home=home, **kw))

    stopping = look()
    assert stopping["state"] == "active"
    assert stopping["actions"] == ["pause", "stop"]  # no message into a chat being stopped
    assert [a["stop_progress"] for a in stopping["attempts"]] == ["stopping"]
    with board.connect_closing(board.path_for(home)) as conn:
        runner._note(conn, run, stop="unverified")
    gave_up = look()
    # Review round 7: a stop that gave up is not Stopped on the page either; the board's Stop
    # (again) is the way out, so the page offers no action of its own.
    assert gave_up["state"] == "needs_reconciliation" and gave_up["actions"] == []
    # Nor is its attempt: the dialog's line must not say Stopped for it.
    assert [a["stop_progress"] for a in gave_up["attempts"]] == ["unverified"]
    with board.connect_closing(board.path_for(home)) as conn:
        runner._note(conn, run, stop="verified")
    stopped = look()
    assert stopped["state"] == "stopped"
    assert [a["stop_progress"] for a in stopped["attempts"]] == ["verified"]


def test_a_task_link_shows_a_pause_still_being_cleared_as_working(tmp_path):
    import time

    from reminders_kanban.execution import board, runner

    home = tmp_path / "hermes"
    with board.connect_closing(board.path_for(home)) as conn:
        task = board.create_task(conn, title="Paint", body="Blue", assignee="default",
                                 idempotency_key="occ-2", workspace_kind="scratch")
        run = board.start_run(conn, task, "default")
        board.schedule_task(conn, task, reason="Changed", expected_run_id=run)
        runner._note(conn, run, stop="pending", stop_marked=time.time())
    owner, link = Links(home).bind("reminder", "occ-2", "reminders-kanban", task, "default")

    def look():
        return Links(home).resolve(owner, link,
                                   lambda **kw: task_links.observe(home=home, **kw))

    assert look()["state"] == "active"
    with board.connect_closing(board.path_for(home)) as conn:
        runner._note(conn, run, stop="unverified")
    assert look()["state"] == "needs_reconciliation"
    with board.connect_closing(board.path_for(home)) as conn:
        runner._note(conn, run, stop="verified")
    assert look()["state"] == "paused"
