"""The task's Hermes chat as preview entries the popup folds. Pure: no Hermes imports.

``entries(rows, task, runs, comments, live)`` turns Hermes' stored messages (``SessionDB``
rows, oldest first) into the entries ``ui/src/lib/turn-fold.js`` renders. Contract:
``reminders_kanban/api/task-chat-contract.md``. The reader that feeds it is ``reader.py``.

What it keeps out: the plugin's own instruction scaffolding (a board prompt shows the person's
words only: the reminder for the first one, the replies a later one carried, nothing for a
retry; a board prompt no run claims, the first message or a retry, shows nothing, and a
reply no run claims shows the person's plain words, which are all it carries),
Hermes' hidden and synthetic rows, tool output, and ``tool_search`` plumbing. The
handback tools become what the agent said: ``reminders_kanban_finish`` is its result,
``reminders_kanban_ask`` an open question.
"""

import json
import os
import re
import shlex

from reminders_kanban.chat_preview.files import marks
from reminders_kanban.execution.chat import ref_name, references
from reminders_kanban.execution.runner import RETRY, STEERED_RETRY, SUPERSEDED

FINISH, ASK = "reminders_kanban_finish", "reminders_kanban_ask"
REPLY = "reminders-kanban:"
RECOVERY = "reminders-kanban:recovery-"
# Hermes rows that are model-facing context, never something a person said.
SYNTHETIC = {"model_switch", "async_delegation_complete", "process_complete", "hidden"}
PLUMBING = {"tool_search"}
TEXT_LIMIT = 8000
ERROR_LIMIT = 300
TURN_LIMIT = 30
FAILED = {"failed", "crashed", "timed_out"}
SAID = {"user", "assistant", "handback"}  # what a person or the agent said: its paths link


def _text(content):
    if isinstance(content, list):
        return "\n".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
    return "" if content is None else str(content)


def typed_words(content):
    """A message's own words, without what Hermes added when it expanded the references in it:
    the attached context and its warnings, as Desktop shows the row (``hydration.ts``:
    ``displayContentForMessage``). The ``@file:`` tokens the person typed stay in the words."""
    found = ATTACHED.search(content)
    return WARNINGS.sub("", content[:found.start()] if found else content).strip()


# What Hermes adds to a person's message for the model, after the words (``hydration.ts``): the
# files its references read, any warnings about them, and a line per picture that came with it,
# last of all. A stored row ends each picture's line with a placeholder per picture; the typed
# ask Hermes keeps for a turn with pictures (``TYPED_ASK``) has the lines alone.
ATTACHED = re.compile(r"(?:^|\n)--- Attached Context ---\s*\n")
WARNINGS = re.compile(r"(?:^|\n)--- Context Warnings ---[\s\S]*$")
PICTURES = re.compile(
    r"\n\n((?:\[Image attached(?: at)?: [^\n]+\]\n)+)((?:\[screenshot\](?:\n|$))+)$")
TYPED_PICTURES = re.compile(r"\n\n((?:\[Image attached(?: at)?: [^\n]+\](?:\n|$))+)$")
# Hermes' stamp on a turn with pictures (``agent/message_metadata.py``): what the person sent, with
# the line per picture. The row's content then also holds what was added for the model after it
# (a plugin's context: the board's standing instructions), which must never show as their words.
TYPED_ASK = "typed_ask"


def carried(text, typed=False):
    """``(words, attachments)``: a person's message as Desktop shows it, the files and pictures
    that went with it apart from its words (``{"kind": "file", "name"}``, ``{"kind": "image"}``),
    and nothing Hermes added for the model. typed: ``text`` is Hermes' typed ask (``TYPED_ASK``),
    whose picture lines have no placeholders."""
    pictures = 0
    hints = (TYPED_PICTURES if typed else PICTURES).search(text)
    if hints:
        count = len(re.findall(r"^\[Image attached(?: at)?: .+\]$", hints.group(1), re.M))
        if typed or count == hints.group(2).count("[screenshot]"):
            pictures, text = count, text[:hints.start()]
    refs, words = references(typed_words(text))
    return words, [{"kind": "file", "name": ref_name(ref)} for ref in refs] \
        + [{"kind": "image"}] * pictures


