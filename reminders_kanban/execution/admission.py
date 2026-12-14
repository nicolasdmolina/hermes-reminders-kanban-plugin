"""Ordered, bounded starts for the plugin's own task store. See admission.md."""

import fcntl
import json
import time
from contextlib import contextmanager
from pathlib import Path

from reminders_kanban.execution import TaskControl, UnsupportedControl, board
from reminders_kanban.execution.runner import (
    REPLY,
    Backend,
    IssuerReply,
    PickupPrompt,
    ResultUpdate,
    Runner,
)

DEFAULT_MAXIMUM = 3

class _Defer:
    """A pass's answer for a task some other owner starts: not now, but leave it the free slot
    it is first for. False to any caller that only asks whether to start the task."""

    def __bool__(self):
        return False

    def __repr__(self):
        return "DEFER"


DEFER = _Defer()
# How long a deferred task keeps that slot if its own owner never passes over it.
RESERVE_SECONDS = 30

# The continuation that answers each kind of handback: a reply unblocks a question, a change
# request reopens a result.
ANSWERS = {"unblocked": "question", "review_reopened": "result"}


def attention_kind(event):
    """What a handback event waits on the person for: "question", "result", or None."""
    if event.kind == "review_requested":
        return "result"
    if (event.kind in {"blocked", "block_loop_detected"}
            and (event.payload or {}).get("kind") == "needs_input"):
        return "question"
    return None


def resumed_by(events):
    """The event id of the person's reply or change request this task re-entered the queue
    with, until its next attempt starts; None for work that has not been answered.

    Only the person's own answer counts: a question or result, their reply, then the
    continuation, with nothing in between. A retry, a resume after changed instructions and a
    recovery are re-queued in Ready order like work that never started.
    """
    reply = None
    for at, event in enumerate(events):
        if event.kind == "claimed":
            reply = None
        elif event.kind in ANSWERS:
            asked, said = events[at - 2:at] if at >= 2 else (None, None)
            answered = (said is not None and said.kind == "commented"
                        and str((said.payload or {}).get("author", "")).startswith(REPLY)
                        and attention_kind(asked) == ANSWERS[event.kind])
            reply = said.id if answered else None
    return reply


def queue_order(row, reply):
    """Answered work first, in the order the person answered; then the rest in Ready order."""
    if reply is not None:
        return (0, reply, row["task_id"])
    return (1, row["sequence"] or 0, row["task_id"])


def board_status(admission):
    """Board reads: ``{"limits": admission.observe()}``, or no limits and why admission refuses
    the store. The tasks stay readable while nothing can start, so the board can say so."""
    try:
        return {"limits": admission.observe(), "blocked": None}
    except UnsupportedControl as exc:
        return {"limits": None, "blocked": str(exc)}


def profile_for(home):
    home = Path(home)
    return home.name if home.parent.name == "profiles" else "default"


