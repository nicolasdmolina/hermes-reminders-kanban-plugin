"""Tasks from the pre-beta.3 Hermes Kanban board keep their place in the admission queue."""

import sqlite3

import pytest
from fake_chat import FakeChat

from reminders_kanban.execution import TaskControl, board, runner
from reminders_kanban.execution.admission import Admission


def legacy_board(home, tasks, queue=(), maximum=None):
    """A Hermes Kanban board as beta.2 left it: tasks, events and its admission tables."""
    path = home / "kanban" / "boards" / "reminders-kanban" / "kanban.db"
    path.parent.mkdir(parents=True)
    conn = sqlite3.connect(path)
    conn.executescript(board.SCHEMA)
    for i, (task_id, status) in enumerate(tasks):
        conn.execute("INSERT INTO tasks(id, title, status, created_at, idempotency_key) "
                     "VALUES (?, ?, ?, ?, ?)", (task_id, f"[RK] {task_id}", status, i, task_id))
        conn.execute("INSERT INTO task_events(task_id, kind, payload, created_at) "
                     "VALUES (?, 'created', NULL, ?)", (task_id, i))
    for sequence, task_id in enumerate(queue, 1):
        park = None
        if dict(tasks)[task_id] == "scheduled":
            park = conn.execute("INSERT INTO task_events(task_id, kind, payload, created_at) "
                                "VALUES (?, 'scheduled', '{\"reason\": null}', 50)",
                                (task_id,)).lastrowid
        conn.execute("INSERT INTO rk_admission VALUES (?, ?, '[]', ?)", (task_id, sequence, park))
    if maximum is not None:
        conn.execute("INSERT INTO rk_settings VALUES ('maximum', ?)", (maximum,))
    conn.commit()
    conn.close()


@pytest.fixture
def home(tmp_path):
    return tmp_path / ".hermes"


@pytest.fixture
def chats():
    chats = FakeChat()
    yield chats
    chats.release_all()


def admission(home, chats):
    a = Admission(home, chats=chats)
    runner._SWEPT.discard(str(a.path))
    return a


def queue_rows(a):
    with a.reading() as conn:
        return {r["task_id"]: r["sequence"]
                for r in conn.execute("SELECT * FROM rk_admission")}


def test_carried_tasks_do_not_block_new_work(home, chats):
    legacy_board(home, [("t_review", "review"), ("t_done", "done"), ("t_old", "archived")],
                 queue=["t_old", "t_review"], maximum=4)
    a = admission(home, chats)
    with a.serialized() as conn:
        task = TaskControl(conn, a.kb).create("new", "[RK] new", "Synthetic", assignee="default")
    a.ready(task)

    result = a.admit()

    assert [s["task_id"] for s in result["started"]] == [task]
    assert result["board_maximum"] == 4
    rows = queue_rows(a)
    assert rows["t_review"] == 2 and rows["t_done"] is None
    assert rows[task] > rows["t_review"]


def test_a_store_carried_over_without_its_queue_is_repaired(home, chats):
    legacy_board(home, [("t_review", "review"), ("t_waiting", "ready")],
                 queue=["t_review", "t_waiting"])
    # What beta.3 left behind: the tasks copied, their queue rows not.
    store = board.path_for(home)
    store.parent.mkdir(parents=True)
    conn = sqlite3.connect(store)
    conn.executescript(board.SCHEMA)
    conn.execute("DROP TABLE rk_admission")
    for task_id, status in [("t_review", "review"), ("t_waiting", "ready")]:
        conn.execute("INSERT INTO tasks(id, title, status, idempotency_key) VALUES (?, ?, ?, ?)",
                     (task_id, task_id, status, task_id))
    conn.execute("PRAGMA user_version=1")
    conn.commit()
    conn.close()

    result = admission(home, chats).admit()

    assert [s["task_id"] for s in result["started"]] == ["t_waiting"]


def test_a_task_parked_on_the_old_board_stays_queued(home, chats):
    legacy_board(home, [("t_parked", "scheduled")], queue=["t_parked"])
    a = admission(home, chats)

    assert a.observe()["queue"] == [{"task_id": "t_parked", "reason": None, "resumed": False}]
    assert [s["task_id"] for s in a.admit()["started"]] == ["t_parked"]