def _cap(text, limit=TEXT_LIMIT):
    text = (text or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _args(raw):
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _calls(message):
    """``(call_id, name, args)`` for each tool call, the ``tool_call`` bridge unwrapped."""
    found = []
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        name, args = function.get("name") or "", _args(function.get("arguments"))
        ident = call.get("id") or call.get("call_id")
        if name == "tool_call" and isinstance(args.get("calls"), list):
            for index, inner in enumerate(args["calls"]):
                if isinstance(inner, dict) and inner.get("name"):
                    found.append((ident, index, inner["name"], _args(inner.get("arguments"))))
        else:
            found.append((ident, 0, name, args))
    return found


def _failure(content):
    """A short reason when a tool's result says it failed, else None."""
    text = _text(content)
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return None
    if isinstance(value, list) and value and all(isinstance(v, dict) for v in value):
        reasons = [_failure(json.dumps(v)) for v in value]
        return next((r for r in reasons if r), None)
    if not isinstance(value, dict):
        return None
    error = value.get("error")
    if error:
        return _cap(error if isinstance(error, str) else json.dumps(error), ERROR_LIMIT)
    if value.get("success") is False or value.get("ok") is False:
        return _cap(str(value.get("message") or "It failed."), ERROR_LIMIT)
    code = value.get("exit_code")
    if isinstance(code, int) and code not in (0, 130):
        return f"Exited with code {code}."
    return None


def _stopped_result(content):
    try:
        value = json.loads(_text(content))
    except (TypeError, ValueError):
        return False
    return isinstance(value, dict) and value.get("exit_code") == 130


def _name(path):
    return os.path.basename(str(path or "").rstrip("/")) or str(path or "")


def _program(command):
    try:
        words = shlex.split(command)
    except ValueError:
        words = command.split()
    return os.path.basename(words[0]) if words else None


def labels(name, args):
    """``(label, live)``: how a finished step reads, and how it reads while it runs."""
    if name in {"terminal", "shell", "bash", "run_command", "execute_command"}:
        command = " ".join(str(args.get("command") or args.get("cmd") or "").split())
        program = _program(command) if command else None
        return (_cap(command, 200) or "Ran command",
                f"Running {program}" if program else "Running command")
    if name in {"read_file", "view_file", "open_file"}:
        file = _name(args.get("path") or args.get("file"))
        return (f"Read {file}" if file else "Read file",
                f"Reading {file}" if file else "Reading file")
    if name in {"write_file", "edit_file", "patch", "apply_patch", "str_replace_editor"}:
        file = _name(args.get("path") or args.get("file"))
        return (f"Edited {file}" if file else "Edited a file",
                f"Editing {file}" if file else "Editing a file")
    if name in {"search_files", "grep", "search", "find_files"}:
        query = str(args.get("pattern") or args.get("query") or "").strip()
        return (f"Searched {query}" if query else "Searched files", "Searching")
    if name in {"web_search", "web_extract", "browser_navigate"}:
        return ("Searched the web", "Searching the web")
    if name in {"delegate_task", "spawn_agent"}:
        return ("Ran a subagent", "Running a subagent")
    words = name.replace("_", " ").strip() or "tool"
    return (words[:1].upper() + words[1:], words[:1].upper() + words[1:])


def _replies(comments):
    return [c for c in comments if str(c.get("author", "")).startswith(REPLY)]


def _through(run):
    """The newest reply the run's board prompt carried. The runner records it on the submit;
    runs from before that kept it at the top of their metadata."""
    metadata = run.get("metadata") or {}
    value = (metadata.get("submit") or {}).get("through", metadata.get("through"))
    return value if isinstance(value, int) else None


def _request(run):
    return ((run.get("metadata") or {}).get("submit") or {}).get("request")


def _board_text(text):
    """Whether a prompt is the board's own words, not the person's: the first message (it
    carries the handback instructions, as every later prompt did before they became plain
    words) or a retry. A later reply or change request is only the person's words."""
    return (FINISH in text and ASK in text) or text.strip() in (RETRY, SUPERSEDED, STEERED_RETRY)


def _carried(run, started):
    """Whether Hermes took the board prompt ``run`` sent: not refused, and handed to a turn
    and not rejected (``Runner._sent_through``'s rule). ``started``: those prompts' request
    ids, or None when the caller cannot say (then every earlier prompt counts)."""
    submit = (run.get("metadata") or {}).get("submit") or {}
    if submit.get("refused"):
        return False
    return started is None or _request(run) in started


def _words(run, first, task, runs, comments, started=None):
    """What the person said in the board prompt ``run`` sent: ``[(text, attachments), ...]``
    (empty for a retry), where ``attachments`` are the files and pictures a reply went with
    (``TaskControl.observe``). The first prompt of a chat carries the reminder and any earlier
    replies. Replies count as sent only by an earlier prompt Hermes took (``_carried``)."""
    submit = (run.get("metadata") or {}).get("submit") or {}
    if submit.get("result_update"):
        return []
    said = [c for c in _replies(comments) if not str(c.get("author", "")).startswith(RECOVERY)]
    upper = _through(run)
    lower = max((_through(r) or 0 for r in runs
                 if r["id"] < run["id"] and _carried(r, started)), default=0)
    carried = [c for c in said
               if (first or c["id"] > lower) and (upper is None or c["id"] <= upper)]
    texts = []
    if first:
        head = str(task.get("title") or "").strip()
        notes = str(task.get("body") or "").strip()
        texts.append(("\n\n".join(part for part in (head, notes) if part) or "Task", []))
    return texts + [(str(c.get("body", "")).strip(), c.get("attachments") or [])
                    for c in carried]


# Hermes wraps a message steered into a running turn in a marker meant for the model
# (``agent/prompt_builder.py``: ``STEER_MARKER_OPEN``, ``STEER_MARKER_CLOSE``). Its opening line
# may be reworded; its name and its closing line are what Hermes' own readers rely on.
STEER_OPEN, STEER_CLOSE = "[OUT-OF-BAND USER MESSAGE", "[/OUT-OF-BAND USER MESSAGE]"


def steered_text(content):
    """The person's own words in a steered message's row, without Hermes' marker (several
    steered together are a line each). Only the outer wrapper comes off, its first opening line
    and its last closing one: a marker the person typed or pasted in between is their words. A
    row without the marker is shown as it is."""
    start = content.find(STEER_OPEN)
    if start < 0:
        return content.strip()
    line = content.find("\n", start)
    body = content[line + 1:] if line >= 0 else ""
    end = body.rfind(STEER_CLOSE)
    return (body[:end] if end >= 0 else body).strip() or content.strip()


def _turn_error(run):
    return _cap(run.get("error") or "Hermes stopped before finishing.", ERROR_LIMIT)


def _ended_by(run, at):
    """Whether ``run`` had surely ended by the chat time ``at`` (both epoch seconds). Its end is
    saved in whole seconds, so a message from that same second counts as typed while it waited."""
    ended = run.get("ended_at")
    return ended is not None and at is not None and ended + 1 <= at


def entries(rows, task, runs, comments, live=None, started=None, linked=True):
    """Preview entries, oldest first: ``{"entries": [...], "truncated": bool}``.

    rows: Hermes message dicts (``SessionDB.get_messages``), oldest first. task, runs,
    comments: ``TaskControl.observe``'s, read after the rows, so every board prompt in them has
    its run. live: the request id of the prompt Hermes is running now (or True when it runs one
    it has not written yet), else None. started: the request ids of prompts Hermes handed to a
    turn and did not reject (``Chats.transcript``). linked: False where no file can be previewed,
    so a path a message writes stays text (``files.marks``).
    """
    by_request = {_request(r): r for r in runs if _request(r)}
    by_admission = {typed["admission"]: r for r in runs
                    if (typed := (r.get("metadata") or {}).get("typed")) and typed.get("admission")}
    out, results, first_seen = [], {}, False
    for row in rows:
        if row.get("role") == "tool" and row.get("tool_call_id"):
            results[row["tool_call_id"]] = row
    turns = []  # index in ``out`` where each turn starts, and its board run (or None)
    current_run = None

    def close_turn():
        # A failed run says why under its own turn.
        if current_run and current_run.get("outcome") in FAILED and turns:
            out.append({"kind": "error", "id": f"error:{current_run['id']}",
                        "at": current_run.get("ended_at"), "text": _turn_error(current_run)})

    for row in rows:
        role, kind = row.get("role"), row.get("display_kind")
        ident, at = row.get("id"), row.get("timestamp")
        meta = row.get("display_metadata") or {}
        if row.get("_compressed_summary"):
            continue
        if kind == "hidden" and isinstance(meta, dict) and meta.get("interrupted"):
            if not (current_run and current_run.get("outcome") in FAILED):
                out.append({"kind": "stopped", "id": f"m{ident}", "at": at})
            continue
        if kind in SYNTHETIC:
            continue
        if role == "user":
            asked = meta.get(TYPED_ASK) if isinstance(meta, dict) else None
            typed = isinstance(asked, str)
            text = asked if typed else _text(row.get("content"))
            if kind == "steer":
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "steer": True,
                            "text": _cap(steered_text(text))})
                continue
            request = meta.get("submission_id") if isinstance(meta, dict) else None
            run = by_request.get(request)
            own = run or by_admission.get(row.get("admission_id"))
            # A message typed while the board's run still waited, with no run of its own: that
            # run waits on it too (runner.py), so a failure says why after it, not before.
            waited = own is None and current_run and not _ended_by(current_run, at)
            if not waited:
                close_turn()
            turns.append((len(out), run))
            current_run = own or (current_run if waited else None)
            if run is None:
                # Fail closed: the board's instructions never show, even for a prompt no run
                # claims; it starts a turn with nothing the person said. A row matched to the
                # prompt Hermes admitted (``Chats.transcript``) shows what was sent, with what
                # went with it, never what the turn made of it for the model.
                admitted = row.get("admitted")
                sent = admitted.get("text") if isinstance(admitted, dict) else None
                board = _board_text(sent if isinstance(sent, str) else text)
                first_seen = first_seen or board
                if board:
                    words, attachments = None, []
                elif isinstance(sent, str):
                    words = references(sent)[1]
                    attachments = [dict(item) for item in admitted.get("attachments") or ()
                                   if isinstance(item, dict)]
                else:
                    words, attachments = carried(text, typed)
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "request": request,
                            "text": None if board else _cap(words),
                            **({"attachments": attachments} if attachments else {})})
                continue
            words = _words(run, not first_seen, task, runs, comments, started)
            first_seen = True
            if not words:  # a retry: a turn boundary with nothing the person said
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "text": None,
                            "request": request})
            for index, (words_text, attachments) in enumerate(words):
                out.append({"kind": "user", "id": f"m{ident}" + (f":{index}" if index else ""),
                            "at": at, "text": words_text, "request": request,
                            **({"attachments": attachments} if attachments else {})})
            continue
        if role != "assistant":
            continue
        reasoning = row.get("reasoning") or row.get("reasoning_content")
        if isinstance(reasoning, str) and reasoning.strip():
            out.append({"kind": "reasoning", "id": f"m{ident}:r", "at": at,
                        "text": _cap(reasoning)})
        text = _text(row.get("content")).strip()
        if text:
            said = {"kind": "assistant", "id": f"m{ident}", "at": at, "text": _cap(text)}
            if kind == "failed_turn":  # Hermes' own notice that the turn failed, not a reply
                said["failedTurn"] = True
            out.append(said)
        for call_id, index, name, args in _calls(row):
            if name in PLUMBING:
                continue
            result = results.get(call_id)
            failure = _failure(result.get("content")) if result else None
            step_id = f"m{ident}:{call_id}:{index}"
            if name in {FINISH, ASK} and not failure:
                said = args.get("summary") if name == FINISH else args.get("question")
                out.append({"kind": "handback", "id": step_id, "at": at, "ask": name == ASK,
                            "text": _cap(str(said or ""))})
                continue
            label, live_label = labels(name, args)
            if result is None:
                status = "running"
            elif failure:
                status = "failed"
            elif _stopped_result(result.get("content")):
                status = "stopped"
            else:
                status = "completed"
            step = {"kind": "tool", "id": step_id, "at": at, "name": name, "label": label,
                    "live": live_label, "status": status,
                    "endedAt": result.get("timestamp") if result else None}
            if failure:
                step["error"] = failure
            out.append(step)
    close_turn()

    # A step with no result is running only in the turn Hermes runs now; otherwise it ended.
    last_turn = turns[-1][0] if turns else 0
    for index, entry in enumerate(out):
        ended = not live or index < last_turn
        if entry["kind"] == "tool" and entry["status"] == "running" and ended:
            entry["status"] = "stopped"
    truncated = len(turns) > TURN_LIMIT
    if truncated:
        out = out[turns[-TURN_LIMIT][0]:]
    for entry in out:
        # The file paths a message writes, or that it must be drawn inert (``files.marks``). A
        # step's arguments and a tool's output are never searched, so only words shown as a
        # message can link a file.
        if entry["kind"] in SAID:
            entry.update(marks(entry.get("text"), linked))
    return {"entries": out, "truncated": truncated}
