"""The two tools a delegated run hands its outcome back with, and the guard that keeps task
chats off ``clarify``.

The chat is the task (``docs/adr/004-real-agent-chats.md``). A call counts from any turn in the
task's own chat while the task runs: one the board sent, one the person typed, or a subagent of
either. The chat comes from the conversation id Hermes passes the tool (stable across
compression), never from the arguments. The task is bound to a new chat before its first prompt
is sent, so the first handback always finds it.

Each handback is recorded on the run with where the chat is (``chat.mark``: the running turn it
came from and every prompt claimed so far), newest wins. It settles the task at once when only
its own turn still runs and the board's prompt is in Hermes' store. Otherwise a newer message is
still to be answered, so the task keeps running; once the chat is quiet the runner settles with
it if no other prompt was claimed since, or fails the attempt (``runner.conclude``,
``chat.standing``).

A message the person typed in the chat after the task settled (a question, a failed attempt or
a result) is a reply: the turn's ``pre_llm_call`` hook (``follow_turn``), or the handback itself,
takes the task back to running with an attempt that follows that turn (``runner.adopt``), so the
card says Working and the handback lands on it. The board's own pass does the same for a turn
the hook missed, and watches the attempt. A done, stopped or paused task's chat is a plain chat.
The hook also gives each turn of a followed chat the standing instructions (``runner.STANDING``)
as context, which Hermes adds to what the model reads, never to the chat.

A question may carry choices (``choices_of``), which settle with it into the question's event
and reach the board as quick replies; a malformed list is refused with how to fix the call.

The ``clarify`` guard (``guard_clarify``) wraps tool execution (Hermes' ``tool_execution``
middleware), inline, never as a ``pre_tool_call`` hook. Hermes runs that hook for every tool
call in every chat on a worker thread, refuses a call while the hook still runs for another call
with the same tool call id, and refuses every call for a minute after it runs slow. Task chats
share one gateway, so tasks handing back at once were refused (#201).

Calls from a scheduled job started before chats are matched by Hermes' record of the current
scheduled run (``ctx.current_cron_execution()``), so those attempts still finish. Anywhere else
(another chat, a task that is not running) the tools refuse.
"""

import fcntl
import json
import time
from contextlib import contextmanager

from reminders_kanban.execution import board, result_files
from reminders_kanban.execution.chat import ChatMissing, Chats, ChatUnavailable, mark, redirected
from reminders_kanban.execution.runner import ASK, FINISH, STANDING, _note, adopt, conclude

TOOLSET = "reminders_kanban"
OUTSIDE = "This tool only works inside a task started from Reminders."
HELD = ("Saved. More messages are waiting in this chat, so this is not final yet: answer them "
        "next, and hand back again if that changes your answer. Stop now.")
GONE = "This task was stopped or already handed back. Stop now."
# A done, stopped or paused task's chat is a plain chat: the agent answers the person in it.
CLOSED = ("This task isn't running on the person's board right now (it is done, stopped or "
          "paused), so this is a plain chat. If they asked you something, just answer them here.")
# How long a handback waits for the board's lock to follow a typed turn (a pass may hold it).
LOCK_WAIT = 5
BUSY = "Hermes could not say where this chat is just now. Call this tool again in a moment."

SCHEMAS = {
    FINISH: {
        "name": FINISH,
        "description": ("Hand back the result of a task started from Apple Reminders. Only "
                        "works inside that task's chat. Call once, when the work is done."),
        "parameters": {"type": "object", "properties": {"summary": {
            "type": "string",
            "description": ("What you did and the result, written as you would answer in a chat. "
                            "Plain language; Markdown (lists, tables, links) is shown formatted.")},
            # The limit is in words, not maxItems, for the same reason as choices below.
            "files": {"type": "array", "items": {"type": "string"},
                      "description": ("Absolute paths of files you made for the person, if "
                                      f"any (at most {result_files.LIMIT}). Each must exist.")}},
            "required": ["summary"]},
    },
    ASK: {
        "name": ASK,
        "description": ("Ask the person one question you need answered to finish a task "
                        "started from Apple Reminders, then stop. Only works inside that "
                        "task's chat."),
        "parameters": {"type": "object", "properties": {
            "question": {"type": "string", "description": "One clear question."},
            # The limits are in words, not schema keywords: Hermes checks a tool_call against
            # the schema first, and its generic refusal would hide choices_of's fix.
            "choices": {
                "type": "array", "items": {"type": "string"},
                "description": ("Optional, only for a real choice between a few answers: 2 to 6 "
                                "different short answers (up to 80 characters each) the person "
                                "can pick with one click. They can still type their own.")}},
            "required": ["question"]},
    },
}
# Quick replies (#155): what the ask tool accepts as choices.
FEWEST, MOST, LONGEST = 2, 6, 80


