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
import shlex

from reminders_kanban.execution.runner import RETRY, SUPERSEDED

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


def _text(content):
    if isinstance(content, list):
        return "\n".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
    return "" if content is None else str(content)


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
    return (FINISH in text and ASK in text) or text.strip() in (RETRY, SUPERSEDED)


def _carried(run, started):
    """Whether Hermes took the board prompt ``run`` sent: not refused, and handed to a turn
    and not rejected (``Runner._sent_through``'s rule). ``started``: those prompts' request
    ids, or None when the caller cannot say (then every earlier prompt counts)."""
    submit = (run.get("metadata") or {}).get("submit") or {}
    if submit.get("refused"):
        return False
    return started is None or _request(run) in started


def _words(run, first, task, runs, comments, started=None):
    """What the person said in the board prompt ``run`` sent: ``[text, ...]`` (empty for a
    retry). The first prompt of a chat carries the reminder and any earlier replies. Replies
    count as sent only by an earlier prompt Hermes took (``_carried``)."""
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
        texts.append("\n\n".join(part for part in (head, notes) if part) or "Task")
    return texts + [str(c.get("body", "")).strip() for c in carried]


def _turn_error(run):
    return _cap(run.get("error") or "Hermes stopped before finishing.", ERROR_LIMIT)


def _ended_by(run, at):
    """Whether ``run`` had surely ended by the chat time ``at`` (both epoch seconds). Its end is
    saved in whole seconds, so a message from that same second counts as typed while it waited."""
    ended = run.get("ended_at")
    return ended is not None and at is not None and ended + 1 <= at


def entries(rows, task, runs, comments, live=None, started=None):
    """Preview entries, oldest first: ``{"entries": [...], "truncated": bool}``.

    rows: Hermes message dicts (``SessionDB.get_messages``), oldest first. task, runs,
    comments: ``TaskControl.observe``'s, read after the rows, so every board prompt in them has
    its run. live: the request id of the prompt Hermes is running now (or True when it runs one
    it has not written yet), else None. started: the request ids of prompts Hermes handed to a
    turn and did not reject (``Chats.transcript``).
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
            text = _text(row.get("content"))
            if kind == "steer":
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "steer": True,
                            "text": _cap(text.removeprefix("[USER STEER]").strip())})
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
                # claims; it starts a turn with nothing the person said.
                board = _board_text(text)
                first_seen = first_seen or board
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "request": request,
                            "text": None if board else _cap(text)})
                continue
            words = _words(run, not first_seen, task, runs, comments, started)
            first_seen = True
            if not words:  # a retry: a turn boundary with nothing the person said
                out.append({"kind": "user", "id": f"m{ident}", "at": at, "text": None,
                            "request": request})
            for index, words_text in enumerate(words):
                out.append({"kind": "user", "id": f"m{ident}" + (f":{index}" if index else ""),
                            "at": at, "text": words_text, "request": request})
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
    return {"entries": out, "truncated": truncated}
