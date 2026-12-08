"""The one owner of stop and pause (ADR 004, "Stop parity"): nothing else sends Hermes a stop.

A stop is a request recorded on a run in the same transaction as the park or archive:
``stop_request`` (its id, ``origin`` and when it was made) with the verdict ``stop: pending``.
Its worker claims it (``stop_claimed``) under the run's lock before any call goes out, then
writes the verdict, ``verified`` or ``unverified`` (with ``stop_left``: what Hermes still
showed). So each request is sent at most once, from any process, and is only re-read after.
The verdict also says how many messages the person had typed into the chat that the stop withdrew
while they still waited (``stop_cancelled``), so the board can say so.

- ``AUTOMATIC``, the board's own stop (a changed, completed or deleted reminder, another Mac
  taking it): one request per run, ever. A later tick, a restart or another edit only re-reads
  its verdict, since sending it again could cancel a message typed into the chat since. The
  request records what Hermes showed waiting or running in the chat when it was made (``mark``:
  admission ids); a message the person typed after that is their own new one, so no round
  cancels it or waits for it. If Hermes could not be read then, the worker's first read takes
  its place.
- ``USER``, the person pressed Stop or Pause: ``key`` names that press, saved by the caller
  before calling, so replaying it (a tick, a restart) only re-reads too. A new press makes a
  new request for each run whose stop is neither verified nor still working; a press that
  comes while one is still working is answered by it (``stop_presses``).

The minute (``chat.STOP_LIMIT``, counted from the request) is a hard wall clock for the whole
stop: taking the run's lock, every gateway call and closing its socket get only what is left of
it, and the verdict is written when it ends, whatever Hermes is doing. A request still pending
after it, or whose worker died after claiming it, reads ``unverified``.
"""

import contextvars
import threading
import time
import uuid

from reminders_kanban.execution import board, runner
from reminders_kanban.execution import chat as chat_module

USER, AUTOMATIC = "user", "automatic"
# How long a stop waits for Hermes to list a cancelled scheduled job as no longer running.
LEGACY_STOP = 5


def progress(kb, conn, run):
    """A run's stop: None (never asked), ``stopping``, ``verified`` or ``unverified``."""
    metadata = run.metadata or {}
    verdict = metadata.get("stop")
    if verdict != "pending":
        return verdict
    request = metadata.get("stop_request") or {}
    marked = request.get("marked") or metadata.get("stop_marked") or 0
    if time.time() >= marked + chat_module.STOP_LIMIT:
        return "unverified"  # its minute is over: nothing verifies it now
    if request.get("id") and metadata.get("stop_claimed") == request["id"] \
            and not kb.run_in_flight(conn, run.id):
        return "unverified"  # its worker died after claiming it
    return "stopping"


def request(control, task_id, park, *, origin, key=None):
    """Park or archive the task (``park(task)``) and record a stop request on each run whose
    work must stop, in one transaction; then send each new request. Returns the runs asked."""
    kb, conn = control.backend, control.connection
    ident = key or uuid.uuid4().hex
    mark = _mark(kb, conn, task_id) if origin == AUTOMATIC else None
    with kb.write_txn(conn):
        task = kb.get_task(conn, task_id)
        if task is None:
            raise KeyError(task_id)
        current = task.current_run_id
        park(task)
        runs = kb.list_runs(conn, task_id)
        latest = next((run for run in reversed(runs) if run.chat), None)
        asked = []
        for run in runs:
            state = progress(kb, conn, run)
            if not (run is latest or state in ("stopping", "unverified")
                    or (run.job_id and (run.id == current or kb.run_in_flight(conn, run.id)))):
                continue
            metadata = run.metadata or {}
            presses = metadata.get("stop_presses", [])  # answered by a stop working then
            if origin == AUTOMATIC:
                wanted = state is None  # once per run, ever
            elif ident in {(metadata.get("stop_request") or {}).get("id"), *presses}:
                wanted = False  # this press again: only re-read
            else:
                wanted = state not in ("stopping", "verified")
                if state == "stopping":  # the stop still working answers this press
                    runner._note(conn, run.id, stop_presses=[*presses, ident][-5:])
            if wanted:
                request = {"id": ident, "origin": origin, "marked": time.time()}
                if mark is not None:
                    request["mark"] = mark
                runner._note(conn, run.id, stop="pending", stop_left=[], stop_request=request)
                asked.append(run.id)
    for run_id in asked:
        _send(kb, conn, run_id, ident)
    return asked


def _mark(kb, conn, task_id):
    """The admission ids Hermes shows waiting or running in the task's chat now (``busy``), or
    None when it cannot say. A chat never made, or deleted, has none."""
    task = kb.get_task(conn, task_id)
    chats = getattr(kb.runner, "chats", None)
    if task is None or not task.session_id or chats is None:
        return []
    try:
        return [row["admission_id"] for row in chats.busy(task.session_id)]
    except chat_module.ChatMissing:
        return []
    except chat_module.ChatUnavailable:
        return None


