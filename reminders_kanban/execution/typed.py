"""Messages the person sends into a task's chat from its popup (task chat parity, slice 1).

A popup message is a message typed in the task's chat (ADR 004): one ordinary prompt from the
person, sent the way Desktop's composer sends it and queued behind the running turn. It is the
person's, never a board prompt: the board follows it like one typed in Desktop, a stop withdraws
and counts it, and Remove takes it back while it waits.

- Send runs under the board's lock (``Admission.serialized``) and rereads the task there: a task
  stopped, stopping, paused, finished or without a chat refuses it. A stop records its request
  under the same lock, so nothing is sent once a stop was asked for.
- The request id is the board's own (``PREFIX`` and the popup's key): the same key with the same
  words is one message however often it is retried, and other words under it are refused.
- It attaches as a board turn does (``Chats.say``): it goes in under the id Hermes answers for
  the chat, which must be of the chat's own compression lineage. Before it goes out, the board
  records it on the task's run (``says``: its request, Hermes' owner epoch, that id as its
  ``segment`` and a digest of its words), then marks it with its admission once Hermes answers.
  One whose answer was lost stays unaccounted (``runner.unaccounted``) until Hermes shows it or
  restarts, so a stop waits for it as it waits for a board prompt.
- A retry first looks the request up in the chat's own compression lineage, and answers the
  message Hermes has. Otherwise it goes out again only when Hermes answers the id the first try
  went to (Hermes keeps one admission per request id there). When it answers another, the retry
  sends nothing and answers ``unconfirmed``: an uncertain send is never retargeted.
- Remove (``withdraw``) takes back one waiting message a person sent in this chat (from the
  popup or from Desktop), never a board prompt or Hermes waking the chat. It is recorded on the
  run (``removed``) before Hermes is asked, so a stop never counts it as one it withdrew.
- Steer (``steer``) hands one such waiting message to the turn Hermes is running now, under the
  same lock and for the same messages as Remove. Hermes decides whether it can (``row`` offers
  it only where Hermes' own rule would take it), and keeps the whole record: the message is
  ``steering`` in its store until the turn takes it, and back in its queue place if the turn
  ended first. Where the message is is never recorded on the run, so a stop reads the truth from
  Hermes: a steer the turn took ends with that turn, one it never took is withdrawn and counted
  with the queue. A steer already made is never sent again: asked again, it answers what Hermes'
  record shows of that transfer. Hermes would take a repeat for a message back in its queue as a
  new steer, into whichever turn runs by then, so that takes a press on the row once it waits
  again. Each press carries its own key and is written on the run (``steers``) with the turn
  running then, so the same request arriving again is never taken for a new press.
- Hermes cannot be told which turn a steer is for. So a row offered Steer names the turn it was
  offered under (``turn``), the press carries that back, and it is compared with the turn running
  when the press is read and again right before the steer is sent (``Chats.steer``'s
  ``still``). A press without it, or under a turn that is over, is refused with nothing sent,
  and the refusal carries the row as it is now (``Refused.message``).
- While the board's store does not say Hermes has the prompt the task's open attempt began
  with, the popup changes nothing in the chat: a send is refused ``not_yet`` with nothing on
  record, and so are Edit and Steer. The person's words never go in ahead of the task's own.
  A task Hermes has not started (it waits for a start or a free slot, or its chat is not bound
  yet) takes no message at all: ``closed``. Typing before Hermes starts is not built (#254).
- Nothing from the popup changes what Hermes works on while a check-off the workflows
  recognized stands (``TaskControl.checked_off``): ``closed``. Both this and the attempt's own
  prompt are read when the task is (``_clear``) and again from the store right before the
  call to Hermes goes out (``_still``).
- Edit (``edit``) changes the words of one waiting message, through Hermes' own
  ``prompt.replace_queued`` (``Chats.replace``): the old admission is cancelled and the new
  words wait at the back, in one write. Each edit has its own key, which is the new
  message's key, so the same edit asked again answers the message it made. It is recorded on
  the run before Hermes is asked (the new words under ``says`` with ``replaces``, the old
  admission under ``removed``), and undone when Hermes names a refusal.
- One table says what a row offers (``CAN``, by row state).
- Files and pictures go with a message as Desktop's composer sends them (ticket 07): the popup
  sends their bytes, ``checked`` sees to them here (``ATTACH_LIMIT``, ``ATTACH_BYTES``,
  ``ATTACH_TOTAL``, a picture by its bytes) and ``Chats.say`` stages them, never reading a path
  from the request. The digest a send is recorded with covers them (kind, name and SHA-256, in
  their order), so the same key with other attachments is ``conflict``; words alone keep the
  digest they always had. The record also keeps the references the first try staged files
  under (``refs``), and a retry sends exactly those again. A row lists what its message carries
  (``attachments``). Neither Edit nor Steer is offered for one, and both refuse it
  (``unsupported``): the box edits words, so saving would drop them, and a steer reaches the turn
  as bare words, where Hermes reads no file reference and takes no picture.

- Redirect (``redirect``, ticket 09) sends typed words into the turn Hermes is running now, as
  Desktop's Redirect does: the turn goes on with them as the person's correction. Only the turn
  the popup showed takes them (Hermes is asked with its generation), and where it would not,
  they go into the queue under the same key, as Desktop's fallback does. Each press is written
  on the run (``redirects``) before Hermes is asked, and answered from there when the key comes
  again: Hermes keeps no receipt of a redirect, so nothing is ever sent twice on a guess. Queue
  and Redirect share the key: a send under a key a redirect used answers that press (``WentIn``
  for one that went in, ``unconfirmed`` while it is unknown, ``conflict`` for other words). Only
  Hermes saying the words were not delivered (``delivered: false``) or a named refusal queues
  them; any other answer is ``unconfirmed``. A turn that waits on the person (``blocked``) is
  never redirected: the words are queued, as Desktop queues behind a blocking prompt.

Refusals (``Refused.reason``): ``invalid`` (a malformed key or text), ``closed`` (the task takes
no message now), ``conflict`` (other words under a key already used), ``unconfirmed`` (it may have
reached Hermes: retry a send with the same key; for a steer, the next chat read says), ``gone``
(no such waiting message, or the chat was deleted), ``full`` (Hermes refused it), ``not_yours``
(not a message a person sent) and ``unavailable`` (Hermes could not be reached; nothing was sent).
``not_yet``: Hermes does not show the prompt the task's attempt began with yet, so nothing was
sent or written down. ``moved``: a send from a slash command named a chat the task is no longer
bound to (``chat_commands``).
A steer is ``unconfirmed`` after no answer, or an error that can follow the commit
(``storage_unavailable``), while Hermes' record still shows it waiting. Remove adds ``steering``
(the message is being steered into the running turn, and may yet wait again). Steer adds
``started`` (Hermes is already running it), ``idle`` (no turn runs, so it is next anyway),
``not_now`` (the turn ended, or was not ready, before it took it, or is not the one the row was
shown under: it waits in its place) and ``unsupported`` (more than plain text, files or
pictures).
Edit adds ``started`` (Hermes took the message first; the refusal carries the row as it is
now), ``steering``, and ``unsupported`` (more than plain text, files or pictures, or a Hermes
older than 0.23.4, which has no ``prompt.replace_queued``).
A send with attachments is ``invalid`` when they break a limit or a picture is not one by its
bytes, also when Hermes refuses to stage one.
"""

