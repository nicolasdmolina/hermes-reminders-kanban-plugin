"""Agent runs: each task is one ordinary Hermes chat (``chat.py``), and the chat is the task.

The first attempt creates the chat and sends the task; a reply, a change request or a retry
continues the same chat with one more turn. Any turn in that chat (one the board sent, one the
person typed, a subagent of either) may hand the task back through this plugin's tools
(``tools.py``) while the task runs. An attempt ends when it handed back, or when its own turn
ended and the chat has nothing else queued or running. Pause and stop clear the whole chat.

Each run's metadata records what the plugin knows, so any process can pick it up:
``submit`` (the board prompt's request id, the Hermes owner generation it went to, the newest
reply it carries, and Hermes' admission id once Hermes' store shows it, or ``refused``),
``handback`` (the newest result or question, with ``chat.mark``: the turn it came from and
every prompt claimed by then), and the stop (``stop.py``, the only code that stops a run).

One rule decides whether a handback answers the chat (``chat.standing``), by identity: its own
turn completed, nothing was steered into it, and no other prompt was claimed since. The tool
settles with it at once when only its own turn is still running and the board's prompt is in
Hermes' store; otherwise the run stays open until the chat is quiet, then settles with it or
fails (stale or unproven). Accept checks the same rule against the chat as it is then, and
also needs the handback's turn to have completed.

A steer is the one exception (decided 2026-12-08, ADR 004). When the turn completed and the
only thing wrong is a message steered into it (``standing`` says ``steered``), the attempt does
not fail: the task holds the result with the run marked ``steered``. Accept refuses a marked
run (``STEERED_RESULT``), the row offers Retry in its place (``recovery.refused_result``), and
that Retry asks the chat for a result that covers every message (``STEERED_RETRY``). A steered
turn that did not complete, or with a newer message after it, still fails (``STEERED``).

A result settled at once can still be overtaken: its turn keeps running, and a message steered
into it then is one the result may not cover. The board follows that message like any typed
since (``typed_since``), so Accept leaves the card on the next look, before it is pressed: the
attempt that follows the message holds the same result, marked the same way. Accept pressed
first refuses and marks the result's run. Either way Retry asks for a result that covers it.

Attempts started before chats ran as Hermes scheduled jobs. ``LegacyCron`` only drains those:
it stops, settles and removes them, and never creates one.
"""

import contextvars
import json
import logging
import sqlite3
import threading
import time
import uuid
from contextlib import AbstractContextManager, ExitStack
from dataclasses import dataclass

from reminders_kanban.execution import board, result_files
from reminders_kanban.execution.chat import (
    LIVE,
    STEERING,
    ChatMissing,
    Chats,
    ChatUnavailable,
    NoReply,
    Turn,
    claimed,
    fate,
    late_steers,
    newest,
    pending,
    person,
    said,
    standing,
    steered_into,
)

logger = logging.getLogger(__name__)

# What the plugin's runner wrote on each scheduled job before chats: a name with this prefix, a
# prompt opening with this line, and a one-shot schedule that never comes due.
JOB_PREFIX = "Reminders: "
LEGACY_OPENING = ("A person handed you this task from their Apple Reminders. Do it now, on your "
                  "own.")
# Exactly as Hermes lists the never-due one-shot (``2036-01-01T00:00:00``) the old runner set.
LEGACY_SCHEDULE = "once at 2036-01-01 00:00"
# How long a run nobody here waits on (Hermes restarted) may stay silent before it is failed.
ORPHAN_LIMIT = 2 * 3600
# How often a run nobody here waits on is checked with Hermes.
ORPHAN_CHECK = 60
STALE = ("Hermes answered a newer message after this, without a new result. Retry to update "
         "the result.")
RESULT_MESSAGE_MISSING = ("Hermes could not recover the last message. Open the original Hermes "
                          "chat and send it again.")
UNPROVEN = ("Hermes could not show that this result answers the newest message in this chat "
            "(its turn did not finish). Retry to get one that does.")
# When the person's own steered message is why (``chat.steered_into``): Hermes cannot show the
# agent read it before handing back. Accept's words for a result held for that reason
# (``STEERED_RESULT``), and the error of a steered attempt that fails for more than the steer.
STEERED = ("You steered a message in while Hermes was working, so its result may not cover it. "
           "Retry to get one that does.")
# The same, when the words went into that turn through the popup's Redirect (``typed.redirect``):
# said as what the person did (``REDIRECTED_RESULT``).
REDIRECTED = ("You redirected Hermes while it was working, so its result may not cover what you "
              "sent. Retry to get one that does.")
LOST_TURN = ("Hermes lost track of this message before it could confirm the result. "
             "Choose Open in Hermes and check what already happened. Use Discard on the lost "
             "message, then send only what still needs doing. Discard keeps your chat history.")
# How often a running attempt looks at its chat.
POLL = 0.5
FINISH, ASK = "reminders_kanban_finish", "reminders_kanban_ask"
REPLY = "reminders-kanban:"

# Stores whose leftover scheduled jobs Hermes has listed as gone, in this process.
_SWEPT = set()
# Run id -> monotonic time of its last orphan check, in this process.
_CHECKED = {}


class CronUnavailable(RuntimeError):
    """Hermes' scheduled-job tool refused or is missing."""