def _spare(conn, chats, task, request):
    """What an automatic stop leaves alone: a message a person typed after it was asked for
    (not in its ``mark``, not a board prompt, not Hermes waking the chat). None for a press of
    Stop or Pause, which clears everything; and when Hermes cannot say what was there."""
    if request.get("origin") != AUTOMATIC:
        return None
    mark = request.get("mark")
    if mark is None:  # Hermes could not be read when it was asked: this first read stands in
        try:
            mark = [row["admission_id"] for row in chats.busy(task.session_id)]
        except chat_module.ChatMissing:
            mark = []
        except chat_module.ChatUnavailable:
            return None
    known, requests = set(mark), runner.board_requests(conn, task.id)
    return lambda row: (row["admission_id"] not in known and chat_module.person(row)
                        and row.get("request_id") not in requests)


def _send(kb, conn, run_id, ident):
    run = kb.get_run(conn, run_id)
    if run.job_id:  # a scheduled job from before chats
        kb.runner.cron.cancel(run.job_id, "Stopped from Reminders")
        deadline, stopped = time.monotonic() + LEGACY_STOP, False
        while not stopped and time.monotonic() < deadline:
            try:
                stopped = not kb.runner.cron.running(run.job_id)
            except Exception:
                pass
            if not stopped:
                time.sleep(0.5)
        _verdict(conn, run_id, ident, stopped, [])
        return
    deadline = run.metadata["stop_request"]["marked"] + chat_module.STOP_LIMIT
    context = contextvars.copy_context()
    args = (kb.runner.path, kb.runner.chats, run_id, ident, deadline)
    threading.Thread(target=lambda: context.run(_work, *args), daemon=True,
                     name=f"reminders-kanban-stop-{run_id}").start()


def _work(path, chats, run_id, ident, deadline):
    """In the background, holding the run's lock so the run stays in flight until its verdict:
    it waits for the attempt's own watcher to let go, but never past the deadline."""
    with board.connect_closing(path) as conn:
        with board.hold_run(conn, run_id, timeout=deadline - time.time()) as held:
            if not held:
                _verdict(conn, run_id, ident, False,
                         ["The attempt's watcher did not let go of it in time."])
            elif _claim(conn, run_id, ident):
                withdrawn = []
                verified, left = _settle(conn, chats, run_id, deadline, withdrawn)
                _verdict(conn, run_id, ident, verified, left,
                         cancelled=_typed(conn, run_id, list(withdrawn)))


def _claim(conn, run_id, ident):
    """Take the request before any call goes out: once claimed, it is never sent again."""
    with board.write_txn(conn):
        metadata = board.get_run(conn, run_id).metadata or {}
        if metadata.get("stop") != "pending" or metadata.get("stop_claimed") == ident \
                or (metadata.get("stop_request") or {}).get("id") != ident:
            return False
        runner._note(conn, run_id, stop_claimed=ident)
    return True


def _typed(conn, run_id, withdrawn):
    """How many of the withdrawn prompts were messages a person typed (not the board's own, not
    Hermes waking the chat), each counted once across the stop's rounds."""
    requests = runner.board_requests(conn, board.get_run(conn, run_id).task_id)
    return len({row["admission_id"] for row in withdrawn
                if chat_module.person(row) and row.get("request_id") not in requests})


def _settle(conn, chats, run_id, deadline, withdrawn=None):
    """``(verified, left)``. The stop's calls run in a thread of their own: if Hermes hangs,
    the verdict is still written at the deadline. ``withdrawn`` gathers the queued prompts
    Hermes acknowledged withdrawing."""
    run = board.get_run(conn, run_id)
    task = board.get_task(conn, run.task_id)
    submits = runner.unaccounted(conn, task.id)
    if not task.session_id:
        # No chat was ever made: nothing was sent, unless a submit is still unaccounted for.
        return not submits, []
    spare = _spare(conn, chats, task, (run.metadata or {}).get("stop_request") or {})
    outcome = []
    context = contextvars.copy_context()
    worker = threading.Thread(target=lambda: context.run(lambda: outcome.append(chats.settle(
        task.session_id, submits, limit=max(0.0, deadline - time.time()),
        withdrawn=withdrawn, spare=spare))), daemon=True)
    worker.start()
    worker.join(max(0.0, deadline - time.time()) + 0.5)  # a settle that ends on time is heard
    return outcome[0] if outcome else (False, ["Hermes did not answer the stop in time."])


def _verdict(conn, run_id, ident, verified, left, cancelled=0):
    """Write the verdict on this request only: a newer request or verdict wins."""
    with board.write_txn(conn):
        metadata = board.get_run(conn, run_id).metadata or {}
        if metadata.get("stop") == "pending" \
                and (metadata.get("stop_request") or {}).get("id") == ident:
            extra = {"stop_cancelled": cancelled} if cancelled else {}
            runner._note(conn, run_id, stop="verified" if verified else "unverified",
                         stop_left=list(left)[:20], **extra)