import base64
import binascii
import hashlib
import json
import re
import time

from reminders_kanban.execution import board, runner
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution.chat import (
    ChatMissing,
    ChatUnavailable,
    Moved,
    NoReply,
    NotAttached,
    TooLate,
)
from reminders_kanban.execution.stop import progress

PREFIX = "reminders-kanban-typed:"
KEY = re.compile(r"[A-Za-z0-9_-]{8,64}")
LIMIT = 4000
# What one message may carry (Desktop's own limits: Hermes admits at most 10 pictures, 25 MB
# each), and in all, so one request stays well under Hermes' inbound media cap (128 MB).
ATTACH_LIMIT = 10
ATTACH_BYTES = 25 << 20
ATTACH_TOTAL = 50 << 20
NAME_LIMIT = 255
# The pictures Hermes admits, by their first bytes (``session_ingress_media.sniff_image_mime``).
PICTURES = ((b"\x89PNG\r\n\x1a\n", ".png"), (b"\xff\xd8\xff", ".jpg"), (b"GIF87a", ".gif"),
            (b"GIF89a", ".gif"))
_DATA_URL = re.compile(r"data:([^;,]*)(?:;[^;,=]+=[^;,]+)*;base64,(.*)", re.DOTALL)
_NAME = re.compile(r"[^/\\\x00-\x1f\x7f]+")
# How long a send or remove may keep the board's lock: every gateway call gets only what is left.
WAIT = 15
# A task takes a message while it works, and in the states a message typed in its chat takes it
# back to working (``board.FOLLOWED``).
OPEN = ("running", *board.FOLLOWED)
STATES = {"queued": "queued", "started": "running", "unknown": "lost",
          chat_module.STEERING: "steering"}
# One waiting message is one row, and its state says what can be done with it (``can``): the
# popup shows exactly these controls. ``queued``: it waits in Hermes' queue (Steer only under a
# running turn, Edit only where Hermes serves it: ``row``). ``steering``: Hermes is handing it
# to the running turn.
CAN = {"queued": ("edit", "steer", "remove"), "steering": ()}
# Hermes' own refusals of a steer (``prompt.steer_queued``), as the popup is told them.
STEER_REFUSALS = {"admission_started": "started", "unsupported_control": "unsupported",
                  "session_idle": "idle", "steer_unavailable": "not_now"}
# And of an edit (``prompt.replace_queued``). A Hermes from before the verb cannot edit.
EDIT_REFUSALS = {"admission_started": "started", "unsupported_control": "unsupported",
                 "admission_conflict": "conflict", "unknown method": "unsupported",
                 "queue_full": "full"}
# An edit Hermes refused because the message no longer waited in the queue (``admission_started``),
# named by what the message is doing when it is read again: back in the queue (a steer the turn
# never took), still on its way into the turn, or started. Anything else has ended: ``gone``.
EDIT_RACES = {"queued": "not_now", chat_module.STEERING: "steering", "started": "started",
              "unknown": "started"}


class Refused(Exception):
    """A send, remove or steer that did not happen, or may not have: ``reason`` says which.
    ``message`` is the message as it is now, when the refusal read it (a steer whose turn is
    over)."""

    def __init__(self, reason, message=None):
        super().__init__(reason)
        self.reason, self.message = reason, message


class WentIn(Exception):
    """A send under a key a Redirect already put into its turn: nothing was sent again.
    ``answer`` is that redirect's own answer (``_went_in``)."""

    def __init__(self, answer):
        super().__init__("redirected")
        self.answer = answer


class _Shut(Exception):
    """The store said no right before a call to Hermes went out (``_still``): nothing was
    written for it, and nothing was sent."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def key_of(request):
    """The popup key a request id carries, or None for a message sent anywhere else."""
    request = str(request or "")
    return request[len(PREFIX):] if request.startswith(PREFIX) else None


def _digest(text, attachments=()):
    if not attachments:
        return hashlib.sha256(text.encode()).hexdigest()[:16]
    said = [text, [[item["kind"], item["name"], item["sha"]] for item in attachments]]
    return hashlib.sha256(json.dumps(said).encode()).hexdigest()[:16]


def _picture(data):
    """A picture's extension by its bytes, or None for anything Hermes does not admit."""
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return next((ext for head, ext in PICTURES if data.startswith(head)), None)