def dispatch(args):
    try:
        from tools.registry import discover_builtin_tools, registry
    except ImportError as exc:  # not inside Hermes
        raise CronUnavailable("Hermes' scheduled-job tool is not available.") from exc

    if registry.get_entry("cronjob_manage") is None:
        discover_builtin_tools()
    raw = registry.dispatch("cronjob_manage", args)
    try:
        answer = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError as exc:
        raise CronUnavailable(str(raw)[:200]) from exc
    if not isinstance(answer, dict) or answer.get("error") or answer.get("success") is False:
        raise CronUnavailable(str((answer or {}).get("error") or answer)[:300])
    return answer


class LegacyCron:
    """Scheduled jobs left from before chats: stop, list and remove only. Tests replace it."""

    def cancel(self, job_id, reason):
        try:
            return dispatch({"action": "cancel", "job_id": job_id, "reason": reason})
        except CronUnavailable:
            return None  # Not running: nothing to stop. ``jobs`` says whether it is.

    def remove(self, job_id):
        """Raises ``CronUnavailable`` unless Hermes removed it or never had it."""
        try:
            dispatch({"action": "remove", "job_id": job_id})
        except CronUnavailable as exc:
            if "not found" not in str(exc):
                raise

    def jobs(self):
        return {j["job_id"]: j for j in dispatch({"action": "list"}).get("jobs", [])}

    def running(self, job_id):
        """Whether Hermes' scheduler still runs the job: its own live-execution lookup, since
        a job's ``last_status`` can be written before its run has ended."""
        try:
            from cron.executions import cancellable_execution

            return cancellable_execution(job_id) is not None
        except Exception as exc:
            raise CronUnavailable(f"Hermes' scheduler could not say: {exc}"[:300]) from exc


def made_here(job):
    """A scheduled job this plugin made before chats: all three of its marks. A name alone may
    be one of the person's own jobs."""
    return (str(job.get("name", "")).startswith(JOB_PREFIX)
            and str(job.get("prompt_preview", "")).startswith(LEGACY_OPENING)
            and job.get("schedule") == LEGACY_SCHEDULE)


def ran_jobs(conn):
    """Whether this store ever ran attempts as scheduled jobs: a run with a job id, or one the
    old runner claimed without saving its job. Runs carried over from Hermes Kanban never had
    one (they are stored as removed)."""
    return conn.execute(
        "SELECT 1 FROM task_runs r WHERE chat=0 AND (job_id IS NOT NULL OR (job_removed=0 AND "
        "EXISTS (SELECT 1 FROM task_events e WHERE e.run_id=r.id AND e.kind='claimed'))) LIMIT 1"
    ).fetchone() is not None


def handback():
    return [
        f"When you are done, call the {FINISH} tool once with the result. If you "
        f"cannot go on without an answer only the person can give, call the {ASK} tool with one "
        "clear question instead, and stop. Do not use the clarify tool for that.",
        FORMAT,
        CHOICES,
        "These tools are not listed directly: call them through tool_call, for example "
        f'tool_call {{"calls": [{{"name": "{FINISH}", "arguments": {{"summary": "..."}}}}]}}.',
        FILES,
        "Never mark the reminder complete yourself. The person accepts your result.",
        LATER,
    ]


# The person reads the result where a chat reply would show, through the same Markdown renderer.
FORMAT = ("Write the result the way you would answer in a chat: plain language, with Markdown "
          "(lists, tables, headings, links, code) wherever it makes the answer easier to read. "
          "It is shown formatted, like a chat reply.")
# Quick replies (#155): the person picks one with a click, or still types their own answer.
CHOICES = (f"Only when the question is a real choice between a few answers, also pass {ASK} "
           "choices: 2 to 6 different short answers (up to 80 characters each) the person can "
           "pick with one click. They can still type their own answer.")
# Files the agent made reach the person with its result (#172, ``result_files``).
FILES = (f"If you made files for the person (a report, a document, an image), also pass {FINISH} "
         f'"files": their absolute paths, at most {result_files.LIMIT}. Each must exist. The '
         "person gets them with your result.")
# Standing instructions for every later message in the chat, whoever sends it: the board sends
# only the person's own words after the first message, like a message typed in Hermes.
LATER = ("The person may write more in this chat later, from Hermes or from their board. Each new "
         "message is what they want now: do that, then hand back again the same way. If it is a "
         "question, answer it fully in your result instead of repeating your earlier work.")
# The same, on every turn of a task's chat while the board follows it (``tools.follow_turn``),
# so a chat whose first message was compressed away, or predates ``LATER``, still hands back.
STANDING = ("This chat is a task the person handed you from Apple Reminders. When you have "
            f"answered their newest message, hand it back with {FINISH} (your result, with "
            f'"files" for any files you made for them) or {ASK} (one question only they can '
            "answer; add choices only for a real choice between a few answers), through "
            "tool_call. Never mark the reminder complete yourself.")


def _note(conn, run_id, **fields):
    """Merge ``fields`` into the run's metadata."""
    with board.write_txn(conn):
        row = conn.execute("SELECT metadata FROM task_runs WHERE id=?", (run_id,)).fetchone()
        metadata = json.loads(row[0]) if row and row[0] else {}
        metadata.update(fields)
        conn.execute("UPDATE task_runs SET metadata=? WHERE id=?", (json.dumps(metadata), run_id))


def replies(comments):
    return [c for c in comments if c.author.startswith(REPLY)]


@dataclass(frozen=True)
class IssuerReply:
    """A person's single accepted board comment, addressed to an already-issued task chat."""

    session_id: str
    comment: board.Comment


