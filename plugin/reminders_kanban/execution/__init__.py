"""Conservative task controls over the plugin's own task store (``board.py``)."""

import time
from dataclasses import asdict


class UnsupportedControl(RuntimeError):
    """The installed owner cannot safely establish this control boundary."""


class OperationConflict(ValueError):
    """An operation key was reused with different content."""


class AcceptRefused(UnsupportedControl):
    """Accept can never succeed for this result: a newer message in the chat was answered, Hermes
    cannot show it answers the chat, or the chat was deleted. Retry gets a new result. ``kind``
    is ``stale`` when a newer message caused it (the card says so), else ``retry``."""

    def __init__(self, text, kind="retry"):
        super().__init__(text)
        self.kind = kind


class ResultChanged(UnsupportedControl):
    """Accept named a result (its run id) that is no longer the task's: a newer one landed since
    the person saw it. Nothing was accepted; showing the task again shows the newer result, and
    Accept can take that one (no Retry)."""

    def __init__(self):
        super().__init__("result_changed")


def same_run(a, b):
    """Run ids compare as strings: a page may send one as a number or as text."""
    return a is not None and b is not None and str(a) == str(b)


# Accept's own words for a result it can never take (shown to the person as they are).
STALE_RESULT = "Hermes answered a newer message after this. Retry to update the result."
UNPROVEN_RESULT = ("Hermes cannot show this result answers the newest message in this chat. "
                   "Retry to get one that does.")
CHAT_REMOVED = ("The Hermes chat for this task was removed, so Hermes cannot show this result is "
                "still its answer. Retry to get a new result in a new chat.")