class Admission:
    """One profile's store. All lifecycle callers must use ``serialized``.

    The lock file sits beside the store, so separate processes (the gateway's timer, dashboard
    routes, a chat turn handing back) share ordering, settings and one start at a time.
    """

    def __init__(self, home, *, chats=None, cron=None):
        from reminders_kanban.runtime import board_for

        self.home = Path(home)
        self.board = board_for(home)
        self.profile = profile_for(home)
        self.path = board.path_for(home)
        self.runner = Runner(self.path, chats, cron)
        self.kb = Backend(self.runner)

    @contextmanager
    def serialized(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(str(self.path) + ".rk-admission.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with board.connect_closing(self.path) as conn:
                yield conn

    @contextmanager
    def reading(self):
        """Observe committed state without waiting on a source-check pass."""
        with board.connect_closing(self.path) as conn:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("BEGIN")
            try:
                yield conn
            finally:
                conn.execute("ROLLBACK")

    def _maximum(self, conn):
        row = conn.execute("SELECT value FROM rk_settings WHERE key='maximum'").fetchone()
        return row[0] if row else DEFAULT_MAXIMUM

    def set_maximum(self, maximum):
        if maximum is not None and (type(maximum) is not int or maximum < 1):
            raise ValueError("maximum must be a positive integer or None for the default")
        with self.serialized() as conn, board.write_txn(conn):
            if maximum is None:
                conn.execute("DELETE FROM rk_settings WHERE key='maximum'")
            else:
                conn.execute("INSERT OR REPLACE INTO rk_settings VALUES ('maximum', ?)", (maximum,))

    def hold(self, conn, task_id):
        """Register preparation without granting a start; caller holds serialized()."""
        task = board.get_task(conn, task_id)
        if task.status in {"ready", "todo"}:
            board.schedule_task(conn, task_id)
        with board.write_txn(conn):
            conn.execute("INSERT OR REPLACE INTO rk_admission VALUES (?, NULL, '[]', NULL)",
                         (task_id,))

    def pause(self, task_id):
        """Revoke queued admission before stopping the run."""
        with self.serialized() as conn:
            with board.write_txn(conn):
                conn.execute("UPDATE rk_admission SET park_event=NULL WHERE task_id=?", (task_id,))
            return TaskControl(conn, self.kb).pause(task_id)

    def ready(self, task_id, *, resources=()):
        """Record a deliberate Ready action, parked until admission.

        Resource keys must include known shared accounts/services as well as paths.
        Repeating Ready while already queued preserves its original position.
        """
        resources = sorted(set(resources))
        if any(not isinstance(key, str) or not key.strip() for key in resources):
            raise ValueError("resource keys must be nonempty strings")
        with self.serialized() as conn:
            task = board.get_task(conn, task_id)
            if task is None:
                raise KeyError(task_id)
            if self._parked(conn, task):
                return
            if task.status not in {"ready", "todo"}:
                raise UnsupportedControl("Ready requires an eligible task")
            if not TaskControl(conn, self.kb)._workers_stopped(task_id):
                raise UnsupportedControl("previous worker has not stopped")
            keys = set(resources)
            if task.workspace_kind == "dir" and task.workspace_path:
                keys.add("workspace:" + str(Path(task.workspace_path).resolve()))
            with board.write_txn(conn):
                seq = conn.execute(
                    "SELECT coalesce(max(sequence), 0)+1 FROM rk_admission").fetchone()[0]
                conn.execute("INSERT OR REPLACE INTO rk_admission VALUES (?, ?, ?, NULL)",
                             (task_id, seq, json.dumps(sorted(keys))))
            self._park(conn, task_id)

    def _park(self, conn, task_id):
        with board.write_txn(conn):
            if board.schedule_task(conn, task_id):
                event = board.list_events(conn, task_id)[-1]
                conn.execute("UPDATE rk_admission SET park_event=? WHERE task_id=?",
                             (event.id, task_id))

    def _parked(self, conn, task):
        events = [e for e in board.list_events(conn, task.id) if e.kind == "scheduled"]
        row = conn.execute("SELECT park_event FROM rk_admission WHERE task_id=?",
                           (task.id,)).fetchone()
        return (task.status == "scheduled" and bool(events) and row is not None
                and events[-1].id == row[0])

    def _snapshot(self, conn):
        return self._project(conn)[0]

    def _project(self, conn):
        """The snapshot, and the tasks the next pass offers a free slot, in order."""
        maximum = self._maximum(conn)
        control = TaskControl(conn, self.kb)
        tasks = {t.id: t for t in board.list_tasks(conn, include_archived=True)}
        rows = conn.execute("SELECT * FROM rk_admission ORDER BY sequence, task_id").fetchall()
        known = {r["task_id"] for r in rows}
        if any(t.id not in known and t.status != "archived" for t in tasks.values()):
            raise UnsupportedControl("store contains unregistered tasks; admission refused")
        running = sum(t.status == "running" for t in tasks.values())
        occupied = set()
        for row in rows:
            task = tasks.get(row["task_id"])
            if task and (task.status == "running" or not control._workers_stopped(task.id)):
                occupied.update(json.loads(row["resources"]))
        waiting = []
        for row in rows:
            task = tasks.get(row["task_id"])
            if not task or not (self._parked(conn, task) or task.status in {"ready", "todo"}):
                continue
            reply = resumed_by(board.list_events(conn, task.id))
            waiting.append((queue_order(row, reply), task.id, set(json.loads(row["resources"])),
                            reply is not None))
        waiting.sort(key=lambda entry: entry[0])
        # The next pass starts tasks in this order while slots and their resources are free; a
        # task its owner holds back, or that no owner took up in time, is still offered one
        # first but leaves both to the next.
        given_up = {r["task_id"] for r in conn.execute(
            "SELECT task_id FROM rk_reserved WHERE until <= ?", (time.time(),))}
        free, queue, offered = maximum - running, [], []
        for _, task_id, resources, resumed in waiting:
            reason = None
            if not control._workers_stopped(task_id):
                reason = "worker_still_alive"
            elif occupied & resources:
                reason = "resource_busy"
            elif free <= 0:
                reason = "board_capacity"
            else:
                offered.append(task_id)
                if task_id in given_up:
                    reason = "held_back"
                else:
                    free -= 1
                    occupied |= resources
            queue.append({"task_id": task_id, "reason": reason, "resumed": resumed})
        return {"board_maximum": maximum, "effective_limit": maximum, "running": running,
                "other_boards_running": 0, "queue": queue}, offered

    def observe(self):
        with self.reading() as conn:
            return self._snapshot(conn)

    def admit(self, *, before_dispatch=None):
        """One bounded pass: settle finished runs, then start queued tasks up to the maximum."""
        with self.serialized() as conn:
            self._snapshot(conn)  # fail closed before changing anything
            self.runner.reconcile(conn)
            for task in board.list_tasks(conn):
                if task.status in {"ready", "todo"}:
                    self._park(conn, task.id)
            started, attempted = [], set()
            while True:
                task_id = next((t for t in self._project(conn)[1] if t not in attempted), None)
                if task_id is None:
                    break
                attempted.add(task_id)
                permission = before_dispatch(conn, task_id) if before_dispatch is not None else True
                if permission is DEFER:
                    self._mark(conn, task_id, time.time() + RESERVE_SECONDS, replace=False)
                    continue
                if not permission:
                    self._mark(conn, task_id, 0)
                    continue
                reply = permission if isinstance(permission, IssuerReply) else None
                pickup = permission if isinstance(permission, PickupPrompt) else None
                update = permission if isinstance(permission, ResultUpdate) else None
                board.unblock_task(conn, task_id)
                run_id = self.runner.start(conn, task_id, self.profile, reply=reply, pickup=pickup,
                                           result_update=update)
                if run_id is None:
                    self._park(conn, task_id)
                    self._mark(conn, task_id, 0)
                    continue
                started.append({"task_id": task_id, "run_id": run_id})
            snapshot, offered = self._project(conn)
            # A mark lasts while its task is offered a slot; the next free slot starts afresh.
            with board.write_txn(conn):
                conn.execute("DELETE FROM rk_reserved WHERE task_id NOT IN (SELECT value FROM "
                             "json_each(?))", (json.dumps(offered),))
            return {**snapshot, "started": started}

    def _mark(self, conn, task_id, until, *, replace=True):
        """Until when ``task_id`` keeps the slot it is next for; 0 gives it up now."""
        with board.write_txn(conn):
            conn.execute(f"INSERT OR {'REPLACE' if replace else 'IGNORE'} INTO rk_reserved "
                         "VALUES (?, ?)", (task_id, until))