@dataclass(frozen=True)
class ResultUpdate:
    """A deliberate request for a fresh result in the task's original chat."""

    session_id: str
    admission_id: str
    text: str
    last_admission: str

    def prompt(self):
        return f"{UPDATE_RESULT}\n\nMessage from the person:\n{self.text}"


@dataclass(frozen=True)
class PickupPrompt:
    """The first automatic prompt may be sent only while this guard grants it."""

    submitting: AbstractContextManager[bool]


class _DispatchHeld(Exception):
    """Keep the authorized prompt queued for a later pass."""


class _UpdateSuperseded(Exception):
    def __init__(self, prompt):
        self.prompt = prompt


@dataclass
class PendingChat:
    """Hermes restores the same empty session on an exact retry of its creation request."""

    conn: sqlite3.Connection
    task_id: str
    request: dict | None

    def save(self, request):
        with board.write_txn(self.conn):
            self.conn.execute("INSERT OR REPLACE INTO rk_pending_chat VALUES (?, ?)",
                              (self.task_id, json.dumps(request)))
        self.request = request


def prompt(task, comments, files=None):
    """The chat's first message: the whole task, with anything from before the chat existed.
    ``files``: what went with each reply (``board.reply_files``), named on its line."""
    lines = [
        "A person handed you this task from their Apple Reminders. Do it now, on your own.",
        "",
        f"Task: {task.title}",
    ]
    if (task.body or "").strip():
        lines += ["", "Notes:", task.body.strip()]
    if task.result:
        lines += ["", "Your last result was:", task.result.strip()]
    said = replies(comments)
    if said:
        # The newest message is the instruction for this attempt: put it last and say so,
        # or the agent redoes the original task and ignores what the person just asked.
        lines += ["", "Earlier in this task the person wrote:"]
        lines += ["- " + " ".join(part for part in (c.body.strip(), _sent_with(files, c))
                                   if part) for c in said]
        lines += ["", LATEST]
    return "\n".join(lines + [""] + handback())


def _sent_with(files, comment):
    named = [f["name"] for f in (files or {}).get(comment.id, ())]
    return f"(attached: {', '.join(named)})" if named else ""


LATEST = ("The last line above is what the person wants now. Do exactly that. If it is a new "
          "question or asks you to explain something, answer it fully in your result instead of "
          "repeating or tweaking your earlier work.")


def follow_up(new, superseded=False, steered=False):
    """A later turn in the same chat: only what changed since the last turn. A reply or change
    request is the person's own words and nothing else, so it reads in the chat like a message
    typed there; the standing instructions are in the first message (``LATER``) and in every
    turn's context (``STANDING``). ``superseded``: the last attempt handed back a result that a
    newer message in the chat outran (Retry). ``steered``: a message was steered into the turn
    that handed its result back (``STEERED``), held on the card or failed."""
    if new:
        return "\n\n".join(c.body.strip() for c in new)
    return STEERED_RETRY if steered else SUPERSEDED if superseded else RETRY


# The board's own retry prompts: the only later prompts that are not the person's words, so the
# chat preview never shows them as something the person said (``chat_preview.entries``).
SUPERSEDED = ("Your last result came before a newer message in this chat was answered. Hand back "
              "a result that covers the newest message in this chat now.")
UPDATE_RESULT = ("Review what happened in this chat and hand back an updated result for the "
                 "message below. Do not perform writes or repeat completed work. Say what is "
                 "complete and what still needs checking.")
RETRY = ("Your last attempt at this task ended without handing anything back. Try the task "
         "again now.")
STEERED_RETRY = ("A message was steered into your last turn, so the board could not tell whether "
                 "your result covered it. Hand back a result that covers every message in this "
                 "chat now.")


def _submitted(conn, run_id, **fields):
    """Merge ``fields`` into the run's ``submit`` record, keeping what it already holds."""
    with board.write_txn(conn):
        run = board.get_run(conn, run_id)
        submit = dict((run.metadata or {}).get("submit") or {})
        submit.update({k: v for k, v in fields.items() if v is not None})
        _note(conn, run_id, submit=submit)


def settle_handback(conn, run_id, handback):
    if handback.get("kind") == ASK:
        return board.block_task(conn, run_id, kind="needs_input", reason=handback["text"],
                                choices=handback.get("choices"))
    return board.request_review(conn, run_id, handback["text"], files=handback.get("files"))


def conclude(conn, chats, run_id, session_id):
    """Settle the run with its handback once nothing in the chat can still answer after it: the
    board's prompt is in Hermes' store (or refused, or proven never taken), nothing but the
    handback's own turn waits, and no other prompt was claimed since (``chat.standing``). True
    once settled. Raises ``ChatUnavailable``."""
    metadata = board.get_run(conn, run_id).metadata or {}
    handback, submit = metadata.get("handback"), metadata.get("submit") or {}
    if not handback or not (submit.get("request") or metadata.get("typed")):
        return False
    if submit.get("request") and not (submit.get("admission") or submit.get("refused")) \
            and chats.account(session_id, [submit]):
        return False  # the board's prompt may still land after it
    # Its own turn may still be winding down; Accept waits for it to complete.
    if standing(chats.prompts(session_id), handback) not in ("current", "running"):
        return False
    return settle_handback(conn, run_id, handback)


def unaccounted(conn, task_id):
    """The task's board submits and popup messages (``says``, ``typed.send``) whose fate Hermes
    has not shown: no answer came, and they were not refused. A stop must account for each
    before it counts."""
    return [submit for m in ((r.metadata or {}) for r in board.list_runs(conn, task_id))
            for submit in (m.get("submit"), *(m.get("says") or ()))
            if (submit or {}).get("request") and not submit.get("admission")
            and not submit.get("refused")]