class TaskControl:
    """One store connection; caller owns its lifetime and holds the admission lock.

    Construct with a ``runner.Backend`` (the store plus the runner that stops its turns).
    This object never starts a run; ``Admission`` does.
    """

    def __init__(self, connection, backend):
        self.connection = connection
        self.backend = backend

    def create(self, key: str, title: str, body: str, *, assignee: str) -> str:
        if not all(value.strip() for value in (key, title, body, assignee)):
            raise ValueError("key, title, body, and assignee are required")
        title = title.strip()
        kb, conn = self.backend, self.connection
        # An outer write transaction makes lookup plus insertion atomic across callers.
        with kb.write_txn(conn):
            matches = [t for t in kb.list_tasks(conn, include_archived=True)
                       if t.idempotency_key == key]
            if len(matches) > 1:
                raise OperationConflict("multiple tasks already share this key")
            if matches:
                task = matches[0]
                if (task.title, task.body) != (title, body):
                    raise OperationConflict("creation key has different instructions")
                return task.id
            return kb.create_task(
                conn, title=title, body=body, assignee=assignee, idempotency_key=key,
                workspace_kind="scratch", max_retries=1,
            )

    def comment(self, task_id: str, key: str, text: str) -> int:
        """Append exactly one reply per key, including after a lost response.

        This records input only. Resume is a separate deliberate action, so an
        uncertain reply never automatically starts another attempt.
        """
        if not key.strip() or not text.strip():
            raise ValueError("reply key and text are required")
        kb, conn = self.backend, self.connection
        author = f"reminders-kanban:{key.strip()}"
        with kb.write_txn(conn):
            matches = [c for c in kb.list_comments(conn, task_id) if c.author == author]
            if len(matches) > 1:
                raise OperationConflict("multiple replies already share this key")
            if matches:
                if matches[0].body != text.strip():
                    raise OperationConflict("reply key has different content")
                return matches[0].id
            task = kb.get_task(conn, task_id)
            if task is None or task.status not in {"blocked", "review", "scheduled"}:
                raise UnsupportedControl("input requires a parked task")
            return kb.add_comment(conn, task_id, author, text.strip())

    def observe(self, task_id: str) -> dict:
        kb, conn = self.backend, self.connection
        task = kb.get_task(conn, task_id)
        if task is None:
            raise KeyError(task_id)
        state = {
            "running": "active", "review": "result", "archived": "stopped",
            "scheduled": "paused", "ready": "ready", "todo": "ready", "done": "done",
        }.get(task.status, "failed")
        if task.status == "blocked":
            state = "question" if task.block_kind == "needs_input" else "failed"
        return {
            "task_id": task.id, "state": state, "host_status": task.status,
            "task": asdict(task),
            "comments": [asdict(c) for c in kb.list_comments(conn, task_id)],
            "runs": [asdict(r) for r in kb.list_runs(conn, task_id)],
            "summary": kb.latest_summary(conn, task_id),
        }

    def _workers_stopped(self, task_id: str) -> bool:
        """Nothing is in flight and every stop was proven. A run whose lock vanished without a
        verdict (its process died mid-stop) is not proof: its stop stays pending."""
        kb, conn = self.backend, self.connection
        for run in kb.list_runs(conn, task_id):
            if (run.job_id or run.chat) and kb.run_in_flight(conn, run.id):
                return False
            if (run.metadata or {}).get("stop") in {"pending", "unverified"}:
                return False
        return True

    def chat_quiet(self, task_id: str) -> bool:
        """The person's own check-off waits only while Hermes shows the task's chat running or
        queuing a turn. A deleted chat is quiet; a chat Hermes cannot read is not."""
        from reminders_kanban.execution.chat import LIVE, STEERING, ChatMissing, ChatUnavailable

        task = self.backend.get_task(self.connection, task_id)
        if task is None or not task.session_id:
            return True
        try:
            prompts = self.backend.runner.chats.prompts(task.session_id)
        except ChatMissing:
            return True
        except ChatUnavailable:
            return False
        return not any(p["status"] in LIVE or p.get("outcome") == STEERING for p in prompts)

    def following(self, task_id: str) -> bool:
        """Whether the task runs an attempt that follows a message the person typed in its chat
        (``runner.adopt``). The person's check-off waits through it instead of stopping it: it
        was their own follow-up on a result, and their check-off accepts its result."""
        kb, conn = self.backend, self.connection
        task = kb.get_task(conn, task_id)
        if task is None or task.status != "running" or not task.current_run_id:
            return False
        run = kb.get_run(conn, task.current_run_id)
        return run is not None and bool((run.metadata or {}).get("typed"))

    def stop_progress(self, task_id: str):
        """Where the task's stop is: None (no stop open, or every one verified), ``stopping``
        (Hermes is still being cleared) or ``unverified`` (it gave up, or its worker died). Only
        a verified stop may show as stopped or paused (``stop.progress``)."""
        from reminders_kanban.execution.stop import progress

        kb, conn = self.backend, self.connection
        states = {progress(kb, conn, run) for run in kb.list_runs(conn, task_id)}
        return next((state for state in ("unverified", "stopping") if state in states), None)

    def _await_stopped(self, task_id: str) -> bool:
        """Up to five seconds for the verdict, then whether it is verified."""
        deadline = time.monotonic() + 5
        while self.stop_progress(task_id) == "stopping" and time.monotonic() < deadline:
            time.sleep(0.1)
        return self._workers_stopped(task_id)

    def _stopping(self, task_id, park, origin, key):
        """Park or archive through the one owner of stops (``stop.request``), which sends each
        request once; a repeat of the same request only re-reads its verdict."""
        from reminders_kanban.execution.stop import request

        asked = request(self, task_id, park, origin=origin, key=key)
        result = self.observe(task_id)
        result["worker_stop_verified"] = (self._await_stopped(task_id) if asked
                                          else self._workers_stopped(task_id))
        return result

    def pause(self, task_id: str, *, origin="user", key=None) -> dict:
        """Park durably (a settled result is parked as is), then stop the task's chat.
        ``origin``/``key``: who asked (``stop.USER`` with the press, or ``stop.AUTOMATIC``)."""
        kb, conn = self.backend, self.connection

        def park(task):
            if task.status == "review":
                if not kb.park_review(conn, task_id, "Source instructions changed during review"):
                    raise UnsupportedControl("task changed before review pause")
            elif task.status != "scheduled" and not kb.schedule_task(
                    conn, task_id, reason="Instructions changed; explicit resume required",
                    expected_run_id=task.current_run_id):
                raise UnsupportedControl("task changed before pause; observe it again")

        return self._stopping(task_id, park, origin, key)

    def resume(self, task_id: str) -> bool:
        """Explicit unblock; never overlap a previous run."""
        if not self._workers_stopped(task_id):
            raise UnsupportedControl("previous worker has not stopped")
        return self.backend.unblock_task(self.connection, task_id)

    def retry_result(self, task_id: str) -> bool:
        """Reopen a result Accept refused for good (``AcceptRefused``), with no new reply: the
        next attempt asks the chat for a result that covers its newest message, or starts a new
        chat when this one was deleted."""
        if not self._workers_stopped(task_id):
            raise UnsupportedControl("previous worker has not stopped")
        return self.backend.reopen_review_task(self.connection, task_id)

    def request_changes(self, task_id: str, key: str, text: str) -> bool:
        self.comment(task_id, key, text)
        if not self._workers_stopped(task_id):
            raise UnsupportedControl("previous worker has not stopped")
        return self.backend.reopen_review_task(self.connection, task_id)

    def accept(self, task_id: str, *, checked_off: bool = False, result=None) -> bool:
        """Accept a parked result. Callers serialize task lifecycle actions.

        ``result``: the id of the run whose result the person is looking at. When given and a
        newer result replaced it, raises ``ResultChanged`` and accepts nothing, here and again in
        the commit itself.

        ``checked_off``: the person completed the reminder in Apple Reminders. That is their own
        decision about the result, so it is accepted as on main once nothing runs: Hermes shows
        nothing queued, running or being steered in the chat (a deleted chat has nothing), with
        no check that the result still answers the chat. Until then it waits.

        The chat is the task: the result is accepted only on Hermes' positive word that it is
        still the chat's answer (``chat.standing``): nothing in the chat queued, running, lost or
        being steered, the handback's own turn completed, and no other prompt claimed since. The
        chat's prompts are read last, right before the commit: a message admitted after that is
        a new message after Accept (as is a background process's completion notice, which can
        wake any Hermes chat). A deleted chat, or one Hermes cannot read, proves nothing, so
        Accept refuses."""
        from reminders_kanban.execution.chat import ChatMissing, ChatUnavailable, standing

        kb, conn = self.backend, self.connection
        task = kb.get_task(conn, task_id)
        if task is None or task.status != "review" or not self._workers_stopped(task_id):
            raise UnsupportedControl("accept requires a settled review result")
        shown, result = result, next((r for r in reversed(kb.list_runs(conn, task_id))
                                      if r.outcome == "review_requested"), None)
        if shown is not None and not same_run(shown, result and result.id):
            raise ResultChanged()
        if checked_off:
            if not self.chat_quiet(task_id):  # the last Hermes read
                raise UnsupportedControl("the task's chat is still working")
        elif task.session_id and result is not None and result.chat:
            handback = (result.metadata or {}).get("handback") or {}
            try:
                prompts = kb.runner.chats.prompts(task.session_id)  # the last Hermes read
            except ChatMissing as exc:
                raise AcceptRefused(CHAT_REMOVED) from exc
            except ChatUnavailable as exc:
                raise UnsupportedControl("Hermes cannot say whether the chat is done") from exc
            verdict = standing(prompts, handback)
            if verdict in ("waiting", "running"):
                raise UnsupportedControl("the task's chat is still working")
            if verdict == "stale":
                raise AcceptRefused(STALE_RESULT, kind="stale")
            if verdict != "current":
                raise AcceptRefused(UNPROVEN_RESULT)
        if not kb.complete_task(conn, task_id, result=shown):
            # A message typed in the chat took the task back to running (``runner.adopt``) since
            # it was read, or its result changed: nothing was accepted, so the reminder must not
            # be completed.
            if kb.get_task(conn, task_id).status == "review":
                raise ResultChanged()
            raise UnsupportedControl("the task's chat is still working")
        return True

    def stop(self, task_id: str, *, origin="user", key=None) -> dict:
        """Archive, then stop the task's chat; expose the verdict without claiming success."""
        return self._stopping(task_id, lambda task: self.backend.archive_task(
            self.connection, task_id), origin, key)