def _answer(ok, message):
    return json.dumps({"ok": ok, "message": message})


def choices_of(args):
    """The ask tool's optional ``choices``: ``(choices, None)``, with None when the call leaves
    them out, or ``(None, refusal)`` saying how to fix the call. Each choice is trimmed; no two
    may match ignoring case, since the person could not tell them apart."""
    if "choices" not in args:
        return None, None
    raw = args["choices"]
    fix = f" Ask again with 2 to {MOST} different short answers as choices, or without choices."
    if not isinstance(raw, list):
        return None, 'choices must be a list of strings, like ["Navy", "Teal"].' + fix
    if not FEWEST <= len(raw) <= MOST:
        return None, f"Give 2 to {MOST} choices, not {len(raw)}." + fix
    choices, seen = [], set()
    for number, choice in enumerate(raw, 1):
        text = choice.strip() if isinstance(choice, str) else ""
        if not 1 <= len(text) <= LONGEST:
            return None, (f"Choice {number} must be text of 1 to {LONGEST} characters." + fix)
        if text.casefold() in seen:
            return None, f'"{text}" is in choices twice. Each choice must be different.' + fix
        seen.add(text.casefold())
        choices.append(text)
    return choices, None


def handle(name, args, *, home, execution=None, conversation_id=None, session_id=None,
           chats=None):
    text = str((args or {}).get("summary" if name == FINISH else "question") or "").strip()
    if execution is None and not (conversation_id or session_id):
        return _answer(False, OUTSIDE)
    if not text:
        return _answer(False, "Say what you did." if name == FINISH else "Ask one question.")
    choices = None
    if name == ASK:
        choices, refusal = choices_of(args or {})
        if refusal:
            return _answer(False, refusal)
    try:
        files = result_files.checked((args or {}).get("files")) if name == FINISH else []
    except result_files.Refused as refused:
        return _answer(False, f"{refused}. Fix files and call this tool again.")
    path = board.path_for(home)
    if not path.exists():
        return _answer(False, OUTSIDE)
    with board.connect_closing(path) as conn:
        if execution is not None:
            run = board.run_for_job(conn, execution.job_id)
        else:
            task = board.task_for_chat(conn, conversation_id, session_id)
            if task is None:
                return _answer(False, OUTSIDE)
            chats = chats or Chats(home)
            if task.status in board.FOLLOWED and task.session_id:
                # A turn the person typed after the task settled: it is a reply.
                with _locked(home, LOCK_WAIT) as held:
                    if not held:
                        return _answer(False, BUSY)
                    try:
                        adopt(conn, chats, board.get_task(conn, task.id))
                    except ChatMissing:
                        return _answer(False, OUTSIDE)
                    except ChatUnavailable:
                        return _answer(False, BUSY)
                task = board.get_task(conn, task.id)
            elif task.status in ("done", "archived", "scheduled"):
                return _answer(False, CLOSED)
            run = (board.get_run(conn, task.current_run_id)
                   if task.status == "running" and task.current_run_id else None)
            if run is not None and run.chat:
                return _chat_handback(conn, chats, name, text, run, task.session_id, choices, files)
        if run is None:
            return _answer(False, GONE)
        if name == FINISH:
            done = board.request_review(conn, run.id, text[:20000], files=files)
        else:
            done = board.block_task(conn, run.id, kind="needs_input", reason=text[:4000],
                                    choices=choices)
    return _settled(name, done)


def _chat_handback(conn, chats, name, text, run, session_id, choices=None, files=None):
    """Record the handback with where the chat is, then settle with it if it answers the chat."""
    try:
        where = mark(chats.prompts(session_id))
    except ChatMissing:
        return _answer(False, OUTSIDE)
    except ChatUnavailable:
        return _answer(False, BUSY)
    handback = {"kind": name, **where, "text": text[:20000 if name == FINISH else 4000]}
    if choices:
        handback["choices"] = choices
    if files:
        handback["files"] = files
    with board.write_txn(conn):
        # A redirect the board already sent into this turn holds it as a steer does. Read in the
        # handback's own write, so one sent meanwhile marks the handback instead (``typed``).
        if redirected(handback, (board.get_run(conn, run.id).metadata or {}).get("redirects")):
            handback["redirected"] = True
        _note(conn, run.id, handback=handback)
    try:
        if conclude(conn, chats, run.id, session_id):
            return _settled(name, True)
    except ChatUnavailable:
        pass  # the runner settles it once Hermes can say
    if board.get_run(conn, run.id).ended_at is not None:
        return _answer(False, GONE)  # stopped meanwhile
    return _answer(True, HELD)