def may_have_prompted(run):
    metadata = run.metadata or {}
    submit = metadata.get("submit") or {}
    return bool(metadata.get("typed") or (submit.get("request") and not submit.get("refused")))


def board_requests(conn, task_id):
    """The request ids of every prompt the board sent in the task's chat."""
    return {m["submit"]["request"] for m in ((r.metadata or {}) for r in board.list_runs(
        conn, task_id)) if (m.get("submit") or {}).get("request")}


def said_requests(conn, task_id):
    """The request ids of every message the person sent from the task's popup (``says``)."""
    return {said["request"] for m in ((r.metadata or {}) for r in board.list_runs(
        conn, task_id)) for said in m.get("says") or () if said.get("request")}


def removed(conn, task_id):
    """The admission ids of the messages the person took back from the popup (``removed``)."""
    return {admission for r in board.list_runs(conn, task_id)
            for admission in (r.metadata or {}).get("removed") or ()}


def covered(conn, task_id):
    """The prompts in the task's chat (admission ids) some run already accounts for: its board
    prompt, the typed turn it followed, every prompt claimed when it handed back (``seen`` of its
    handback), and every prompt claimed when it ended (``seen``, written once the chat was quiet).
    A run settles only once nothing else in the chat waits, so a prompt none of these names came
    after the task last settled."""
    ids = set()
    for run in board.list_runs(conn, task_id):
        metadata = run.metadata or {}
        for key in ("submit", "typed"):
            if (metadata.get(key) or {}).get("admission"):
                ids.add(metadata[key]["admission"])
        ids.update(pair[0] for pair in (metadata.get("handback") or {}).get("seen") or ())
        ids.update(metadata.get("seen") or ())
    return ids


def superseding_message(prompts, handback, board_submits):
    """The newer human turn that left a previously completed handback stale, if proven."""
    if not handback or handback.get("kind") != FINISH or standing(prompts, handback) != "stale":
        return None
    last = newest(prompts)
    if (last is None or last["status"] != "terminal"
            or last.get("outcome") not in {"completed", "failed"}
            or not person(last) or last.get("request_id") in board_submits):
        return None
    last_claim = [last["admission_id"], last["generation"]]
    claim = handback["claim"]
    if last_claim in (handback.get("seen") or ()) or not any(
        p["admission_id"] == claim["admission"] and p["generation"] == claim["generation"]
        and p["status"] == "terminal" and p.get("outcome") == "completed" for p in prompts
    ):
        return None
    return last


def result_update_pin(session_id, prompt):
    return {"session_id": session_id, "admission_id": prompt["admission_id"]}


def _seen(prompts):
    return [p["admission_id"] for p in prompts if claimed(p)]


def typed_since(conn, task, prompts, *, include_failed=False):
    """Messages a person sent in the task's chat since the task last settled: not the board's
    own prompts, not Hermes waking the chat (a background process's notice), and covered by no
    run. Only those still to run or running, whose turn completed, or that a turn took and
    completed after (``steered``: a result that turn handed back earlier may not cover it); one
    withdrawn or interrupted before the board saw it changes nothing. One exception: a message
    steered into the turn of the result on the card after that result showed, which that turn
    took and then did not finish (``interrupted``). The result's own turn failed with the
    person's message in it, so the attempt that follows the message fails (``_advance``).

    A store from before the board followed typed turns has runs that ended without ``seen``: the
    first look counts everything that already ended in the chat as covered, once, so an old
    result is not replaced by a message answered before the upgrade."""
    runs = [r for r in board.list_runs(conn, task.id) if r.chat]
    latest = runs[-1] if runs else None
    if latest is not None and latest.ended_at is not None and not {
            "follows", "seen"} & set(latest.metadata or {}):
        _note(conn, latest.id, seen=[p["admission_id"] for p in prompts
                                     if p["status"] == "terminal"])
    known, requests = covered(conn, task.id), board_requests(conn, task.id)
    shown = (latest.metadata or {}).get("handback") if (
        task.status == "review" and latest is not None
        and latest.outcome == "review_requested") else None
    late = {p["admission_id"] for p in late_steers(prompts, shown)
            if fate(p) == "interrupted"} if shown else set()
    fates = ("completed", "steered", "failed") if include_failed else ("completed", "steered")
    return [p for p in prompts
            if person(p) and p.get("request_id") not in requests
            and p["admission_id"] not in known
            and (pending(p) or (claimed(p) and fate(p) in fates)
                 or p["admission_id"] in late)]


def last_answerable_message(conn, task_id, prompts):
    requests = board_requests(conn, task_id)
    return newest([p for p in prompts if person(p) and p.get("request_id") not in requests
                   and p["status"] == "terminal" and p.get("outcome") in {"completed", "failed"}])


def replacement_message(conn, task, prompts, admission_id):
    return next((p for p in typed_since(conn, task, prompts, include_failed=True)
                 if p["admission_id"] != admission_id), None)


def adopt(conn, chats, task, prompts=None):
    """A parked task (a question, a failed attempt or a result) whose chat has a message the
    person typed since it settled is running again: a new attempt follows that turn, and the
    agent's next handback (or, without one, its reply) lands on the card like a popup reply's.
    Returns the new run's id, or None. Raises ``ChatUnavailable`` (``ChatMissing``)."""
    if task is None or task.status not in board.FOLLOWED or not task.session_id:
        return None
    prompts = chats.prompts(task.session_id) if prompts is None else prompts
    fresh = typed_since(conn, task, prompts)
    if not fresh:
        return None
    first = fresh[0]
    return board.adopt_run(conn, task.id, {"admission": first["admission_id"],
                                           "text": said(first)[:4000]}, covered)


