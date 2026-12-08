"""Snoozed attention: which waiting tasks stay out of Needs you, and until when.

A snooze hides a task's current attention, never the reminder. It is kept in the owner's
profile store beside the attention journal, so every Desktop reading this Hermes sees the same
snoozes. Nothing runs in the background: each feed read derives a task as snoozed when its saved
snooze names the task's current attention token and has not run out, and as woke when its saved
snooze has run out or its attention changed, until someone opens it (acknowledge). A snooze is
deleted only on a positive read: its task is gone or waits on nothing. A task Reminders could not
be read for (UNREAD) keeps it. Contract: reminders_kanban/api/attention-contract.md ("Snooze").
"""

from datetime import UTC, datetime

SCHEMA = """
    CREATE TABLE IF NOT EXISTS attention_snoozes (
        task_id TEXT PRIMARY KEY, occurrence_id TEXT, token TEXT NOT NULL,
        until TEXT, created_at TEXT NOT NULL
    );
"""


def now():
    return datetime.now(UTC)


def stamp(moment):
    return moment.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def attention_token(task):
    """What the task waits on the person for now, or None when it waits on nothing.

    A question or result has its journal token. Anything else that needs the person (a failure,
    changed instructions, a check) is named by that need and the attempt it came from, so a new
    failure is a new token. Progress and scheduling records never change it.
    """
    required = task.get("required_action")
    if required is None:
        return None
    attention = task.get("attention")
    if attention and attention.get("token"):
        return attention["token"]
    runs = (task.get("history") or {}).get("runs") or []
    run = next((r.get("id") for r in reversed(runs) if r.get("outcome") != "scheduled"), None)
    return f'{task["occurrence_id"]}:{required}:{run or 0}'


# What a task waits on when the owner's last Reminders read failed (access denied, a locked Mac,
# a timeout, a helper error): unknown, never the same as waiting on nothing.
UNREAD = object()


def need(task):
    """The task's attention token, None when it positively waits on nothing, or UNREAD."""
    token = attention_token(task)
    if token is None and task.get("wait_reason") == "source_unavailable":
        return UNREAD
    return token


def _active(saved, token, moment):
    """Whether `saved` still snoozes a task needing `token` (a need() value) at `moment`.

    An UNREAD task cannot have changed its attention as far as anyone knows: only time ends it.
    """
    if not token or saved is None or (token is not UNREAD and saved["token"] != token):
        return False
    return saved["until"] is None or datetime.fromisoformat(saved["until"]) > moment


def snoozed(task):
    """Whether a feed task is snoozed now (a woke one needs the person again)."""
    return bool(task.get("snooze")) and not task["snooze"]["woke"]


def saved(db):
    """The stored snoozes by task id. A feed read takes them before its tasks (derive)."""
    return {row["task_id"]: row for row in db.execute("SELECT * FROM attention_snoozes")}


def _delete(db, row):
    """Deletes this exact snooze row; a snooze saved since in its place is kept."""
    return db.execute(
        "DELETE FROM attention_snoozes WHERE task_id=? AND token=? AND until IS ? AND created_at=?",
        (row["task_id"], row["token"], row["until"], row["created_at"])).rowcount > 0


def derive(db, tasks, stored, moment=None):
    """Adds `attention_token` and `snooze` to each feed task; returns the snoozed count.

    A task with a saved snooze gets `{until, woke}`: woke once the time has passed or its attention
    changed, so the card comes back marked until it is acknowledged. `tasks` is the whole feed (a
    read that fails never gets here), so a snooze is deleted only when its task is gone or
    positively waits on nothing. An UNREAD task shows none and keeps it, mark included, for the
    next full read. `stored` (saved()) was read before `tasks`, so a snooze another Desktop saves
    while the tasks are read is never judged by them.
    """
    moment = moment or now()
    kept = set()
    for task in tasks:
        current = need(task)
        token = None if current is UNREAD else current
        task["attention_token"] = token
        row = stored.get(task["task_id"])
        task["snooze"] = (None if row is None or not token
                          else {"until": row["until"], "woke": not _active(row, token, moment)})
        if current is not None:
            kept.add(task["task_id"])
    for task_id, row in stored.items():
        if task_id not in kept:
            _delete(db, row)
    db.commit()
    return sum(snoozed(task) for task in tasks)


def save(db, task, until, moment=None):
    """Snoozes the task's current attention until `until` (an aware datetime) or indefinitely."""
    moment = moment or now()
    token = task["attention_token"]
    value = None if until is None else stamp(until)
    old = db.execute("SELECT * FROM attention_snoozes WHERE task_id=?",
                     (task["task_id"],)).fetchone()
    # Repeating the same snooze keeps when it was first made.
    created = (old["created_at"] if old and old["token"] == token and old["until"] == value
               else stamp(moment))
    db.execute("INSERT OR REPLACE INTO attention_snoozes VALUES (?, ?, ?, ?, ?)",
               (task["task_id"], task["occurrence_id"], token, value, created))
    db.commit()
    return {"until": value, "woke": False}


def clear(db, task_id, token):
    """Removes the snooze made for `token`. A snooze made since for newer attention is kept."""
    db.execute("DELETE FROM attention_snoozes WHERE task_id=? AND token=?", (task_id, token))
    db.commit()


def acknowledge(db, task_id, token_now, moment=None):
    """Clears a woke snooze once its task has been opened, so no Desktop marks it Woke again.

    `token_now()` gives the task's need() (None when it is gone or waits on nothing), read after
    the snooze so a snooze saved since is never the one checked. A snooze still running is kept,
    and so is one whose task is UNREAD until its time runs out.
    Returns whether one was cleared; repeating it is safe.
    """
    row = db.execute("SELECT * FROM attention_snoozes WHERE task_id=?", (task_id,)).fetchone()
    if row is None or _active(row, token_now(), moment or now()):
        return False
    cleared = _delete(db, row)
    db.commit()
    return cleared
