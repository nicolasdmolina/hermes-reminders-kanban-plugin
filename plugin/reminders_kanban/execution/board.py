"""The plugin's own task store: one SQLite file per profile, under the plugin's directory.

It keeps the few Kanban states, runs, comments and events the workflow reads, with the
event kinds and run outcomes Hermes Kanban uses, so a task reads the same whichever owner
recorded it. Each task's work runs in one ordinary Hermes chat (``chat.py``), started and
stopped by ``runner.Runner``; results arrive through the plugin's own tools (``tools.py``).
"""

import fcntl
import json
import sqlite3
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, assignee TEXT, status TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0, created_at INTEGER, started_at INTEGER,
    completed_at INTEGER, workspace_kind TEXT NOT NULL DEFAULT 'scratch', workspace_path TEXT,
    result TEXT, idempotency_key TEXT UNIQUE, current_run_id INTEGER, block_kind TEXT,
    max_retries INTEGER, session_id TEXT, conversation_id TEXT, launch TEXT
);
CREATE TABLE IF NOT EXISTS task_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, profile TEXT,
    status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT,
    summary TEXT, metadata TEXT, error TEXT, job_id TEXT, job_removed INTEGER NOT NULL DEFAULT 0,
    chat INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS task_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, author TEXT NOT NULL,
    body TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id INTEGER,
    kind TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_runs_job ON task_runs(job_id);