def typed_turn(chats, task, run):
    """The turn a followed run watches: the person's message it was made for."""
    return Turn(chats, task.session_id, None, 0, (run.metadata or {})["typed"]["admission"])


class Backend:
    """The store's operations (``board``) plus the runner of its turns."""

    def __init__(self, runner):
        self.runner = runner

    def __getattr__(self, name):
        return getattr(board, name)


class Runner:
    """Starts, watches and ends attempts for one store. All calls hold the admission lock."""

    def __init__(self, path, chats=None, cron=None):
        self.path = path
        self.chats = chats or Chats(path.parent.parent)
        self.cron = cron or LegacyCron()

    def start(self, conn, task_id, profile, *, reply=None, pickup=None, result_update=None):
        task = board.get_task(conn, task_id)
        if task is None or task.status not in {"ready", "todo"}:
            return None
        run_id = None
        if not (pickup or result_update):
            run_id = board.start_run(conn, task_id, profile)
            if run_id is None:
                return None
        comments = board.list_comments(conn, task_id)
        said = replies(comments)
        sent = {}

        def ready(chat_id, submit):
            nonlocal run_id
            # Before anything is sent: the submit is on record, so any process can account for
            # it, with the newest reply it carries. Those count as sent once Hermes' store shows
            # the prompt (``_sent_through``); a refused or never-taken one leaves them unsent.
            original = reply or result_update
            if original and chat_id not in self.chats.keys(original.session_id):
                raise ChatMissing("The original task chat is no longer available.")
            if pickup and not gate.enter_context(pickup.submitting):
                raise _DispatchHeld
            with board.write_txn(conn):
                if run_id is None:
                    run_id = board.start_run(conn, task_id, profile)
                    if run_id is None:
                        raise _DispatchHeld
                through = reply.comment.id if reply else max((c.id for c in said), default=0)
                sent.update(submit, through=0 if result_update else through)
                if result_update:
                    sent["result_update"] = result_update.admission_id
                    _note(conn, run_id, result_update={
                        "session_id": result_update.session_id,
                        "admission_id": result_update.admission_id,
                    }, submit=dict(sent))
                else:
                    _note(conn, run_id, submit=dict(sent))
            if result_update:
                # Hermes has no conditional prompt.submit. Check after local writes at the
                # gateway call boundary, including turns that arrived during start_run.
                try:
                    if chat_id not in self.chats.keys(result_update.session_id):
                        raise _DispatchHeld
                    prompts = self.chats.prompts(result_update.session_id)
                except ChatUnavailable as exc:
                    raise _DispatchHeld from exc
                replacement = replacement_message(conn, task, prompts, result_update.admission_id)
                if replacement:
                    raise _UpdateSuperseded(replacement)
                last = newest(prompts)
                if (any(pending(p) for p in prompts) or not last
                        or last["admission_id"] != result_update.last_admission):
                    raise _DispatchHeld

        def bind(chat_id, submit):
            # A new chat is the task's before its first prompt goes out, so the agent's first
            # handback finds the task. The conversation id starts as the chat's own id.
            with board.write_txn(conn):
                board.bind_chat(conn, task_id, chat_id, chat_id)
                conn.execute("DELETE FROM rk_pending_chat WHERE task_id=?", (task_id,))
            ready(chat_id, submit)

        try:
            refused = self.chats.approval_gap()
            if refused:
                raise ChatUnavailable(refused)
            request = uuid.uuid4().hex
            # The replies this turn carries: their files and pictures go with it.
            carried = []
            files = board.reply_files(conn, task_id)
            if result_update:
                if task.session_id != result_update.session_id:
                    raise ChatMissing("The original task chat is no longer linked.")
                text = result_update.prompt()
                options = dict(session_id=result_update.session_id, ready=ready)
            elif reply:
                if task.session_id != reply.session_id:
                    raise ChatMissing("The original task chat is no longer linked.")
                # Never fall back to a new chat or a retry prompt after the issuer gave up pickup.
                text, options = reply.comment.body, dict(session_id=reply.session_id, ready=ready)
                carried = [reply.comment]
            elif task.session_id and self.chats.exists(task.session_id):
                earlier = [r for r in board.list_runs(conn, task_id) if r.id != run_id]
                if pickup or not any(may_have_prompted(run) for run in earlier):
                    # A held first pickup bound this empty chat. An explicit Delegate can
                    # also release it, and must send the original task in that same chat.
                    text, carried = prompt(task, comments, files), said
                else:
                    seen = self._sent_through(conn, task, run_id)
                    superseded = earlier[-1].outcome == "review_requested"
                    steered = bool((earlier[-1].metadata or {}).get("steered"))
                    carried = [c for c in said if c.id > seen]
                    text = follow_up(carried, superseded, steered)
                options = dict(session_id=task.session_id, ready=ready)
            else:
                # No chat yet, or the person deleted it: a new one gets the whole task.
                board.bind_chat(conn, task_id, None, None)
                text, carried = prompt(task, comments, files), said
                options = dict(title=task.title, ready=bind, launch=self._launch_settings(task))
                saved = conn.execute("SELECT request FROM rk_pending_chat WHERE task_id=?",
                                     (task_id,)).fetchone()
                if pickup or saved:
                    options["creation"] = PendingChat(conn, task_id,
                                                      json.loads(saved[0]) if saved else None)
            held = board.held_files(conn, [c.id for c in carried if c.id in files])
            if any(item["data"] is None for item in held):
                raise ChatUnavailable("A file sent with a reply is no longer held.")
            if held:
                options["attachments"] = held
            # ready() enters the guard after session/model setup. Keep it through the
            # gateway's submit response, including a lost response.
            with ExitStack() as gate:
                try:
                    turn = self.chats.begin(text, request=request, **options)
                except ChatUnavailable:
                    if result_update and run_id is None:
                        return None  # Attach failed before ready() could record or send a prompt.
                    raise
        except _UpdateSuperseded as exc:
            return self.follow_result_update(conn, task, exc.prompt, unsent_run=run_id)
        except _DispatchHeld:
            if result_update and run_id is not None:
                # This exception came from ready(), before Hermes could receive the submit.
                with board.write_txn(conn):
                    _note(conn, run_id, submit=dict(sent, refused=True))
                    board.schedule_task(conn, task.id, expected_run_id=run_id)
                    board.unblock_task(conn, task.id)
            return None
        except ChatUnavailable as exc:
            if run_id is None:
                if isinstance(exc, NoReply):
                    return None  # No prompt went out. Session creation can be replayed exactly.
                run_id = board.start_run(conn, task_id, profile)
                if run_id is None:
                    return None
            if sent:  # Hermes answered the prompt with a refusal: it will never run.
                _note(conn, run_id, submit=dict(sent, refused=True))
            board.block_task(conn, run_id, kind="failed", reason="Hermes could not start the work.",
                             error=str(exc))
            return run_id
        _submitted(conn, run_id, admission=turn.admission)
        self._launch(run_id, turn)
        return run_id

    def follow_newer_result_update(self, conn, task, prompts, admission_id):
        """Follow a human turn in the existing chat without submitting a prompt."""
        if replacement := replacement_message(conn, task, prompts, admission_id):
            return self.follow_result_update(conn, task, replacement)
        return None

    def follow_result_update(self, conn, task, prompt, *, unsent_run=None):
        """Watch the person's newer turn in place of an update the board never sent."""
        pin = result_update_pin(task.session_id, prompt)
        typed = {"admission": pin["admission_id"], "text": said(prompt)[:4000]}
        if unsent_run is None:
            run_id = board.adopt_run(conn, task.id, typed, covered, result_update=pin)
        else:
            run_id = unsent_run
            _note(conn, run_id, submit=None, typed=typed, result_update=pin)
        if run_id:
            self._launch(run_id, typed_turn(self.chats, task, board.get_run(conn, run_id)))
        return run_id

    def _launch_settings(self, task):
        """This Mac's model and reasoning, with the model picked for this one task on top."""
        from reminders_kanban import agent_settings

        chosen = None
        try:
            chosen = agent_settings.task_launch(json.loads(task.launch)) if task.launch else None
            return agent_settings.launch(self.path.parent.parent, chosen)
        except Exception:
            logger.warning("reminders-kanban: agent settings could not be read", exc_info=True)
            return chosen

    def _sent_through(self, conn, task, run_id):
        """The newest reply an earlier prompt carried that reached the agent: Hermes' store shows
        that prompt claimed by a turn. One still queued when a pause withdrew it never ran, so its
        replies go out again, as do those of one Hermes refused (``rejected``). A prompt whose
        answer was lost is looked up by its request id (and its admission recorded)."""
        seen = 0
        for run in board.list_runs(conn, task.id):
            submit = (run.metadata or {}).get("submit") or {}
            if run.id == run_id or submit.get("refused") or submit.get("through", 0) <= seen:
                continue
            row = self.chats.admission(task.session_id, submit["request"])
            if row is None or not claimed(row) or row.get("outcome") == "rejected":
                continue  # never reached the agent (a gateway refusal settles ``rejected``)
            if not submit.get("admission"):
                _submitted(conn, run.id, admission=row["admission_id"])
            seen = submit["through"]
        return seen

    def _launch(self, run_id, turn):
        held = threading.Event()
        context = contextvars.copy_context()

        def work():
            with board.connect_closing(self.path) as conn, board.hold_run(conn, run_id):
                held.set()
                started = time.monotonic()
                while True:
                    run = board.get_run(conn, run_id)
                    if run is None or run.ended_at is not None \
                            or (run.metadata or {}).get("stop") == "pending":
                        return  # Handed back, failed, or stopped: a stop settles the chat.
                    if self._advance(conn, run, turn, time.monotonic() - started):
                        return
                    time.sleep(POLL)

        thread = threading.Thread(target=lambda: context.run(work), daemon=True,
                                  name=f"reminders-kanban-run-{run_id}")
        thread.start()
        held.wait(10)

    def _advance(self, conn, run, turn, waited, orphan=False):
        """One look at an open attempt. True once it is settled. Never starts anything."""
        failed = "The run ended without a result."
        try:
            status, error = turn.state()
            prompts = self.chats.prompts(turn.session_id)  # also: is the chat still there
            watched = next((p["status"] for p in prompts if p["admission_id"] == turn.admission),
                           None)
            if status == "unknown" and watched == "terminal":
                status, error = turn.state()  # Discard settled it between the two reads.
        except ChatMissing:
            return board.block_task(conn, run.id, kind="failed", reason=failed,
                                    error="The Hermes chat for this task was removed.") or True
        except ChatUnavailable:
            return False  # Hermes cannot say now (restarting): look again later.
        submit = (run.metadata or {}).get("submit") or {}
        if turn.admission and submit.get("request") and not submit.get("admission"):
            _submitted(conn, run.id, admission=turn.admission)
        if status in ("unconfirmed", *LIVE) or any(
                p["status"] in LIVE or p.get("outcome") == STEERING for p in prompts):
            # The board's prompt may still land or is running, or another turn in the chat (one
            # the person typed) may still hand back. Only Hermes' store ends the wait.
            if (run.metadata or {}).get("result_update") and status in ("unconfirmed", *LIVE):
                return False  # Hermes may still accept or finish this same update.
            if not (orphan and waited >= ORPHAN_LIMIT):
                return False
            return board.block_task(conn, run.id, kind="failed", reason=failed,
                                    error="Hermes stopped answering during this run.") or True
        handback = (run.metadata or {}).get("handback")
        verdict = standing(prompts, handback) if handback else None
        if verdict in ("current", "steered"):
            # ``steered``: the turn completed and only a steered message stands between this
            # result and the chat. The task holds it; the mark on the run makes Accept refuse it
            # and the card offer Retry, which asks for a result that covers that message.
            _note(conn, run.id, seen=_seen(prompts), **({"steered": True}
                                                        if verdict == "steered" else {}))
            settle_handback(conn, run.id, handback)
            return True
        if verdict in (None, "stale"):
            try:
                if self._refresh(conn, run, prompts):
                    return True
            except ChatUnavailable:
                return False  # Hermes cannot say now: look again later.
        typed = ((run.metadata or {}).get("typed") or {}).get("admission")
        shown = self._shown(conn, run) if typed else None
        steered = False
        if watched == "unknown":
            error = LOST_TURN
        elif typed and any(p["admission_id"] == typed and (
                fate(p) == "steered" or (fate(p) == "interrupted" and p in late_steers(
                    prompts, shown))) for p in prompts):
            # The message this attempt follows went into a turn that had already shown its
            # result. Only that, and the turn completed: this attempt holds the same result,
            # marked as above.
            if shown and standing(prompts, shown) == "steered":
                _note(conn, run.id, handback=shown, steered=True, seen=_seen(prompts))
                settle_handback(conn, run.id, shown)
                return True
            # Anything more (that turn did not finish, a newer message ran): it fails.
            error, steered = STEERED, True
        elif handback:
            # A newer message ran after it with nothing newer back, or Hermes cannot show it
            # answers the chat (a lost turn, a steer into its turn, a turn that did not finish).
            error = STALE if verdict == "stale" else UNPROVEN
            if verdict != "stale" and steered_into(prompts, handback):
                # Said in the person's terms, and kept on the run: its Retry asks for a result
                # that covers the steered message.
                error = REDIRECTED if handback.get("redirected") else STEERED
                steered = True
        with board.write_txn(conn):
            current = board.get_run(conn, run.id)
            if (current.metadata or {}).get("handback") != handback:
                return False
            fields = {"seen": _seen(prompts)}
            if steered:
                fields["steered"] = True
            newer = None
            if verdict == "stale" and watched != "unknown":
                newer = superseding_message(prompts, handback, board_requests(conn, run.task_id))
            elif watched != "unknown" and all(
                (current.metadata or {}).get(key) for key in ("typed", "result_update")
            ):
                last = newest(prompts)
                if last and not pending(last) and last == last_answerable_message(
                    conn, run.task_id, prompts
                ):
                    newer = last
            if verdict == "stale" and not (current.metadata or {}).get("result_update"):
                fields["result_update"] = None
            if newer:
                task = board.get_task(conn, run.task_id)
                fields["result_update"] = result_update_pin(task.session_id, newer)
                if not said(newer).strip():
                    error = RESULT_MESSAGE_MISSING
            _note(conn, run.id, **fields)
            board.block_task(conn, run.id, kind="failed", reason=failed,
                             error=error or "Hermes finished without handing back a result.")
        return True

    def _shown(self, conn, run):
        """The handback the card showed when this followed attempt began: the attempt before
        it, if that one ended with its result or question up. Else None."""
        earlier = [r for r in board.list_runs(conn, run.task_id) if r.id < run.id]
        last = earlier[-1] if earlier else None
        if last is None or last.outcome not in ("review_requested", "blocked"):
            return None
        return (last.metadata or {}).get("handback")

    def _refresh(self, conn, run, prompts):
        """A turn the person typed that ran last and ended without a handback (a quick question,
        "is it dry yet?"): its reply, as Hermes stored it, is the attempt's result. Only on
        Hermes' positive word, by the same rule as any handback (``chat.standing``): the turn
        completed, no other prompt is waiting, and it is the newest turn the chat ran. A message
        steered into that turn holds the reply for Retry, as it holds a handback (``_advance``).
        True once settled. Raises ``ChatUnavailable``."""
        last = newest(prompts)
        if (last is None or last.get("outcome") != "completed" or not person(last)
                or last.get("request_id") in board_requests(conn, run.task_id)):
            return False  # the board's own turn handed nothing back, or Hermes woke the chat
        text = self.chats.reply(last["admission_id"])
        if not text:
            return False
        reply = {"kind": FINISH, "text": text[:20000], "reply": True, "reply_validated": True,
                 "claim": {"admission": last["admission_id"], "generation": last["generation"],
                           "session": last["target_session_id"]},
                 "seen": sorted([p["admission_id"], p["generation"]] for p in prompts
                                if claimed(p))}
        verdict = standing(prompts, reply)
        if verdict not in ("current", "steered"):
            return False
        _note(conn, run.id, handback=reply, seen=_seen(prompts),
              **({"steered": True} if verdict == "steered" else {}))
        return settle_handback(conn, run.id, reply)

    def reconcile(self, conn):
        """Follow turns typed in task chats, and settle attempts nobody here waits on any more."""
        self._follow(conn)
        self._reconcile_chats(conn)
        self._drain_jobs(conn)

    def _follow(self, conn):
        """A parked task whose chat has a message the person typed since it settled runs again
        (``adopt``; the tool and the turn's hook may have done it first), and every followed
        attempt nothing here watches gets a watcher. Watching only reads Hermes: it never sends
        anything, so a new watcher after a restart is safe."""
        for task in board.list_tasks(conn):
            if not task.session_id:
                continue
            run_id = None
            if task.status in board.FOLLOWED:
                try:
                    run_id = adopt(conn, self.chats, task)
                except ChatUnavailable:
                    continue  # Hermes cannot say now, or the chat was deleted
            elif task.status == "running" and task.current_run_id:
                run_id = task.current_run_id
            run = board.get_run(conn, run_id) if run_id else None
            if (run is None or run.ended_at is not None or not (run.metadata or {}).get("typed")
                    or (run.metadata or {}).get("stop") or board.run_in_flight(conn, run.id)):
                continue
            self._launch(run.id, typed_turn(self.chats, board.get_task(conn, task.id), run))

    def _reconcile_chats(self, conn):
        """A turn whose runner died with its process (Hermes or the plugin restarted). Also a
        scheduled-job attempt from before chats whose job was never saved (the plugin stopped
        between creating it and saving its id); the sweep removes that job."""
        for (run_id,) in conn.execute(
                "SELECT id FROM task_runs WHERE ended_at IS NULL AND (chat=1 OR job_id IS NULL)"
        ).fetchall():
            if board.run_in_flight(conn, run_id):
                continue
            run = board.get_run(conn, run_id)
            task = board.get_task(conn, run.task_id)
            if (run.metadata or {}).get("typed"):
                continue  # a followed turn: ``_follow`` watches it
            if not run.chat:
                board.block_task(conn, run_id, kind="failed",
                                 reason="The run ended without a result.",
                                 error="Hermes never confirmed this run's job.")
                continue
            submit = (run.metadata or {}).get("submit") or {}
            if not (task and task.session_id and task.current_run_id == run_id
                    and submit.get("request")):
                # It died before sending anything.
                board.block_task(conn, run_id, kind="failed",
                                 reason="The run ended without a result.",
                                 error="Hermes restarted before this run handed back a result.")
                continue
            last = _CHECKED.get(run_id)
            if last is not None and time.monotonic() - last < ORPHAN_CHECK:
                continue
            _CHECKED[run_id] = time.monotonic()
            turn = Turn(self.chats, task.session_id, submit["request"], submit.get("epoch", 0),
                        submit.get("admission"))
            with board.hold_run(conn, run_id):
                if self._advance(conn, run, turn, board.now() - run.started_at, orphan=True):
                    _CHECKED.pop(run_id, None)

    def _drain_jobs(self, conn):
        """Scheduled jobs from before chats: settle their runs, remove them, and sweep leftover
        jobs this plugin made (``made_here``) once per process until Hermes lists none. A store
        that never ran a job is never swept."""
        pending = conn.execute(
            "SELECT id FROM task_runs WHERE job_id IS NOT NULL AND job_removed=0").fetchall()
        store = str(self.path)
        if store not in _SWEPT and not ran_jobs(conn):
            _SWEPT.add(store)
        if not pending and store in _SWEPT:
            return
        try:
            jobs = self.cron.jobs()
        except CronUnavailable:
            return
        if store not in _SWEPT:
            owned = {board.get_run(conn, run_id).job_id for (run_id,) in pending}
            try:
                for job_id, job in jobs.items():
                    if made_here(job) and job_id not in owned:
                        self.cron.remove(job_id)
            except CronUnavailable:
                pass  # Kept for the next pass.
            else:
                _SWEPT.add(store)
        for (run_id,) in pending:
            run = board.get_run(conn, run_id)
            job = jobs.get(run.job_id)
            in_flight = board.run_in_flight(conn, run_id)
            if run.ended_at is None:
                if job is not None and job.get("last_status") is None:
                    # Hermes runs the job in its own worker, which outlives a gateway restart:
                    # keep waiting. Never start it again; that could repeat work with effects.
                    if in_flight or board.now() - run.started_at < ORPHAN_LIMIT:
                        continue
                    self.cron.cancel(run.job_id, "No answer from Hermes")
                    error = "Hermes stopped answering during this run."
                elif job is None:
                    error = "The Hermes job for this run was removed."
                else:
                    error = (job.get("last_error")
                             or "Hermes finished without handing back a result.")
                board.block_task(conn, run_id, kind="failed",
                                 reason="The run ended without a result.", error=error)
            elif in_flight:
                continue  # Ended here (stop, pause or handback); the job is winding down.
            if job is not None:
                try:
                    self.cron.remove(run.job_id)
                except CronUnavailable:
                    continue  # Still listed: removed on a later pass.
            with board.write_txn(conn):
                conn.execute("UPDATE task_runs SET job_removed=1 WHERE id=?", (run_id,))