def checked(items):
    """The files and pictures a send carries, checked and in their order: ``[{"kind", "name",
    "filename", "data", "sha"}]``. ``data`` is the base64 ``data:`` URL as sent, decoded here
    only to be checked and digested; nothing names a path. A picture is one Hermes admits by its
    bytes, and goes to Hermes under a name with their extension. Raises ``Refused("invalid")``."""
    if items is None:
        return []
    if not isinstance(items, list) or len(items) > ATTACH_LIMIT:
        raise Refused("invalid")
    out, total = [], 0
    for item in items:
        if not isinstance(item, dict) or set(item) != {"kind", "name", "data"}:
            raise Refused("invalid")
        kind, name, data = item["kind"], item["name"], item["data"]
        if kind not in ("image", "file") or not isinstance(name, str) \
                or not isinstance(data, str) or len(name) > NAME_LIMIT \
                or not _NAME.fullmatch(name) or not name.strip() or name.strip(".") == "":
            raise Refused("invalid")
        url = _DATA_URL.fullmatch(data)
        if url is None or len(url.group(2)) > 4 * ((ATTACH_BYTES + 2) // 3):
            raise Refused("invalid")
        try:
            raw = base64.b64decode(url.group(2), validate=True)
        except (binascii.Error, ValueError):
            raise Refused("invalid") from None
        total += len(raw)
        if not raw or len(raw) > ATTACH_BYTES or total > ATTACH_TOTAL:
            raise Refused("invalid")
        filename = name
        if kind == "image":
            ext = _picture(raw)
            if ext is None:
                raise Refused("invalid")
            stem, dot, suffix = name.rpartition(".")
            same = dot and "." + suffix.lower() in {ext, ".jpeg" if ext == ".jpg" else ext}
            filename = name if same else f"{stem if dot else name}{ext}"
        out.append({"kind": kind, "name": name, "filename": filename, "data": data,
                    "sha": hashlib.sha256(raw).hexdigest()})
    return out


def row(prompt, turn=None):
    """One message as the popup shows it, by Hermes' own record of it (``chat.fate``):
    ``queued`` (it can still be removed, and steered into the running turn when ``turn`` names
    it), ``steering`` (Hermes is handing it to the running turn), ``running``, ``lost`` (Hermes
    lost track of its turn) or ``ended``. A row offered Steer carries that ``turn``, which the
    press sends back (``steer``). What a row can do is its state's (``CAN``)."""
    state = STATES.get(chat_module.fate(prompt), "ended")
    steer = state == "queued" and turn is not None
    carried = chat_module.attachments(prompt)
    words = chat_module.said(prompt)
    skill = chat_module.invoked(words)  # shown as the /skill words typed: never edited as them
    offered = {"steer": steer, "edit": chat_module.plain(prompt) and not skill and not carried}
    text = chat_module.references(words)[1] if carried else skill or words
    return {"id": prompt.get("admission_id"), "key": key_of(prompt.get("request_id")),
            "text": text, "state": state,
            "can": [control for control in CAN.get(state, ()) if offered.get(control, True)],
            **({"attachments": carried} if carried else {}),
            **({"turn": turn} if steer else {})}


def running_turn(prompts, segment):
    """The turn running in this segment of the chat, as a row names it (its admission and
    generation: Hermes gives every turn of a segment the next generation), or None."""
    return next((f"{p['admission_id']}:{p.get('generation')}" for p in prompts
                 if p["status"] == "started" and p.get("target_session_id") == segment), None)



def _into(prompt, prompts):
    """The turn Hermes would take this waiting message into now, or None where it would not
    (``chat.steerable``), or where its files would not go with it: Hermes hands a steer's words
    to the turn as they are, and only a turn's own message has its file references read."""
    return running_turn(prompts, prompt.get("target_session_id")) \
        if chat_module.steerable(prompt, prompts) and not chat_module.attachments(prompt) \
        else None


def waiting(prompts, requests):
    """The messages a person sent in the chat that have not run, oldest first: what the popup
    lists above its composer. Each still waiting says what can be done with it (``can``). One
    being steered into the running turn stays listed, with nothing to do on it, until Hermes
    settles that admission with the turn: taken (``steered``), ended with it, or queued again.
    Words in the thread never say which message they were, so they are no evidence. Never the
    board's own prompts (``requests``) or Hermes waking the chat."""
    return [row(p, _into(p, prompts))
            for p in sorted(prompts, key=lambda p: p.get("seq", 0))
            if chat_module.person(p) and p.get("request_id") not in requests
            and chat_module.fate(p) in ("queued", chat_module.STEERING)]


def _listed(chats, session_id, found):
    """A sent message as the chat read lists it then (``waiting``): offered Steer under the
    running turn where Hermes would take it now, so Steer from the popup's box goes straight to
    the steer route. None offered when Hermes' store cannot be read for it."""
    try:
        prompts = chats.prompts(session_id, pending_only=True)
    except ChatUnavailable:
        prompts = []
    return row(found, _into(found, prompts))


def _queued(admitted, key, text, carried=()):
    """A message Hermes just took, when its store could not be read back: it waits. Never
    offered Steer: the next chat read says whether a turn would take it, nor Edit with
    attachments."""
    held = ([{"kind": "file", "name": item["name"]} for item in carried if item["kind"] == "file"]
            + [{"kind": "image"} for item in carried if item["kind"] == "image"])
    return {"id": admitted, "key": key, "text": text, "state": "queued",
            "can": [control for control in CAN["queued"]
                    if control != "steer" and not (held and control == "edit")],
            **({"attachments": held} if held else {})}


def _stopping(admission, conn, task_id):
    return any(progress(admission.kb, conn, run) == "stopping"
               for run in board.list_runs(conn, task_id))


def _open(admission, conn, task_id):
    """The task, read under the board's lock, when a message may go into its chat now."""
    task = board.get_task(conn, task_id)
    if task is None or not task.session_id or task.status not in OPEN:
        raise Refused("closed")
    if _stopping(admission, conn, task_id):
        raise Refused("closed")
    return task


def _attempt(conn, task):
    """The task's open attempt in a chat, or None."""
    run = board.get_run(conn, task.current_run_id) if task.current_run_id else None
    return run if run is not None and run.chat and run.ended_at is None else None


def _unconfirmed(conn, task):
    """The task's open attempt while the board's store does not say Hermes has the prompt it
    began with, else None: its admission is on record, or a message the person typed began the
    turn (``runner.adopt``). A task with no open attempt has nothing to wait for."""
    run = _attempt(conn, task) if task is not None else None
    metadata = (run.metadata or {}) if run is not None else {}
    if run is None or metadata.get("typed") or (metadata.get("submit") or {}).get("admission"):
        return None
    return run


def _clear(chats, conn, task):
    """Refuse what would change what Hermes works on for the task when the board's own record
    says it must not: ``closed`` while a check-off the workflows recognized stands, and
    ``not_yet`` while Hermes does not show the prompt the task's open attempt began with. A
    prompt whose answer was lost is looked up, and its admission written down."""
    if board.checked_off(conn, task.id):
        raise Refused("closed")
    run = _unconfirmed(conn, task)
    if run is None:
        return
    submit = (run.metadata or {}).get("submit") or {}
    if submit.get("request") and not submit.get("refused"):
        try:
            found = chats.find(task.session_id, request=submit["request"])
        except ChatMissing:
            raise Refused("gone") from None
        except ChatUnavailable:
            raise Refused("unavailable") from None
        # Only one Hermes may still run, or ran: a prompt it turned away began nothing.
        if found is not None and (chat_module.pending(found) or (
                chat_module.claimed(found) and found.get("outcome") != "rejected")):
            runner._submitted(conn, run.id, admission=found["admission_id"])
            return
    raise Refused("not_yet")


def _still(conn, task_id):
    """``_clear`` again from the store alone, right before a call to Hermes goes out: a tick of
    the workflows takes no lock, so a check-off can be recognized while the call attaches."""
    if board.checked_off(conn, task_id):
        raise _Shut("closed")
    if _unconfirmed(conn, board.get_task(conn, task_id)) is not None:
        raise _Shut("not_yet")


def _latest(conn, task):
    """The run a message is recorded on: the open one, else the task's latest chat run."""
    if task.current_run_id:
        return task.current_run_id
    runs = [run for run in board.list_runs(conn, task.id) if run.chat]
    if not runs:
        raise Refused("closed")
    return runs[-1].id


def _record(conn, task_id, request):
    """``(run_id, record)`` of an earlier try under this request, or ``(None, None)``."""
    for run in reversed(board.list_runs(conn, task_id)):
        for said in (run.metadata or {}).get("says") or ():
            if said.get("request") == request:
                return run.id, said
    return None, None


def _keep(conn, run_id, request, record=None, **fields):
    """Write ``record`` for this request on the run (replacing an earlier try), or merge
    ``fields`` into the one there."""
    with board.write_txn(conn):
        says = list((board.get_run(conn, run_id).metadata or {}).get("says") or [])
        at = next((i for i, said in enumerate(says) if said.get("request") == request), None)
        new = record if record is not None else {**(says[at] if at is not None else {}), **fields}
        if at is None:
            says.append(new)
        else:
            says[at] = new
        runner._note(conn, run_id, says=says)


def _removed(conn, run_id, message_id, keep=True):
    with board.write_txn(conn):
        removed = [m for m in (board.get_run(conn, run_id).metadata or {}).get("removed") or []
                   if m != message_id]
        runner._note(conn, run_id, removed=[*removed, message_id] if keep else removed)


def _said(key, text, carried=()):
    """Words with nothing else must say something; with attachments they may be none."""
    if not isinstance(key, str) or not KEY.fullmatch(key):
        raise Refused("invalid")
    if not isinstance(text, str) or len(text) > LIMIT or not (text.strip() or carried):
        raise Refused("invalid")


def send(admission, task_id, *, key, text, attachments=None, chat=None):
    """Send ``text`` to the task's agent as the person's message, with the files and pictures
    ``attachments`` carries (``checked``). Returns it as the chat read lists it
    (``_listed``). Raises ``Refused``."""
    carried = checked(attachments)
    _said(key, text, carried)
    with admission.serialized() as conn:
        return _send(admission, conn, task_id, key, text, time.monotonic() + WAIT, carried, chat)


def _send(admission, conn, task_id, key, text, deadline, carried=(), chat=None):
    """``send`` under the board's lock (``conn``), within ``deadline``."""
    request, digest = PREFIX + key, _digest(text, carried)
    chats = admission.runner.chats
    _, press = _redirected(conn, task_id, key)
    if press is not None:
        # A Redirect used this key: the same words only, and never sent again once they may be
        # in its turn. A press Hermes never got, or one that went into the queue, leaves the key
        # to that one queued message.
        if press.get("digest") != digest:
            raise Refused("conflict")
        if press.get("status") == "redirected":
            raise WentIn(_went_in(press, text))
        if press.get("status") == "sending":
            raise Refused("unconfirmed")
    run_id, record = _record(conn, task_id, request)
    if record is not None and record.get("digest") != digest:
        raise Refused("conflict")
    uncertain = record is not None and not record.get("refused")
    task = board.get_task(conn, task_id)
    if chat is not None and board.chat_of(task) not in (None, chat):
        raise Refused("moved")
    try:
        # It may be in Hermes already. Answered before the task is asked whether it takes a
        # message now: one Hermes has is never "not sent", even once the task stopped.
        if uncertain and task is not None and task.session_id:
            found = chats.find(task.session_id, request=request)
            if found is not None:
                if found.get("admission_id") != record.get("admission"):
                    _keep(conn, run_id, request, admission=found["admission_id"])
                return _listed(chats, task.session_id, found)
    except ChatMissing:
        raise Refused("gone") from None
    except ChatUnavailable:
        raise Refused("unavailable") from None
    task = _open(admission, conn, task_id)
    try:
        _clear(chats, conn, task)
    except Refused as refused:
        # A try that may still land is not "not sent yet": the same key asks again.
        raise Refused("unconfirmed" if uncertain and refused.reason == "not_yet"
                      else refused.reason) from None
    target = run_id if record is not None else _latest(conn, task)
    out = []

    def ready(submit):
        with board.write_txn(conn):
            _still(conn, task_id)
            _keep(conn, target, request, {**submit, "digest": digest})
        out.append(submit)

    try:
        admitted = chats.say(task.session_id, text, request, ready=ready, deadline=deadline,
                             segment=record.get("segment") if uncertain else None,
                             attachments=carried,
                             refs=record.get("refs") if uncertain else None)
    except _Shut as shut:
        raise Refused("unconfirmed" if uncertain and shut.reason == "not_yet"
                      else shut.reason) from None
    except Moved:
        raise Refused("unconfirmed" if uncertain else "unavailable") from None
    except NotAttached as exc:
        # Hermes would not stage one before anything was submitted: a first try sent
        # nothing; a retry says nothing of the first try, which may still land.
        if uncertain:
            raise Refused("unconfirmed") from None
        raise Refused("unavailable" if "storage_unavailable" in str(exc)
                      else "invalid") from None
    except ChatUnavailable as exc:
        if out and not uncertain and "admission_conflict" not in str(exc):
            # Hermes answered: nothing landed (or no time was left to send it at all). A
            # retry's refusal says nothing of the first try, which may still land, so that
            # one stays unaccounted.
            _keep(conn, target, request, refused=True)
        elif out and uncertain and "admission_conflict" not in str(exc):
            # The retry itself landed nothing, so only the first try is still open: its own
            # record (and Hermes' owner epoch then) is what a stop accounts for.
            _keep(conn, target, request, record)
        if "admission_conflict" in str(exc):
            raise Refused("conflict") from None
        if isinstance(exc, ChatMissing):
            raise Refused("gone") from None
        # A retry that fails says nothing of the first try, which may still land.
        if uncertain:
            raise Refused("unconfirmed") from None
        raise Refused("full" if out and not isinstance(exc, TooLate)
                      else "unavailable") from None
    if admitted is None:
        raise Refused("unconfirmed")
    _keep(conn, target, request, admission=admitted)
    try:
        found = chats.find(task.session_id, admission=admitted)
    except ChatUnavailable:
        found = None
    return _listed(chats, task.session_id, found) if found \
        else _queued(admitted, key, text, carried)


def withdraw(admission, task_id, message_id):
    """Take back one message a person sent in the task's chat while it still waits. Raises
    ``Refused``."""
    if not isinstance(message_id, str) or not message_id:
        raise Refused("gone")
    chats = admission.runner.chats
    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        task = _open(admission, conn, task_id)
        try:
            found = chats.find(task.session_id, admission=message_id)
        except ChatMissing:
            raise Refused("gone") from None
        except ChatUnavailable:
            raise Refused("unavailable") from None
        if found is None:
            raise Refused("gone")
        if not chat_module.person(found) \
                or found.get("request_id") in runner.board_requests(conn, task.id):
            raise Refused("not_yours")
        fate = chat_module.fate(found)
        if fate == chat_module.STEERING:
            # Hermes will not cancel a transfer, and it may yet come back to the queue.
            raise Refused("steering")
        if fate != "queued":
            raise Refused("gone")
        run_id = _latest(conn, task)
        _removed(conn, run_id, message_id)  # before Hermes is asked: never a stop's to count
        try:
            chats.withdraw(found["target_session_id"], message_id, deadline=deadline)
        except NoReply:
            raise Refused("unconfirmed") from None  # Hermes may have done it
        except ChatUnavailable as exc:
            _removed(conn, run_id, message_id, keep=False)  # Hermes did not do it
            raise Refused("gone" if isinstance(exc, ChatMissing) else "unavailable") from None


def edit(admission, task_id, message_id, *, key, text):
    """Put other words in place of one waiting message a person sent in the task's chat.
    Returns the message that took its place, as its row shows it. Raises ``Refused``.

    ``key`` names this one edit, as a send's key names its message: the edit is a new message
    under it, at the back of the line (Desktop's queue edit, ``prompt.replace_queued``: Hermes
    cancels the old message and admits the new one in one write). The same key and words again
    answer the message that edit made, so a lost answer never makes two and never loses one. It
    is recorded on the run before Hermes is asked: the edit as a message of the person's
    (``says``, with the message it ``replaces``), and the old one as taken back (``removed``),
    so a stop never counts it as one it withdrew. Both are undone when Hermes says nothing
    changed (a full queue among its refusals) and when no time was left to send the edit at
    all.

    Refused ``started`` when Hermes began the message before the edit landed, ``steering``
    while it is on its way into the running turn, ``not_now`` when it was on its way as the edit
    landed and waits again since (each with the row as it is now: ``EDIT_RACES``),
    ``unsupported`` for one that carries more than plain text or a Hermes that has no edit, and
    ``unconfirmed`` when no answer came: the same key again asks Hermes for the message that
    edit made."""
    _said(key, text)
    if not isinstance(message_id, str) or not message_id:
        raise Refused("gone")
    request, digest = PREFIX + key, _digest(text)
    chats = admission.runner.chats
    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        run_id, record = _record(conn, task_id, request)
        if record is not None and record.get("digest") != digest:
            raise Refused("conflict")
        uncertain = record is not None and not record.get("refused")
        task = board.get_task(conn, task_id)

        def read(**named):
            try:
                return chats.find(task.session_id, **named)
            except ChatMissing:
                raise Refused("gone") from None
            except ChatUnavailable:
                raise Refused("unavailable") from None

        if uncertain and task is not None and task.session_id:
            found = read(request=request)  # this edit went out before: the message it made
            if found is not None:
                if found.get("admission_id") != record.get("admission"):
                    _keep(conn, run_id, request, admission=found["admission_id"])
                return row(found)
        task = _open(admission, conn, task_id)
        _clear(chats, conn, task)
        old = read(admission=message_id)
        if old is None:
            raise Refused("gone")
        if not chat_module.person(old) \
                or old.get("request_id") in runner.board_requests(conn, task.id):
            raise Refused("not_yours")
        fate = chat_module.fate(old)
        if fate == "started":
            raise Refused("started", row(old))
        if fate == chat_module.STEERING:
            raise Refused("steering")
        if fate == "queued" and (not chat_module.plain(old) or chat_module.attachments(old)
                                 or chat_module.invoked(chat_module.said(old))):
            raise Refused("unsupported")  # more than plain text, or a skill's expansion
        # Cancelled, with this edit's answer lost: Hermes may have made the edit then, and the
        # same call again answers the message it made.
        if fate != "queued" and not (uncertain and fate == "cancelled"):
            raise Refused("gone")
        target = run_id if record is not None else _latest(conn, task)
        out = []

        def ready(submit):
            with board.write_txn(conn):
                _still(conn, task_id)
                _keep(conn, target, request, {**submit, "digest": digest,
                                              "replaces": message_id})
                _removed(conn, target, message_id)
            out.append(submit)

        try:
            admitted = chats.replace(old["target_session_id"], message_id, text, request,
                                     ready=ready, deadline=deadline)
        except _Shut as shut:
            # Nothing was written or sent by this try: an earlier one may still have landed.
            raise Refused("unconfirmed" if uncertain else shut.reason) from None
        except NoReply:
            raise Refused("unconfirmed") from None
        except ChatUnavailable as exc:
            said = str(exc)
            named = next((reason for code, reason in EDIT_REFUSALS.items() if code in said),
                         "gone" if isinstance(exc, ChatMissing) else None)
            if named is None:  # this try sent nothing: an earlier one may still have landed
                if out and uncertain:
                    # Written down and never sent (no time was left): the earlier try's own
                    # record is the one still open, and the old message stays taken out.
                    _keep(conn, target, request, record)
                elif out:
                    # Nothing of this edit ever went out: neither record is kept.
                    _keep(conn, target, request, refused=True)
                    _removed(conn, target, message_id, keep=False)
                raise Refused("unconfirmed" if uncertain else "unavailable") from None
            if out:
                # Hermes decides an edit in one write and answered that nothing changed, so
                # no earlier try of it landed either: the old message is as it was.
                _keep(conn, target, request, refused=True)
                _removed(conn, target, message_id, keep=False)
            if named != "started":
                raise Refused(named) from None
            # ``admission_started`` is Hermes' word for any message that no longer waits in the
            # queue, a steer on its way into the turn among them. What the message is doing now
            # says which, and only one that started or ended has left the queue for good.
            now = read(admission=message_id)
            named = EDIT_RACES.get(chat_module.fate(now), "gone") if now else "gone"
            raise Refused(named, row(now) if named != "gone" else None) from None
        _keep(conn, target, request, admission=admitted)
        try:
            found = chats.find(task.session_id, admission=admitted)
        except ChatUnavailable:
            found = None
    return row(found) if found else _queued(admitted, key, text)


def _press(conn, task_id, key):
    """The record of an earlier Steer press under this key, or None."""
    for run in reversed(board.list_runs(conn, task_id)):
        for press in (run.metadata or {}).get("steers") or ():
            if press.get("key") == key:
                return press
    return None


def _pressed(conn, run_id, press):
    """Write one Steer press on the run, replacing what it said of that key before."""
    with board.write_txn(conn):
        steers = [p for p in (board.get_run(conn, run_id).metadata or {}).get("steers") or []
                  if p.get("key") != press["key"]]
        runner._note(conn, run_id, steers=[*steers, press])


def steer(admission, task_id, message_id, *, key, turn):
    """Hand one waiting message a person sent in the task's chat to the turn Hermes is running
    now. Returns it as ``row`` shows it then. Raises ``Refused``.

    ``key`` names this one press. Hermes takes a repeat for a message back in its queue as a new
    steer, into whichever turn runs by then, and has no way to be told which turn was meant. So
    the press is written on the run with the turn running then (its admission and generation)
    before Hermes is asked, and the same key arriving again is never sent: it only says what
    became of that first press. Steering into another turn takes a new press, with a new key.

    ``turn`` is the turn the row was shown under (``row``'s ``turn``). A popup can show a row
    long after its turn ended, so nothing is sent unless that turn runs now, and still runs
    after the call attached (``Chats.steer``'s ``still``): a press without it, or under a turn
    that is over, is refused ``not_now`` (``idle`` when nothing runs) with the row as it is
    now. The same last look reads the board's own record again (``_still``). A turn waiting
    on the person (an approval, a question, a viewer request) is never sent it: refused
    ``waiting`` with the row, which keeps its place, as Desktop queues typed words then."""
    if not isinstance(key, str) or not KEY.fullmatch(key):
        raise Refused("invalid")
    if not isinstance(message_id, str) or not message_id:
        raise Refused("gone")
    chats = admission.runner.chats
    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        task = _open(admission, conn, task_id)

        def read():
            """``(message, pending)`` by Hermes' store now."""
            try:
                return (chats.find(task.session_id, admission=message_id),
                        chats.prompts(task.session_id, pending_only=True))
            except ChatMissing:
                raise Refused("gone") from None
            except ChatUnavailable:
                raise Refused("unavailable") from None

        found, pending = read()
        if found is None:
            raise Refused("gone")
        if not chat_module.person(found) \
                or found.get("request_id") in runner.board_requests(conn, task.id):
            raise Refused("not_yours")
        press = _press(conn, task.id, key)
        if press is not None and press.get("message") != message_id:
            raise Refused("conflict")
        fate = chat_module.fate(found)
        if fate == "started":
            raise Refused("started")
        segment = found["target_session_id"]
        running = next(([p["admission_id"], p["generation"]] for p in pending
                        if p["status"] == "started" and p.get("target_session_id") == segment),
                       None)
        if fate in (chat_module.STEERING, "steered"):
            # Already handed over: answered from Hermes' record, and never asked for again. A
            # repeat that reached Hermes after the message went back to its queue would be a new
            # steer, into whichever turn runs by then. So this press is written down too, with
            # the turn the message is going into (steered here, in Desktop or from another
            # window): the same key arriving again later is never taken for a new press.
            if press is None:
                into = running if running and running[1] == found.get("generation") else None
                _pressed(conn, _latest(conn, task),
                         {"key": key, "message": message_id, "turn": into})
            return row(found)
        if fate != "queued":
            raise Refused("gone")
        if press is not None:
            # This press went out before and the message waits: Hermes refused it then, or it
            # may still go into the turn it was for, or that turn is over and never took it.
            raise Refused(press.get("refused") or (
                "unconfirmed" if running is not None and running == press.get("turn")
                else "not_now"))
        if chat_module.attachments(found):
            raise Refused("unsupported")  # its files would not go into the turn (``_into``)
        _clear(chats, conn, task)
        if running is None:
            # Nothing runs at this read. Sent now, it would go into whichever turn starts
            # while the call attaches.
            raise Refused("idle", row(found))
        if turn != running_turn(pending, segment):
            raise Refused("not_now", row(found, _into(found, pending)))  # shown under another
        run_id = _latest(conn, task)
        press = {"key": key, "message": message_id, "turn": running}
        _pressed(conn, run_id, press)  # before Hermes is asked: a replay finds it

        def still():
            # The board's record is read after Hermes' turn: a tick of the workflows can land
            # during that read, and nothing may go out once it did.
            same = turn == running_turn(chats.prompts(task.session_id, pending_only=True), segment)
            _still(conn, task_id)
            return same

        unsure = False
        try:
            chats.steer(segment, message_id, deadline=deadline, still=still)
        except _Shut as shut:
            _pressed(conn, run_id, {**press, "refused": shut.reason})  # nothing was sent
            raise Refused(shut.reason) from None
        except NoReply:
            unsure = True  # Hermes may have done it: its record of the message says
        except ChatUnavailable as exc:
            said = str(exc)
            changed = isinstance(exc, chat_module.TurnChanged)
            reason = ("gone" if isinstance(exc, ChatMissing) else "not_now" if changed
                      else "waiting" if isinstance(exc, chat_module.Waiting) else next(
                          (reason for code, reason in STEER_REFUSALS.items() if code in said),
                          "unavailable"))
            _pressed(conn, run_id, {**press, "refused": reason})  # Hermes did not do it
            now = None
            if changed:  # the row as it is now, under the turn that runs instead
                try:
                    found, pending = read()
                    now = row(found, _into(found, pending)) if found else None
                except Refused:
                    pass
            elif reason == "waiting":
                now = row(found)  # it keeps its place, with no Steer while the turn waits
            raise Refused(reason, now) from None
        try:
            after = chats.find(task.session_id, admission=message_id)
        except ChatUnavailable:
            after = None
        if unsure and (after is None or chat_module.fate(after) == "queued"):
            raise Refused("unconfirmed")  # it may still go in: a later read says
    return row(after) if after else {**row(found), "state": "steering", "can": []}


# A slash command, as Desktop tells one (``@hermes/shared`` ``SLASH_COMMAND_RE``): never steered or
# redirected into a turn, only queued.
SLASH = re.compile(r"^/[^\s/]*(?:\s|$)")


def _redirected(conn, task_id, key):
    """``(run_id, press)`` of an earlier Redirect under this key, or ``(None, None)``."""
    for run in reversed(board.list_runs(conn, task_id)):
        for press in (run.metadata or {}).get("redirects") or ():
            if press.get("key") == key:
                return run.id, press
    return None, None


def _redirecting(conn, run_id, press):
    """Write one Redirect on the run, replacing what it said of that key before."""
    with board.write_txn(conn):
        presses = [p for p in (board.get_run(conn, run_id).metadata or {}).get("redirects") or []
                   if p.get("key") != press["key"]]
        runner._note(conn, run_id, redirects=[*presses, press])


def _went_in(press, text):
    return {"status": "redirected",
            "redirect": {"key": press["key"], "text": text,
                         "turn": "{}:{}".format(*press["turn"])}}


def redirect(admission, task_id, *, key, text, turn):
    """Send ``text`` into the turn Hermes is running now as the person's correction, as
    Desktop's Redirect does (``Chats.redirect``): the turn goes on with the words, nothing is
    queued and no new turn starts. Returns ``{"status": "redirected", "redirect": {"key",
    "text", "turn"}}``, or ``{"status": "sent", "message": ...}`` (as ``send``) when the words
    went into the queue instead. Raises ``Refused``.

    ``turn`` is the running turn the popup showed (``running_turn``: its admission and
    generation). Only that turn takes the words: Hermes is asked with its segment and
    generation, and refuses once another turn runs there (``stale_generation``). Where that turn
    no longer runs, where nothing live could take the words (``rejected``), and where Hermes
    names a refusal, the words go into the queue under the same key as the next message, as
    Desktop puts them back in its queue. Slash-command text is only ever queued.

    ``key`` names this one press, and the press is written on the run (``redirects``) with that
    turn before Hermes is asked. Hermes keeps no receipt of a redirect, so the same key arriving
    again never sends again: it answers what became of that press (``redirected``, the queued
    message, or ``unconfirmed`` while no answer said). Other words under a used key are refused
    ``conflict``."""
    _said(key, text)
    chats = admission.runner.chats
    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        run_id, press = _redirected(conn, task_id, key)
        if press is not None and press.get("digest") != _digest(text):
            raise Refused("conflict")
        _, said = _record(conn, task_id, PREFIX + key)

        def queue():
            # Written first: the same key arriving again answers the queued message.
            _redirecting(conn, run_id, {**record, "status": "queued"})
            return {"status": "sent",
                    "message": _send(admission, conn, task_id, key, text, deadline)}

        if said is not None or (press or {}).get("status") == "queued":
            # Queued under this key already: that message's own answer (``send``).
            return {"status": "sent",
                    "message": _send(admission, conn, task_id, key, text, deadline)}
        if (press or {}).get("status") == "redirected":
            return _went_in(press, text)  # never sent again
        if (press or {}).get("status") == "sending":
            raise Refused("unconfirmed")  # it may be in that turn: no read can say
        task = _open(admission, conn, task_id)
        _clear(chats, conn, task)
        try:
            pending = chats.prompts(task.session_id, pending_only=True)
        except ChatMissing:
            raise Refused("gone") from None
        except ChatUnavailable:
            raise Refused("unavailable") from None
        running = next((p for p in pending if p["status"] == "started"
                        and f"{p['admission_id']}:{p.get('generation')}" == turn), None)
        run_id = run_id or _latest(conn, task)
        record = {"key": key, "digest": _digest(text), "turn": None, "segment": None}
        if running is None or SLASH.match(text.strip()):
            # The turn shown is over, or nothing runs: Desktop sends the words as the next
            # message then, and so it goes here.
            return queue()
        segment = running["target_session_id"]
        record = {**record, "turn": [running["admission_id"], running["generation"]],
                  "segment": segment}
        _redirecting(conn, run_id, {**record, "status": "sending"})  # before Hermes is asked

        def still():
            # The board's record is read after Hermes' turn, as for a steer.
            same = turn == running_turn(chats.prompts(task.session_id, pending_only=True), segment)
            _still(conn, task_id)
            return same

        try:
            took = chats.redirect(segment, running["generation"], text, deadline=deadline,
                                  still=still)
        except _Shut as shut:
            _redirecting(conn, run_id, {**record, "status": "refused"})  # nothing was sent
            raise Refused(shut.reason) from None
        except NoReply:
            raise Refused("unconfirmed") from None  # it may be in that turn
        except ChatMissing:
            _redirecting(conn, run_id, {**record, "status": "refused"})
            raise Refused("gone") from None
        except ChatUnavailable as exc:
            if isinstance(exc, (chat_module.TurnChanged, chat_module.Waiting)) or any(
                    refusal in str(exc) for refusal in chat_module.REDIRECT_REFUSED):
                # Hermes did not take them, or the turn waits on the person and would hold
                # them until that is answered: they wait as the next message.
                return queue()
            _redirecting(conn, run_id, {**record, "status": "refused"})  # nothing was sent
            raise Refused("unavailable") from None
        if not took:
            return queue()
        press = {**record, "status": "redirected"}
        with board.write_txn(conn):
            _redirecting(conn, run_id, press)
            _hold(conn, run_id)
        return _went_in(press, text)


def blocked(admission, task_id):
    """Whether the turn running in the task's chat waits on the person (``Chats.blocked``):
    ``{"turn", "blocked"}``. ``turn`` is the running turn as the chat read names it, or None
    when none runs (Hermes is not asked then). The popup's box offers no Redirect or Steer while
    it is blocked, as Desktop's composer queues typed words then. Raises ``Refused``."""
    chats = admission.runner.chats
    with admission.reading() as conn:
        task = board.get_task(conn, task_id)
    if task is None or not task.session_id:
        raise Refused("gone")
    try:
        pending = chats.prompts(task.session_id, pending_only=True)
        running = next((p for p in pending if p["status"] == "started"), None)
        if running is None:
            return {"turn": None, "blocked": False}
        segment = running["target_session_id"]
        return {"turn": running_turn(pending, segment), "blocked": chats.blocked(segment)}
    except ChatMissing:
        raise Refused("gone") from None
    except ChatUnavailable:
        raise Refused("unavailable") from None


def _hold(conn, run_id):
    """A handback the run already has from the turn the words went into stands as steered
    (``chat.standing``): its result may not cover them. One already shown is held for Retry from
    now, as a result a steer overtook is (ADR 004). A handback made later is marked as it is
    written (``tools``)."""
    run = board.get_run(conn, run_id)
    metadata = run.metadata or {}
    handback = metadata.get("handback")
    if not handback or handback.get("redirected") or not chat_module.redirected(
            handback, metadata.get("redirects")):
        return
    runner._note(conn, run_id, handback={**handback, "redirected": True},
                 **({"steered": True} if run.ended_at is not None else {}))
