"""The one owner of stop and pause (ADR 004, "Stop parity"): nothing else sends Hermes a stop.

A stop is a request recorded on a run in the same transaction as the park or archive:
``stop_request`` (its id, ``origin`` and when it was made) with the verdict ``stop: pending``.
Its worker claims it (``stop_claimed``) under the run's lock before any call goes out, then
writes the verdict, ``verified`` or ``unverified`` (with ``stop_left``: what Hermes still
showed). So each request is sent at most once, from any process, and is only re-read after.
The verdict also says how many messages the person had typed into the chat (in Desktop or the
task popup) that the stop withdrew while they still waited (``stop_cancelled``), so the board can
say so: only those Hermes' store shows withdrawn and never started. One Hermes started before the
stop could take it back is said apart (``stop_started``): a message the stop found waiting, or
being steered into the turn it interrupted and put back unread, which Hermes then ran as a turn of
its own. The stop ends that turn too, and never calls the message cancelled. If that turn ran
to its end before the stop came back for it, the verdict is ``unverified`` (``Chats._ran``).

Every request records what Hermes showed waiting or running in the chat when it was made
(``shown``: each admission's id, state and turn generation), and the verdict is checked against
that as well as what the stop's rounds read. Hermes can end a turn, put back a steer it never
read and run it to its end before the worker's first read; that message waited at the press and
ran after it, so the stop is ``unverified`` and names it. If Hermes could not be read at the
press, what waited then is not known, and a failed read is not an empty chat: the stop is
``unverified`` whatever its rounds find (``UNREAD``). It names what it can: what its rounds
read, and each message a person typed that ran to its end and that no attempt accounts for
(``_loose``). Pressing Stop again reads the chat afresh.

- ``AUTOMATIC``, the board's own stop (a changed, completed or deleted reminder, another Mac
  taking it): one request per run, ever. A later tick, a restart or another edit only re-reads
  its verdict, since sending it again could cancel a message typed into the chat since. Its
  request also keeps the ids of what Hermes showed then (``mark``); a message the person typed
  after that is their own new one, so no round cancels it or waits for it. If Hermes could not
  be read then, the worker's first read takes its place.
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
    # Over first, then what waits or runs: a send that lands and ends between the two reads is
    # then neither over nor shown, so it stays one the stop waits on (``_late``), never dropped.
    over = _over(kb, conn, task_id)
    shown = _shown(kb, conn, task_id)
    with kb.write_txn(conn):
        task = kb.get_task(conn, task_id)
        if task is None:
            raise KeyError(task_id)
        current = task.current_run_id
        park(task)
        runs = kb.list_runs(conn, task_id)
        # The sends no answer came for, less those Hermes showed over at this press: each may
        # still land and run (``_late``).
        unanswered = [submit["request"] for submit in runner.unaccounted(conn, task_id)
                      if submit["request"] not in (over or ())]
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
                if unanswered:
                    request["unanswered"] = unanswered
                if shown is not None:
                    request["shown"] = shown
                    if origin == AUTOMATIC:
                        request["mark"] = [row["admission_id"] for row in shown]
                runner._note(conn, run.id, stop="pending", stop_left=[], stop_request=request)
                asked.append(run.id)
    for run_id in asked:
        _send(kb, conn, run_id, ident)
    return asked


# Said by a stop that could not read Hermes when it was asked for.
UNREAD = "Hermes could not be read when the stop was asked for"
# Said of a message that ran to its end, where the stop cannot show it ran before the press.
RAN = ("Hermes ran prompt {} to its end, and the stop cannot show that was before it was "
       "asked for")
# How much of a message's words a verdict keeps.
SAID = 300
# What a stop keeps of each prompt Hermes showed when it was asked for.
SHOWN = ("admission_id", "status", "outcome", "generation", "target_session_id")


def _shown(kb, conn, task_id):
    """What Hermes shows waiting or running in the task's chat now (``busy``): each prompt's id,
    state and turn generation. None when it cannot say. A chat never made, or deleted, has
    none."""
    task = kb.get_task(conn, task_id)
    chats = getattr(kb.runner, "chats", None)
    if task is None or not task.session_id or chats is None:
        return []
    try:
        return [{key: row.get(key) for key in SHOWN} for row in chats.busy(task.session_id)]
    except chat_module.ChatMissing:
        return []
    except chat_module.ChatUnavailable:
        return None


def _over(kb, conn, task_id):
    """The sends still unanswered on record (``runner.unaccounted``) that Hermes shows over
    now, as request ids: each ran, or was turned away, before the stop asked for at this read.
    None when Hermes cannot say."""
    task = kb.get_task(conn, task_id)
    chats = getattr(kb.runner, "chats", None)
    if task is None or not task.session_id or chats is None:
        return []
    try:
        found = [chats.find(task.session_id, request=submit["request"])
                 for submit in runner.unaccounted(conn, task_id)]
    except chat_module.ChatMissing:
        return []
    except chat_module.ChatUnavailable:
        return None
    return [row["request_id"] for row in found if row is not None and not chat_module.pending(row)]


def _late(request, now):
    """The sends no answer had come for when the stop was asked for (``unanswered`` on its
    request: ``runner.unaccounted`` then, less those Hermes showed over at the press, ``_over``)
    that Hermes ran to their end as a turn, by ``now`` (``_read``). Not what the press read
    waiting or running: the stop's own rounds answer for those. Nothing shows one of these ran
    before the press, so a stop cannot count while one did."""
    open_then = set(request.get("unanswered") or ())
    at_press = {row["admission_id"] for row in request.get("shown") or ()}
    return [row for row in now
            if row.get("request_id") in open_then and row["admission_id"] not in at_press
            and chat_module.claimed(row) and chat_module.fate(row) in ("completed", "failed")]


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
    # A popup message (``says``) was sent before the stop: sending takes the board's lock, and
    # refuses a parked task. Never spared, even when Hermes' answer to it was lost.
    known = set(mark)
    requests = runner.board_requests(conn, task.id) | runner.said_requests(conn, task.id)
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
                withdrawn, seen, ran = [], [], []
                request = (board.get_run(conn, run_id).metadata or {}).get("stop_request") or {}
                shown, loose = request.get("shown"), []
                verified, left = _settle(conn, chats, run_id, deadline, withdrawn, seen,
                                         shown or [], ran)
                # One read of Hermes' store for everything the verdict says about messages. If
                # it fails, the verdict stands on what the stop's own rounds last read of each
                # message that waited: one it withdrew is still counted, one that ran named.
                now = _read(conn, chats, run_id)
                if now is None:
                    now = list({row["admission_id"]: row for row in ran}.values())
                if shown is None:  # not read at the press: nothing proves what waited then
                    loose = _loose(conn, run_id, now)
                    verified, left = False, [UNREAD, *left, *(RAN.format(row["admission_id"])
                                                              for row in loose)]
                # A send no answer came for that landed and ran to its end, with nothing to
                # show that was before the press: no round read it waiting, and it still ran.
                known = {row["admission_id"] for row in loose}
                late = [row for row in _late(request, now)
                        if row["admission_id"] not in known
                        and not any(row["admission_id"] in said for said in left)]
                if late:
                    loose = [*loose, *late]
                    verified, left = False, [*left, *(RAN.format(row["admission_id"])
                                                      for row in late)]
                cancelled, started = _typed(conn, run_id, list(withdrawn),
                                            [*(shown or []), *seen], now, loose)
                _verdict(conn, run_id, ident, verified, left, cancelled=cancelled,
                         started=started)


def _claim(conn, run_id, ident):
    """Take the request before any call goes out: once claimed, it is never sent again."""
    with board.write_txn(conn):
        metadata = board.get_run(conn, run_id).metadata or {}
        if metadata.get("stop") != "pending" or metadata.get("stop_claimed") == ident \
                or (metadata.get("stop_request") or {}).get("id") != ident:
            return False
        runner._note(conn, run_id, stop_claimed=ident)
    return True


def _read(conn, chats, run_id):
    """Hermes' prompts in the task's chat now: none for a chat never made or deleted, None when
    Hermes cannot be read."""
    task = board.get_task(conn, board.get_run(conn, run_id).task_id)
    if not task.session_id:
        return []
    try:
        return chats.prompts(task.session_id)
    except chat_module.ChatMissing:
        return []
    except chat_module.ChatUnavailable:
        return None


def _loose(conn, run_id, now):
    """For a stop that could not read Hermes when it was asked for: the messages a person typed
    in the task's chat that ran to their end as a turn of their own and that no attempt accounts
    for (``runner.covered``), among ``now`` (``_read``). Any of them may have waited at the
    press."""
    task = board.get_task(conn, board.get_run(conn, run_id).task_id)
    known, requests = runner.covered(conn, task.id), runner.board_requests(conn, task.id)
    return [row for row in now if chat_module.person(row)
            and row.get("request_id") not in requests and row["admission_id"] not in known
            and chat_module.claimed(row) and chat_module.fate(row) in ("completed", "failed")]


def _typed(conn, run_id, withdrawn, seen, now, loose=()):
    """What became of the messages a person typed (not the board's own, not Hermes waking the
    chat) that this stop found in the chat, by Hermes' store after (``now``, the same read
    ``_loose`` stood on): ``(cancelled, started)``, a count and the rows.
    ``seen`` is what Hermes showed when the stop was asked for, then what each round read.

    ``cancelled``: those the stop took back before they ever ran, each counted once across its
    rounds: withdrawn and never claimed. Never one a turn claimed meanwhile (Hermes interrupts it
    instead) or one the person removed from the popup first (``removed``).

    ``started``: those a round read waiting (queued, or being steered into the running turn)
    that Hermes then ran as a turn of their own: claimed, under no other prompt's turn that the
    stop read running. A steer the interrupted turn took ends with that turn and is neither.
    ``loose`` (``_loose``) counts as read waiting too.

    A prompt ``now`` does not hold is not counted."""
    if not withdrawn and not seen and not loose:
        return 0, []
    task = board.get_task(conn, board.get_run(conn, run_id).task_id)
    requests, removed = runner.board_requests(conn, task.id), runner.removed(conn, task.id)
    now = {row["admission_id"]: row for row in now}

    def typed(row):
        return chat_module.person(row) and row.get("request_id") not in requests

    def withdrew(row):
        after = now.get(row["admission_id"])
        return after is not None and chat_module.fate(after) == "cancelled" \
            and not chat_module.claimed(after)

    turns = {(row["target_session_id"], row.get("generation")): row["admission_id"]
             for row in seen if row["status"] in ("started", "unknown")}

    def started(admission_id):
        after = now.get(admission_id)
        if after is None or not typed(after) or not chat_module.claimed(after) \
                or chat_module.fate(after) == chat_module.STEERING:
            return False
        turn = (after["target_session_id"], after["generation"])
        return turns.get(turn, admission_id) == admission_id

    waited = {row["admission_id"] for row in seen
              if chat_module.fate(row) in ("queued", chat_module.STEERING)}
    waited |= {row["admission_id"] for row in loose}
    return (len({row["admission_id"] for row in withdrawn
                 if typed(row) and row["admission_id"] not in removed and withdrew(row)}),
            sorted((now[admission_id] for admission_id in waited if started(admission_id)),
                   key=lambda row: row["seq"]))


def _settle(conn, chats, run_id, deadline, withdrawn=None, seen=None, shown=(), ran=None):
    """``(verified, left)``. The stop's calls run in a thread of their own: if Hermes hangs,
    the verdict is still written at the deadline. ``withdrawn`` gathers the queued prompts
    Hermes acknowledged withdrawing, ``seen`` every prompt a round read, ``ran`` what it last
    read of each message that waited. ``shown`` is what Hermes showed when the stop was asked
    for."""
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
        withdrawn=withdrawn, spare=spare, seen=seen, before=shown, ran=ran))), daemon=True)
    worker.start()
    worker.join(max(0.0, deadline - time.time()) + 0.5)  # a settle that ends on time is heard
    return outcome[0] if outcome else (False, ["Hermes did not answer the stop in time."])


def _verdict(conn, run_id, ident, verified, left, cancelled=0, started=()):
    """Write the verdict on this request only: a newer request or verdict wins. ``started``
    (``_typed``) is counted (``stop_started``) and named, each with its id and the person's
    words (``stop_started_said``), so the popup can say which message it was."""
    with board.write_txn(conn):
        metadata = board.get_run(conn, run_id).metadata or {}
        if metadata.get("stop") == "pending" \
                and (metadata.get("stop_request") or {}).get("id") == ident:
            extra = {key: count for key, count in (("stop_cancelled", cancelled),
                                                   ("stop_started", len(started))) if count}
            if started:
                extra["stop_started_said"] = [
                    {"admission": row["admission_id"],
                     "text": chat_module.said(row)[:SAID] or None} for row in started]
            runner._note(conn, run_id, stop="verified" if verified else "unverified",
                         stop_left=list(left)[:20], **extra)