def _settled(name, done):
    if not done:
        return _answer(False, GONE)
    if name == FINISH:
        return _answer(True, "Handed back. The person will review it. Stop now.")
    return _answer(True, "Question sent. Stop now; the task resumes after the answer.")


@contextmanager
def _locked(home, wait):
    """The board's lifecycle lock (``Admission.serialized``), waited on for up to ``wait``
    seconds: True once held, False if a pass held it all that time."""
    path = board.path_for(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    ends = time.monotonic() + wait
    with open(str(path) + ".rk-admission.lock", "a") as lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= ends:
                    yield False
                    return
                time.sleep(0.05)
        yield True


def task_of_turn(conn, chats, session_id):
    """The task whose chat a turn runs in, from the session id Hermes gives ``pre_llm_call``:
    the task's own chat, or a segment compression continued it in (``chat.keys``). A ``/new`` or
    ``/branch`` chat is another conversation and belongs to no task."""
    task = board.task_for_chat(conn, None, session_id)
    if task is not None:
        return task
    try:
        parent = chats.parent(session_id)
    except ChatUnavailable:
        return None
    if not parent:
        return None  # not a continuation of anything
    for task in board.list_tasks(conn):
        if task.session_id and task.status in ("running", *board.FOLLOWED):
            try:
                if session_id in chats.keys(task.session_id):
                    return task
            except ChatUnavailable:
                continue
    return None


def follow_turn(*, home, session_id, chats=None):
    """``pre_llm_call``: a turn starting in a task's chat. While the board follows the task
    (running, or parked on a question, a failed attempt or a result), the turn gets the standing
    instructions as context; on a parked task the turn is the person's reply, so the task runs
    again (``runner.adopt``) and the card says Working now. The lock is only tried: a pass
    holding it adopts the turn itself. Never for a done, stopped or paused task."""
    if not session_id:
        return None
    path = board.path_for(home)
    if not path.exists():
        return None
    chats = chats or Chats(home)
    with board.connect_closing(path) as conn:
        task = task_of_turn(conn, chats, session_id)
        if task is None or task.status not in ("running", *board.FOLLOWED):
            return None
        if task.status in board.FOLLOWED:
            with _locked(home, 0) as held:
                if held:
                    try:
                        adopt(conn, chats, board.get_task(conn, task.id))
                    except ChatUnavailable:
                        pass  # the board's pass follows it once Hermes can say
    return {"context": STANDING}


def guard_clarify(tool_name, *, home, session_id=None, conversation_id=None):
    """A running task's chat asks through ``reminders_kanban_ask``: ``clarify`` would wait for
    a viewer who is not there, then fail. The refusal the model reads instead, or None."""
    if tool_name != "clarify" or not (session_id or conversation_id):
        return None
    path = board.path_for(home)
    if not path.exists():
        return None
    with board.connect_closing(path) as conn:
        task = board.task_for_chat(conn, conversation_id, session_id)
    if task is None or task.status != "running":
        return None
    return (f"Nobody is watching this chat. Ask the person with the {ASK} tool through tool_call "
            "instead, then stop.")


def register(ctx):
    from hermes_constants import get_hermes_home

    for name, schema in SCHEMAS.items():
        def handler(args, _name=name, **kwargs):
            # Read at call time: the calling chat's own profile home.
            return handle(_name, args, home=get_hermes_home().resolve(),
                          execution=ctx.current_cron_execution(),
                          conversation_id=kwargs.get("conversation_id"),
                          session_id=kwargs.get("session_id"))

        ctx.register_tool(name=name, toolset=TOOLSET, schema=schema, handler=handler,
                          description=schema["description"])

    def tool_execution(tool_name=None, args=None, next_call=None, session_id=None,
                       conversation_id=None, **_):
        try:
            refusal = guard_clarify(tool_name, home=get_hermes_home().resolve(),
                                    session_id=session_id, conversation_id=conversation_id)
        except Exception:
            refusal = None  # A guard must never break the turn.
        return json.dumps({"error": refusal}) if refusal else next_call(args)

    ctx.register_middleware("tool_execution", tool_execution)

    def pre_llm_call(session_id=None, **_):
        try:
            return follow_turn(home=get_hermes_home().resolve(), session_id=session_id)
        except Exception:
            return None  # Following the chat must never break the turn.

    ctx.register_hook("pre_llm_call", pre_llm_call)