CREATE TABLE IF NOT EXISTS rk_admission (
    task_id TEXT PRIMARY KEY, sequence INTEGER, resources TEXT, park_event INTEGER
);
CREATE TABLE IF NOT EXISTS rk_settings (key TEXT PRIMARY KEY, value INTEGER);
CREATE TABLE IF NOT EXISTS rk_pending_chat (task_id TEXT PRIMARY KEY, request TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rk_reserved (task_id TEXT PRIMARY KEY, until REAL NOT NULL);
CREATE TABLE IF NOT EXISTS rk_checked_off (task_id TEXT PRIMARY KEY, at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS rk_reply_files (
    comment_id INTEGER NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL,
    name TEXT NOT NULL, filename TEXT NOT NULL, sha TEXT NOT NULL, data TEXT,
    PRIMARY KEY (comment_id, position)
);
"""


@dataclass
class Task:
    id: str
    title: str
    body: str | None
    assignee: str | None
    status: str
    priority: int
    created_at: int | None
    started_at: int | None
    completed_at: int | None
    workspace_kind: str
    workspace_path: str | None
    result: str | None
    idempotency_key: str | None
    current_run_id: int | None
    block_kind: str | None
    max_retries: int | None
    # The task's Hermes chat: its stored session id (to open and continue it) and the
    # conversation id its tools report (stable across compression).
    session_id: str | None = None
    conversation_id: str | None = None
    # The model picked for this one task (JSON, agent_settings.task_launch); None = this Mac's.
    launch: str | None = None


@dataclass
class Run:
    id: int
    task_id: str
    profile: str | None
    status: str
    started_at: int
    ended_at: int | None
    outcome: str | None
    summary: str | None
    metadata: dict | None
    error: str | None
    job_id: str | None  # a scheduled job from before chats; drained by recovery only
    chat: int = 0  # 1 when this attempt is a turn in the task's chat


@dataclass
class Comment:
    id: int
    task_id: str
    author: str
    body: str
    created_at: int


@dataclass
class Event:
    id: int
    task_id: str
    kind: str
    payload: dict | None
    created_at: int
    run_id: int | None = None


def _task(row):
    return Task(**{k: row[k] for k in Task.__dataclass_fields__})


def _run(row):
    fields = {k: row[k] for k in Run.__dataclass_fields__ if k != "metadata"}
    return Run(**fields, metadata=json.loads(row["metadata"]) if row["metadata"] else None)


def path_for(home) -> Path:
    return Path(home) / "reminders-kanban" / "tasks.sqlite3"


def connect(path) -> sqlite3.Connection:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.executescript(SCHEMA)
    _add_columns(conn)
    if conn.execute("PRAGMA user_version").fetchone()[0] < QUEUE_CARRIED:
        _carry_over(conn, path)
    return conn


# Columns added after a store was first made. ALTER TABLE takes the write lock only when needed.
_ADDED = {"tasks": {"session_id": "TEXT", "conversation_id": "TEXT", "launch": "TEXT"},
          "task_runs": {"chat": "INTEGER NOT NULL DEFAULT 0"}}


def _add_columns(conn):
    for table, columns in _ADDED.items():
        have = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        for name, kind in columns.items():
            if name not in have:
                try:
                    conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")
                except sqlite3.OperationalError as exc:  # another process added it first
                    if "duplicate column" not in str(exc):
                        raise
    conn.execute("CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(conversation_id)")


# Before beta.3, delegated tasks lived on a Hermes Kanban board. Their reminders' task links still
# name them, so the store takes them in once, with their task ids, the first time it opens.
# Admission refuses a store holding a task it has no row for, so each carried task keeps its
# queue row (or gets a held one) and the board keeps its maximum. Stores carried over before
# the queue came along get it on their next open.
CARRIED_OVER = 1
QUEUE_CARRIED = 2
_TASK_COLUMNS = [f for f in Task.__dataclass_fields__
                 if f not in {"current_run_id", "session_id", "conversation_id", "launch"}]
_RUN_COLUMNS = ["profile", "status", "started_at", "ended_at", "outcome", "summary", "metadata",
                "error"]


def legacy_path(path) -> Path:
    """The Hermes Kanban board this profile's tasks were on before they moved into this store."""
    from reminders_kanban.runtime import board_for

    home = Path(path).parent.parent
    root = home.parent.parent if home.resolve().parent.name == "profiles" else home
    return root / "kanban" / "boards" / board_for(home) / "kanban.db"


def _carry_over(conn, path):
    old = legacy_path(path)
    try:
        legacy = (sqlite3.connect(f"{old.resolve().as_uri()}?mode=ro", uri=True)
                  if old.exists() else None)
    except sqlite3.Error:
        return  # unreadable now: try again next time
    try:
        with write_txn(conn):
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version >= QUEUE_CARRIED:
                return
            if legacy is not None:
                legacy.row_factory = sqlite3.Row
                tasks = legacy.execute("SELECT * FROM tasks ORDER BY created_at, id").fetchall()
                if version < CARRIED_OVER:
                    for task in tasks:
                        _carry_task(conn, legacy, task)
                _carry_queue(conn, legacy, [task["id"] for task in tasks])
            conn.execute(f"PRAGMA user_version={QUEUE_CARRIED}")
    except sqlite3.Error:
        return  # a board mid-change or not a Kanban board: nothing is half-copied, try again later
    finally:
        if legacy is not None:
            legacy.close()


def _carry_task(conn, legacy, task):
    if conn.execute("SELECT 1 FROM tasks WHERE id=? OR idempotency_key=?",
                    (task["id"], task["idempotency_key"])).fetchone():
        return  # already here, or its work was started again in this store
    conn.execute(f"INSERT INTO tasks({', '.join(_TASK_COLUMNS)}) VALUES "
                 f"({', '.join('?' * len(_TASK_COLUMNS))})", [task[c] for c in _TASK_COLUMNS])
    runs = {}
    for run in legacy.execute("SELECT * FROM task_runs WHERE task_id=? ORDER BY id", (task["id"],)):
        # Its worker was Hermes Kanban's, never a scheduled job of this plugin: nothing to stop.
        runs[run["id"]] = conn.execute(
            f"INSERT INTO task_runs(task_id, {', '.join(_RUN_COLUMNS)}, job_removed) VALUES "
            f"(?, {', '.join('?' * len(_RUN_COLUMNS))}, 1)",
            [task["id"], *(run[c] for c in _RUN_COLUMNS)]).lastrowid
    conn.execute("UPDATE tasks SET current_run_id=? WHERE id=?",
                 (runs.get(task["current_run_id"]), task["id"]))
    for comment in legacy.execute("SELECT * FROM task_comments WHERE task_id=? ORDER BY id",
                                  (task["id"],)):
        conn.execute("INSERT INTO task_comments(task_id, author, body, created_at) "
                     "VALUES (?,?,?,?)",
                     (task["id"], comment["author"], comment["body"], comment["created_at"]))
    for event in legacy.execute("SELECT * FROM task_events WHERE task_id=? ORDER BY id",
                                (task["id"],)):
        conn.execute("INSERT INTO task_events(task_id, run_id, kind, payload, created_at) "
                     "VALUES (?,?,?,?,?)", (task["id"], runs.get(event["run_id"]), event["kind"],
                                            event["payload"], event["created_at"]))


def _carry_queue(conn, legacy, task_ids):
    tables = {r[0] for r in legacy.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "rk_settings" in tables:
        for key, value in legacy.execute("SELECT key, value FROM rk_settings"):
            conn.execute("INSERT OR IGNORE INTO rk_settings VALUES (?, ?)", (key, value))
    rows = {}
    if "rk_admission" in tables:
        rows = {r["task_id"]: r for r in legacy.execute("SELECT * FROM rk_admission")}
    for task_id in task_ids:
        if not conn.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone():
            continue
        row = rows.get(task_id)
        if row is None:  # never queued there: held, like Admission.hold
            conn.execute("INSERT OR IGNORE INTO rk_admission VALUES (?, NULL, '[]', NULL)",
                         (task_id,))
            continue
        park = None
        if row["park_event"] is not None:  # the same event, under its id in this store
            old = legacy.execute("SELECT kind, payload, created_at FROM task_events WHERE id=?",
                                 (row["park_event"],)).fetchone()
            if old is not None:
                new = conn.execute(
                    "SELECT id FROM task_events WHERE task_id=? AND kind=? AND payload IS ? "
                    "AND created_at=? ORDER BY id DESC LIMIT 1",
                    (task_id, old["kind"], old["payload"], old["created_at"])).fetchone()
                park = new[0] if new else None
        conn.execute("INSERT OR IGNORE INTO rk_admission VALUES (?, ?, ?, ?)",
                     (task_id, row["sequence"], row["resources"], park))


@contextmanager
def connect_closing(path):
    conn = connect(path)
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def write_txn(conn):
    """One write transaction; joins an enclosing one (create/comment composition)."""
    if conn.in_transaction:
        yield
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def now():
    return int(time.time())


def append_event(conn, task_id, kind, payload=None, *, run_id=None):
    return conn.execute(
        "INSERT INTO task_events(task_id, run_id, kind, payload, created_at) VALUES (?,?,?,?,?)",
        (task_id, run_id, kind, json.dumps(payload) if payload is not None else None, now()),
    ).lastrowid


def create_task(conn, *, title, body, assignee, idempotency_key, workspace_kind="scratch",
                max_retries=1, launch=None, **_ignored):
    """``launch``: the model picked for this one task (``agent_settings.task_launch``)."""
    task_id = "t_" + uuid.uuid4().hex[:12]
    with write_txn(conn):
        conn.execute(
            "INSERT INTO tasks(id, title, body, assignee, status, created_at, workspace_kind, "
            "idempotency_key, max_retries, launch) VALUES (?,?,?,?, 'ready', ?,?,?,?,?)",
            (task_id, title, body, assignee, now(), workspace_kind, idempotency_key, max_retries,
             json.dumps(launch) if launch else None),
        )
        append_event(conn, task_id, "created", {"assignee": assignee})
    return task_id


def get_task(conn, task_id):
    row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    return _task(row) if row else None


def list_tasks(conn, *, include_archived=False):
    sql = "SELECT * FROM tasks" + ("" if include_archived else " WHERE status != 'archived'")
    return [_task(r) for r in conn.execute(sql + " ORDER BY created_at, id")]


def add_comment(conn, task_id, author, body):
    with write_txn(conn):
        comment = conn.execute(
            "INSERT INTO task_comments(task_id, author, body, created_at) VALUES (?,?,?,?)",
            (task_id, author, body, now()),
        ).lastrowid
        append_event(conn, task_id, "commented", {"author": author})
    return comment


def check_off(conn, task_id, standing):
    """Write, or take back, that the workflows read the task's reminder checked off and took it
    for the person's acceptance (``TaskControl.checked_off``)."""
    with write_txn(conn):
        if standing:
            conn.execute("INSERT OR IGNORE INTO rk_checked_off VALUES (?, ?)", (task_id, now()))
        else:
            conn.execute("DELETE FROM rk_checked_off WHERE task_id=?", (task_id,))


def checked_off(conn, task_id):
    """Whether a recognized check-off stands for the task: the person decided, so nothing new
    goes into its chat (``typed``)."""
    return conn.execute("SELECT 1 FROM rk_checked_off WHERE task_id=?",
                        (task_id,)).fetchone() is not None


def add_reply(conn, task_id, author, body, files=()):
    """A reply and the files that went with it, in one write: the comment is never saved without
    them. ``files``: ``typed.checked`` items (``kind``, ``name``, ``filename``, ``data``, ``sha``)
    in their order. The bytes stay here until the task is done or archived (``_release``), so a
    reply sent again (its prompt was withdrawn, or the chat was deleted) still carries them."""
    with write_txn(conn):
        comment = add_comment(conn, task_id, author, body)
        conn.executemany(
            "INSERT INTO rk_reply_files VALUES (?,?,?,?,?,?,?)",
            [(comment, i, f["kind"], f["name"], f["filename"], f["sha"], f["data"])
             for i, f in enumerate(files)])
    return comment


def reply_files(conn, task_id):
    """What went with each of the task's replies, ``{comment_id: [{"kind", "name", "sha"}]}``,
    held or released."""
    out = {}
    for row in conn.execute(
            "SELECT f.comment_id, f.kind, f.name, f.sha FROM rk_reply_files f "
            "JOIN task_comments c ON c.id=f.comment_id WHERE c.task_id=? "
            "ORDER BY f.comment_id, f.position", (task_id,)):
        out.setdefault(row["comment_id"], []).append(
            {"kind": row["kind"], "name": row["name"], "sha": row["sha"]})
    return out


def held_files(conn, comment_ids):
    """The bytes of the files that went with these replies, ready to stage
    (``chat._staged_image``, ``chat._staged_file``): ``[{"kind", "name", "filename", "data"}]``,
    replies in the order given, each one's files in theirs. ``data`` is None once released."""
    out = []
    for comment_id in comment_ids:
        out += [{"kind": r["kind"], "name": r["name"], "filename": r["filename"],
                 "data": r["data"]} for r in conn.execute(
                    "SELECT kind, name, filename, data FROM rk_reply_files WHERE comment_id=? "
                    "ORDER BY position", (comment_id,))]
    return out


def _release(conn, task_id):
    """A finished task's replies keep what went with them (their names), not the bytes."""
    conn.execute("UPDATE rk_reply_files SET data=NULL WHERE data IS NOT NULL AND comment_id IN "
                 "(SELECT id FROM task_comments WHERE task_id=?)", (task_id,))


def list_comments(conn, task_id):
    return [Comment(**dict(r)) for r in conn.execute(
        "SELECT id, task_id, author, body, created_at FROM task_comments WHERE task_id=? "
        "ORDER BY id", (task_id,))]


def list_events(conn, task_id):
    return [Event(id=r["id"], task_id=r["task_id"], kind=r["kind"],
                  payload=json.loads(r["payload"]) if r["payload"] else None,
                  created_at=r["created_at"], run_id=r["run_id"])
            for r in conn.execute("SELECT * FROM task_events WHERE task_id=? ORDER BY id",
                                  (task_id,))]


def list_runs(conn, task_id):
    return [_run(r) for r in conn.execute(
        "SELECT * FROM task_runs WHERE task_id=? ORDER BY id", (task_id,))]


def get_run(conn, run_id):
    row = conn.execute("SELECT * FROM task_runs WHERE id=?", (run_id,)).fetchone()
    return _run(row) if row else None


def open_runs(conn):
    return [_run(r) for r in conn.execute(
        "SELECT * FROM task_runs WHERE ended_at IS NULL AND status='running' ORDER BY id")]


def latest_summary(conn, task_id):
    row = conn.execute(
        "SELECT summary FROM task_runs WHERE task_id=? AND summary IS NOT NULL "
        "ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
    return row[0] if row else None


def unsatisfied_parents(conn, task_id):
    return []  # Delegated reminders have no dependencies.


def _end_run(conn, task_id, *, outcome, status, summary=None, error=None, metadata=None,
             synthesize=False, profile=None):
    """End the task's open run, or record one that never had a worker (Hermes' synthetic run)."""
    task = get_task(conn, task_id)
    if task and task.current_run_id:
        conn.execute(
            "UPDATE task_runs SET status=?, ended_at=?, outcome=?, summary=?, error=?, "
            "metadata=coalesce(?, metadata) WHERE id=? AND ended_at IS NULL",
            (status, now(), outcome, summary, error,
             json.dumps(metadata) if metadata else None, task.current_run_id),
        )
        return task.current_run_id
    if not synthesize:
        return None
    return conn.execute(
        "INSERT INTO task_runs(task_id, profile, status, started_at, ended_at, outcome, summary, "
        "metadata, error) VALUES (?,?,?,?,?,?,?,?,?)",
        (task_id, profile or (task.assignee if task else None), status, now(), now(), outcome,
         summary, json.dumps(metadata) if metadata else None, error),
    ).lastrowid


def start_run(conn, task_id, profile):
    """``ready`` -> ``running`` with a new open run; the caller starts its chat turn."""
    with write_txn(conn):
        if conn.execute("UPDATE tasks SET status='running', started_at=coalesce(started_at, ?) "
                        "WHERE id=? AND status IN ('ready', 'todo')",
                        (now(), task_id)).rowcount != 1:
            return None
        run_id = conn.execute(
            "INSERT INTO task_runs(task_id, profile, status, started_at, chat, metadata) "
            "VALUES (?,?,'running',?,1,?)",
            (task_id, profile, now(), json.dumps({"follows": FOLLOWS}))).lastrowid
        conn.execute("UPDATE tasks SET current_run_id=? WHERE id=?", (run_id, task_id))
        append_event(conn, task_id, "claimed", None, run_id=run_id)
    return run_id


# Runs made since the board follows turns typed in the chat (``runner.covered``) carry this.
FOLLOWS = 1
# A parked task a message typed in its chat takes back to running: a question, a failed attempt,
# or a result. Never a done, stopped or paused one (``scheduled`` is also a reply waiting for a
# slot: the board's own prompt covers the chat then).
FOLLOWED = ("blocked", "review")


def adopt_run(conn, task_id, typed, covered, *, result_update=None):
    """A turn the person typed in the task's chat (``typed``: its admission id and words) becomes
    the task's attempt: ``blocked``/``review`` -> ``running`` with a new open run, unless a run
    already covers that prompt. ``covered(conn, task_id)`` is read inside this write. Returns the
    new run's id, or None (the task moved on, or the prompt is covered). A result update that the
    board has not submitted can also yield its place in the queue to that person's turn."""
    with write_txn(conn):
        task = get_task(conn, task_id)
        followable = (*FOLLOWED, "ready", "scheduled") if result_update else FOLLOWED
        if task is None or task.status not in followable or typed["admission"] in covered(
                conn, task_id):
            return None
        metadata = {"follows": FOLLOWS, "typed": typed}
        if result_update:
            metadata["result_update"] = result_update
        run_id = conn.execute(
            "INSERT INTO task_runs(task_id, profile, status, started_at, chat, metadata) "
            "VALUES (?,?,'running',?,1,?)",
            (task_id, task.assignee, now(), json.dumps(metadata))
        ).lastrowid
        conn.execute("UPDATE tasks SET status='running', block_kind=NULL, current_run_id=? "
                     "WHERE id=?", (run_id, task_id))
        append_event(conn, task_id, "claimed", {"typed": typed["admission"]}, run_id=run_id)
    return run_id


def bind_chat(conn, task_id, session_id, conversation_id):
    """The task's one chat; every later attempt continues it."""
    with write_txn(conn):
        conn.execute("UPDATE tasks SET session_id=?, conversation_id=? WHERE id=?",
                     (session_id, conversation_id, task_id))


def chat_of(task):
    """The chat a task is bound to, as a popup names it (its conversation id, which compression
    keeps; the session id where Hermes gave none), or None for a task with no chat."""
    if task is None or not task.session_id:
        return None
    return task.conversation_id or task.session_id


def task_for_chat(conn, conversation_id, session_id=None):
    """The task whose chat this is, by conversation id (stable across compression; ``/new`` and
    ``/branch`` start another one), or by stored session id when no conversation id is given."""
    column, value = (("conversation_id", conversation_id) if conversation_id
                     else ("session_id", session_id))
    if not value:
        return None
    row = conn.execute(f"SELECT * FROM tasks WHERE {column}=? ORDER BY created_at DESC LIMIT 1",
                       (value,)).fetchone()
    return _task(row) if row else None


def run_for_job(conn, job_id):
    row = conn.execute("SELECT * FROM task_runs WHERE job_id=? ORDER BY id DESC LIMIT 1",
                       (job_id,)).fetchone()
    return _run(row) if row else None


def request_review(conn, run_id, summary, files=None):
    """The agent's handed-back result: its open run ends and the task waits for the person.
    ``files`` (``result_files.checked``) are recorded on the run as ``metadata.files``."""
    with write_txn(conn):
        run = get_run(conn, run_id)
        task = get_task(conn, run.task_id) if run else None
        if not task or task.status != "running" or task.current_run_id != run_id:
            return False
        conn.execute("UPDATE task_runs SET status='review', ended_at=?, "
                     "outcome='review_requested', summary=? WHERE id=?", (now(), summary, run_id))
        if files:
            conn.execute("UPDATE task_runs SET metadata=? WHERE id=?",
                         (json.dumps(dict(run.metadata or {}, files=files)), run_id))
        conn.execute("UPDATE tasks SET status='review', result=?, current_run_id=NULL WHERE id=?",
                     (summary, task.id))
        append_event(conn, task.id, "review_requested",
                     {"summary": summary[:400], "implementer": run.profile}, run_id=run_id)
    return True


def block_task(conn, run_id, *, kind, reason, error=None, choices=None):
    """The open run ends blocked: a question for the person (with any choices the agent offered
    as quick replies), or a failed attempt."""
    with write_txn(conn):
        run = get_run(conn, run_id)
        task = get_task(conn, run.task_id) if run else None
        if not task or task.status != "running" or task.current_run_id != run_id:
            return False
        asked = kind == "needs_input"
        outcome = "blocked" if asked else "crashed"
        conn.execute("UPDATE task_runs SET status=?, ended_at=?, outcome=?, summary=?, error=? "
                     "WHERE id=?", (outcome, now(), outcome, reason if asked else None, error,
                                    run_id))
        conn.execute("UPDATE tasks SET status='blocked', block_kind=?, current_run_id=NULL "
                     "WHERE id=?", (kind, task.id))
        payload = {"kind": kind, "reason": reason}
        if asked and choices:
            payload["choices"] = list(choices)
        append_event(conn, task.id, "blocked", payload, run_id=run_id)
    return True


def schedule_task(conn, task_id, *, reason=None, expected_run_id=None):
    """Park in ``scheduled`` until ``unblock_task``; a running attempt ends as ``scheduled``."""
    with write_txn(conn):
        task = get_task(conn, task_id)
        if (not task or task.status not in {"todo", "ready", "running", "blocked"}
                or (expected_run_id is not None and task.current_run_id != expected_run_id)):
            return False
        run_id = _end_run(conn, task_id, outcome="scheduled", status="scheduled", summary=reason,
                          synthesize=bool(reason))
        conn.execute("UPDATE tasks SET status='scheduled', current_run_id=NULL WHERE id=?",
                     (task_id,))
        append_event(conn, task_id, "scheduled", {"reason": reason}, run_id=run_id)
    return True


def park_review(conn, task_id, reason):
    """A settled result whose instructions changed: parked for an explicit resume."""
    with write_txn(conn):
        if conn.execute("UPDATE tasks SET status='scheduled' WHERE id=? AND status='review' "
                        "AND current_run_id IS NULL", (task_id,)).rowcount != 1:
            return False
        append_event(conn, task_id, "scheduled", {"reason": reason, "source": "review"})
    return True


def unblock_task(conn, task_id):
    with write_txn(conn):
        if conn.execute("UPDATE tasks SET status='ready', current_run_id=NULL WHERE id=? "
                        "AND status IN ('blocked', 'scheduled')", (task_id,)).rowcount != 1:
            return False
        append_event(conn, task_id, "unblocked", None)
    return True


def reopen_review_task(conn, task_id):
    with write_txn(conn):
        if conn.execute("UPDATE tasks SET status='ready' WHERE id=? AND status='review'",
                        (task_id,)).rowcount != 1:
            return False
        append_event(conn, task_id, "review_reopened", None)
    return True


def complete_task(conn, task_id, result=None):
    """A person accepts the result in review. ``result``: the run whose result they saw; if a
    newer run's result is the task's now, nothing is accepted."""
    with write_txn(conn):
        task = get_task(conn, task_id)
        if not task or task.status != "review":
            return False
        if result is not None:
            newest = conn.execute(
                "SELECT id FROM task_runs WHERE task_id=? AND outcome='review_requested' "
                "ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
            if newest is None or str(newest[0]) != str(result):
                return False
        conn.execute("UPDATE tasks SET status='done', completed_at=?, block_kind=NULL WHERE id=?",
                     (now(), task_id))
        run_id = _end_run(conn, task_id, outcome="completed", status="done",
                          metadata={"approval": "manual"}, synthesize=True)
        append_event(conn, task_id, "completed", None, run_id=run_id)
        _release(conn, task_id)
    return True


def archive_task(conn, task_id):
    with write_txn(conn):
        task = get_task(conn, task_id)
        if not task or task.status == "archived":
            return False
        _end_run(conn, task_id, outcome="reclaimed", status="reclaimed",
                 error="Stopped from Reminders")
        conn.execute("UPDATE tasks SET status='archived', current_run_id=NULL WHERE id=?",
                     (task_id,))
        append_event(conn, task_id, "archived", None)
        _release(conn, task_id)
    return True


# Liveness: a run's job is in flight while its runner holds the run's lock. The lock is a
# file lock, so it lapses when the process ends and is seen from any process on the Mac.

def lock_path(conn, run_id) -> Path:
    db = Path(conn.execute("PRAGMA database_list").fetchone()["file"])
    return db.parent / "runs" / f"{run_id}.lock"


@contextmanager
def hold_run(conn, run_id, timeout=None):
    """Hold the run's lock. With ``timeout`` (seconds), yields False once it passed unheld."""
    path = lock_path(conn, run_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    ends = None if timeout is None else time.monotonic() + timeout
    with path.open("a") as handle:
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | (0 if ends is None else fcntl.LOCK_NB))
                break
            except BlockingIOError:
                if time.monotonic() >= ends:
                    yield False
                    return
                time.sleep(0.05)
        yield True


def run_in_flight(conn, run_id) -> bool:
    path = lock_path(conn, run_id)
    if not path.exists():
        return False
    with path.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(handle, fcntl.LOCK_UN)
    return False
