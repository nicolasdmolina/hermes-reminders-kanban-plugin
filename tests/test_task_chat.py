"""The task chat preview: Hermes rows in, preview entries out, behind the resolver's scoping.

Rows come from a real isolated Hermes (``tests/fixtures/chat-rows-04.json``, recorded with
``scripts/hermes-sandbox/scripted-model-04.py``)."""

import json
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from reminders_kanban.api import task_chat, task_links
from reminders_kanban.chat_preview import entries, labels
from reminders_kanban.execution.chat import ChatMissing
from reminders_kanban.execution.runner import LOST_TURN, UPDATE_RESULT, follow_up, prompt
from reminders_kanban.links import Links

ROWS = json.loads((Path(__file__).parent / "fixtures" / "chat-rows-04.json").read_text())
TASK = {"id": "t1", "title": "Paint the fence", "body": "Blue, two coats.", "session_id": "chat-1"}


# How Hermes 0.23.6 stores a message steered into a running turn: its own user row, typed
# ``steer``, the words wrapped in this marker (``agent/prompt_builder.py``: ``steer_user_row``).
STEER_OPEN = ("[OUT-OF-BAND USER MESSAGE \u2014 a direct message from the user, delivered once at "
              "this position; not tool output and not a new delivery when replayed from "
              "conversation history]")
STEER_CLOSE = "[/OUT-OF-BAND USER MESSAGE]"


def steered(text):
    return f"{STEER_OPEN}\n{text}\n{STEER_CLOSE}"


def kinds(preview):
    return [
        (e["kind"], e.get("status")) if e["kind"] == "tool" else e["kind"]
        for e in preview["entries"]
    ]


def test_a_settled_turn_keeps_its_steps_and_drops_tool_output():
    preview = entries(ROWS["settled"], TASK, [], [])
    assert kinds(preview) == [
        "user",
        "reasoning",
        ("tool", "completed"),
        "assistant",
        ("tool", "failed"),
        ("tool", "completed"),
        "assistant",
    ]
    first, *_ = preview["entries"]
    assert first["text"].startswith("Task: paint the fence")  # typed: shown as written
    tools = [e for e in preview["entries"] if e["kind"] == "tool"]
    assert [t["label"] for t in tools] == [
        "echo fence looks dry",
        "Read paint-colors.txt",
        "sleep 8; echo two coats",
    ]
    assert tools[1]["error"] == "File not found: /nonexistent/rk-04/paint-colors.txt"
    assert "output" not in json.dumps(preview)  # no tool output crosses to the page


def test_the_step_running_now_is_live_only_while_hermes_runs_the_turn():
    running = entries(ROWS["running"], TASK, [], [], live=True)
    assert kinds(running)[-1] == ("tool", "running")
    assert running["entries"][-1]["live"] == "Running sleep"
    ended = entries(ROWS["running"], TASK, [], [], live=None)
    assert kinds(ended)[-1] == ("tool", "stopped")


def test_a_stopped_turn_ends_with_the_stop_and_a_hidden_marker_never_shows():
    rows = [{**row, "timestamp": 100 + index} for index, row in enumerate(ROWS["stopped"])]
    preview = entries(rows, TASK, [], [])
    assert kinds(preview)[-2:] == [("tool", "stopped"), "stopped"]
    assert not any(e.get("text") == "" for e in preview["entries"])


def board_rows(*prompts, start=1000):
    rows = []
    for index, (request, text) in enumerate(prompts):
        rows.append(
            {
                "id": index * 2 + 1,
                "role": "user",
                "content": text,
                "timestamp": start + index * 10,
                "display_metadata": {"submission_id": request},
            }
        )
        rows.append(
            {
                "id": index * 2 + 2,
                "role": "assistant",
                "content": f"Answer {index}",
                "timestamp": start + index * 10 + 5,
            }
        )
    return rows


def run(ident, request, through=None, legacy=False, **values):
    # The runner records the replies a prompt carried on its submit; older runs kept them at
    # the top of their metadata.
    metadata = {"submit": {"request": request}}
    if through is not None:
        (metadata if legacy else metadata["submit"])["through"] = through
    return {
        "id": ident,
        "metadata": metadata,
        "outcome": values.get("outcome"),
        "error": values.get("error"),
        "ended_at": values.get("ended_at"),
    }


def comment(ident, body, author=None):
    return {"id": ident, "author": author or f"reminders-kanban:key-{ident}", "body": body}


def test_board_prompts_show_only_the_persons_words():
    from reminders_kanban.execution.board import Comment, Task

    comments = [comment(1, "Navy, please.\nNot royal."), comment(2, "Thanks", "user")]
    task = Task(
        **{
            **{f: None for f in Task.__dataclass_fields__},
            "id": "t1",
            "title": TASK["title"],
            "body": TASK["body"],
        }
    )
    reply = [
        Comment(
            id=1,
            task_id="t1",
            author="reminders-kanban:key-1",
            body="Navy, please.\nNot royal.",
            created_at=0,
        )
    ]
    rows = board_rows(
        ("r1", prompt(task, [])),
        ("r2", follow_up(reply)),
        ("r3", follow_up([])),
        ("typed", "Also do the gate"),
    )
    runs = [run(1, "r1", 0), run(2, "r2", 1), run(3, "r3", 1)]
    users = [e for e in entries(rows, TASK, runs, comments)["entries"] if e["kind"] == "user"]
    assert [u["text"] for u in users] == [
        "Paint the fence\n\nBlue, two coats.",
        "Navy, please.\nNot royal.",
        None,
        "Also do the gate",
    ]
    joined = json.dumps(users)
    assert "reminders_kanban_finish" not in joined and "Apple Reminders" not in joined
    # Rebased onto main (capture 04-rebased): with the marker on the submit unread, every board
    # prompt showed all of the person's replies. Runs from before the move still read.
    old = [run(1, "r1", 0, legacy=True), run(2, "r2", 1, legacy=True), run(3, "r3", 1, legacy=True)]
    assert [u["text"] for u in entries(rows, TASK, old, comments)["entries"]
            if u["kind"] == "user"] == [u["text"] for u in users]


def test_handbacks_are_what_the_agent_said_and_plumbing_never_shows():
    bridge = {
        "name": "tool_call",
        "arguments": json.dumps(
            {"calls": [{"name": "reminders_kanban_ask", "arguments": {"question": "Which blue?"}}]}
        ),
    }
    rows = [
        {"id": 1, "role": "user", "content": "go", "timestamp": 1},
        {
            "id": 2,
            "role": "assistant",
            "content": "",
            "timestamp": 2,
            "tool_calls": [{"id": "a", "function": {"name": "tool_search", "arguments": "{}"}}],
        },
        {"id": 3, "role": "tool", "tool_call_id": "a", "content": "{}", "timestamp": 3},
        {
            "id": 4,
            "role": "assistant",
            "content": "",
            "timestamp": 4,
            "tool_calls": [{"id": "b", "function": bridge}],
        },
        {
            "id": 5,
            "role": "tool",
            "tool_call_id": "b",
            "content": '{"status": "asked"}',
            "timestamp": 5,
        },
        {"id": 6, "role": "assistant", "content": "Asked.", "timestamp": 6},
    ]
    preview = entries(rows, TASK, [], [])
    assert kinds(preview) == ["user", "handback", "assistant"]
    assert preview["entries"][1] == {
        "kind": "handback",
        "id": "m4:b:0",
        "at": 4,
        "ask": True,
        "text": "Which blue?",
    }
    refused = [*rows[:4], {**rows[4], "content": '{"error": "This task is not running."}'}]
    assert kinds(entries(refused, TASK, [], [])) == ["user", ("tool", "failed")]


def test_a_failed_board_run_says_why_under_its_turn_and_is_not_a_stop():
    rows = board_rows(("r1", "x"))
    rows.append(
        {
            "id": 9,
            "role": "assistant",
            "content": "",
            "display_kind": "hidden",
            "display_metadata": {"interrupted": True},
            "timestamp": 1009,
        }
    )
    runs = [
        run(
            1,
            "r1",
            0,
            outcome="failed",
            error="Hermes ended the turn (interrupted).",
            ended_at=1010,
        )
    ]
    preview = entries(rows, TASK, runs, [])
    assert kinds(preview) == ["user", "assistant", "error"]
    assert preview["entries"][-1]["text"] == "Hermes ended the turn (interrupted)."


def test_a_board_run_that_fails_after_a_typed_message_says_why_under_that_message():
    """#173 S4: typed while the board's run waits, then cut off with no stop marker (Hermes
    writes no failed-turn notice after the agent's words). The run's failure ends the typed
    turn, so its last words read as a partial result."""
    rows = board_rows(("r1", "x"))
    rows += [
        {"id": 3, "role": "user", "content": "Also do the gate", "timestamp": 1010},
        {"id": 4, "role": "assistant", "content": "Primed the gate.", "timestamp": 1015},
    ]
    failed = run(1, "r1", 0, outcome="crashed", error="Hermes finished without handing back "
                 "a result.", ended_at=1020)
    preview = entries(rows, TASK, [failed], [])
    assert [(e["kind"], e.get("text")) for e in preview["entries"]][1:] == [
        ("assistant", "Answer 0"), ("user", "Also do the gate"),
        ("assistant", "Primed the gate."), ("error", "Hermes finished without handing back "
                                            "a result.")]
    # A message typed after the run had already ended starts a turn of its own, as before.
    ended = run(1, "r1", 0, outcome="crashed", error="Lost.", ended_at=1008)
    assert [e["kind"] for e in entries(rows, TASK, [ended], [])["entries"]] == [
        "user", "assistant", "error", "user", "assistant"]
    # A run's end is saved in whole seconds: a message from that same second came while it waited.
    same = run(1, "r1", 0, outcome="crashed", error="Lost.", ended_at=1010)
    assert [e["kind"] for e in entries(rows, TASK, [same], [])["entries"]] == [
        "user", "assistant", "user", "assistant", "error"]


def test_hermes_failed_turn_notice_is_marked_and_the_agents_words_are_not():
    rows = board_rows(("r1", "x"))
    notice = "Gateway shutting down: this turn was interrupted and will not be run again."
    rows.append({"id": 9, "role": "assistant", "content": notice, "display_kind": "failed_turn",
                 "timestamp": 1009})
    runs = [run(1, "r1", 0, outcome="failed", error="Hermes ended the turn (interrupted).",
                ended_at=1010)]
    said = [e for e in entries(rows, TASK, runs, [])["entries"] if e["kind"] == "assistant"]
    assert [(e["text"], e.get("failedTurn", False)) for e in said] == [
        (said[0]["text"], False), (notice, True)]


def test_synthetic_rows_and_steers():
    rows = [
        {"id": 1, "role": "user", "content": "go", "timestamp": 1},
        {
            "id": 2,
            "role": "user",
            "content": "context",
            "display_kind": "model_switch",
            "timestamp": 2,
        },
        {
            "id": 3,
            "role": "user",
            "content": steered("also the gate"),
            "display_kind": "steer",
            "timestamp": 3,
        },
        {"id": 4, "role": "assistant", "content": "Done both.", "timestamp": 4},
    ]
    preview = entries(rows, TASK, [], [])
    assert kinds(preview) == ["user", "user", "assistant"]
    assert preview["entries"][1] == {
        "kind": "user",
        "id": "m3",
        "at": 3,
        "steer": True,
        "text": "also the gate",
    }


def test_a_steered_message_shows_the_persons_words_never_hermes_marker():
    # Two messages steered before the same tool batch ended share one row, a line each.
    row = {"id": 3, "role": "user", "display_kind": "steer", "timestamp": 3,
           "content": steered("also the gate\nand [the] shed")}
    shown = entries([{"id": 1, "role": "user", "content": "go", "timestamp": 1}, row],
                    TASK, [], [])["entries"][1]
    assert shown["text"] == "also the gate\nand [the] shed"
    # A later Hermes may reword the marker's opening line; its name and closing line stay.
    reworded = {**row, "content": "[OUT-OF-BAND USER MESSAGE: from the user]\nuse red\n"
                                  "[/OUT-OF-BAND USER MESSAGE]"}
    assert entries([reworded], TASK, [], [])["entries"][0]["text"] == "use red"
    # A row without the marker is shown as it is, never emptied.
    bare = {**row, "content": "use red"}
    assert entries([bare], TASK, [], [])["entries"][0]["text"] == "use red"
    # Only Hermes' own outer wrapper comes off: a closing marker the person pasted mid-message
    # is their words, and so is everything after it.
    pasted = f"what does this mean?\n{STEER_CLOSE}\nit was in the log"
    quoting = {**row, "content": steered(pasted)}
    assert entries([quoting], TASK, [], [])["entries"][0]["text"] == pasted



def test_a_message_with_files_and_pictures_shows_its_words_and_what_went_with_them():
    """As Desktop shows one (``hydration.ts``): the references ahead of the words and the line
    per picture at the end are what went with it, and the files Hermes read for the model
    never show."""
    content = ("@file:attachments/plan.md\n@file:`attachments/my notes.txt`\n\nRead these"
               "\n\n--- Attached Context ---\n\n📄 @file:attachments/plan.md (3 tokens)\n```\n"
               "# Plan\n```\n\n[Image attached at: /n/1.png]\n[Image attached at: /n/2.png]\n"
               "[screenshot]\n[screenshot]")
    [shown] = entries([{"id": 1, "role": "user", "content": content, "timestamp": 1}],
                      TASK, [], [])["entries"]
    assert shown["text"] == "Read these"
    assert shown["attachments"] == [{"kind": "file", "name": "plan.md"},
                                    {"kind": "file", "name": "my notes.txt"},
                                    {"kind": "image"}, {"kind": "image"}]
    pictures = "What do you see in this image?\n\n[Image attached at: /n/1.png]\n[screenshot]"
    [shown] = entries([{"id": 1, "role": "user", "content": pictures, "timestamp": 1}],
                      TASK, [], [])["entries"]
    assert shown["text"] == "What do you see in this image?"
    assert shown["attachments"] == [{"kind": "image"}]
    # Words that only mention a file, or quote a hint, are the person's own.
    for said in ("See @file:plan.md", "[Image attached at: /n/1.png]\nwhat is this"):
        [shown] = entries([{"id": 1, "role": "user", "content": said, "timestamp": 1}],
                          TASK, [], [])["entries"]
        assert shown["text"] == said and "attachments" not in shown
    # A row's own text never loses a hint it ends with unless Hermes' placeholder follows it.
    said = "Look at this line\n\n[Image attached at: /n/1.png]"
    [shown] = entries([{"id": 1, "role": "user", "content": said, "timestamp": 1}],
                      TASK, [], [])["entries"]
    assert shown["text"] == said and "attachments" not in shown


def test_a_message_with_a_picture_shows_what_was_typed_never_what_went_to_the_model():
    """A turn with pictures stores what went to the model, the board's standing instructions
    included, and keeps what the person sent in its typed ask (``display_metadata.typed_ask``):
    the row shows that, with its file and its picture, never as the board's own prompt."""
    from reminders_kanban.execution.runner import STANDING

    typed = ("@file:.hermes/attachments/plan.md\n\nCheck the plan against the photo."
             "\n\n--- Attached Context ---\n\n📄 @file:.hermes/attachments/plan.md (25 tokens)"
             "\n```markdown\n# Plan\n```\n\n[Image attached at: /c/native-inputs/ab/upload.png]")
    row = {"id": 9, "role": "user", "timestamp": 1,
           "content": f"{typed}\n[screenshot]\n{STANDING}",
           "display_metadata": {"submission_id": "reminders-kanban-typed:k1", "typed_ask": typed}}
    [shown] = entries([row], TASK, [], [])["entries"]
    assert shown["text"] == "Check the plan against the photo."
    assert shown["attachments"] == [{"kind": "file", "name": "plan.md"}, {"kind": "image"}]
    # A picture with no words or files: Desktop's question and the picture.
    alone = ("What do you see in this image?"
             "\n\n[Image attached at: /c/1.png]\n[Image attached at: /c/2.png]")
    [shown] = entries([{**row, "content": f"{alone}\n[screenshot]\n[screenshot]\n{STANDING}",
                        "display_metadata": {"typed_ask": alone}}], TASK, [], [])["entries"]
    assert shown["text"] == "What do you see in this image?"
    assert shown["attachments"] == [{"kind": "image"}, {"kind": "image"}]


def test_old_turns_are_bounded():
    rows = board_rows(*[(f"t{i}", f"m{i}") for i in range(40)])
    preview = entries(rows, TASK, [], [])
    assert preview["truncated"] and preview["entries"][0]["text"] == "m10"


def test_labels():
    assert labels("terminal", {"command": "npm  test"}) == ("npm test", "Running npm")
    assert labels("write_file", {"path": "/a/b.md"}) == ("Edited b.md", "Editing b.md")
    assert labels("mystery_tool", {}) == ("Mystery tool", "Mystery tool")


def test_a_board_prompt_no_run_claims_never_shows_the_boards_instructions():
    from reminders_kanban.execution.board import Comment, Task

    task = Task(**{**{f: None for f in Task.__dataclass_fields__}, "id": "t1",
                   "title": TASK["title"], "body": TASK["body"]})
    reply = Comment(id=1, task_id="t1", author="reminders-kanban:key-1", body="Navy.",
                    created_at=0)
    rows = board_rows(
        ("r1", prompt(task, [])),
        ("r2", follow_up([reply])),
        ("r3", follow_up([], superseded=True)),
        ("r4", follow_up([])),
        ("typed-lookalike", UPDATE_RESULT),
        # A follow-up from before replies became plain words carried the instructions.
        ("r5", "Navy.\n\nHand back with reminders_kanban_finish or reminders_kanban_ask."),
        ("r6", follow_up([], steered=True)),
        ("typed", "Also do the gate"),
    )
    # No run claims any of them (a Retry admitted after the board's runs were read). A reply
    # is only the person's plain words (ticket 03), so it shows; the board's own never do.
    users = [e for e in entries(rows, TASK, [], [])["entries"] if e["kind"] == "user"]
    assert [u["text"] for u in users] == [
        None, "Navy.", None, None, UPDATE_RESULT, None, None, "Also do the gate"
    ]
    assert "reminders_kanban" not in json.dumps(users)
    assert "Try the task again" not in json.dumps(users)
    assert "Hand back a result" not in json.dumps(users)
    assert "steered" not in json.dumps(users)


def test_only_the_known_result_update_prompt_is_hidden_from_the_preview():
    text = UPDATE_RESULT + "\n\nMessage from the person:\nHow did it go?"
    rows = board_rows(("retry", text), ("typed", text))
    runs = [{"id": 2, "metadata": {"submit": {"request": "retry", "result_update": "adm-1"}}}]
    users = [e["text"] for e in entries(rows, TASK, runs, [])["entries"] if e["kind"] == "user"]
    assert users == [None, text]


def test_a_reply_carried_by_a_prompt_hermes_refused_shows_with_the_prompt_that_took_it():
    from reminders_kanban.execution.board import Comment, Task

    task = Task(**{**{f: None for f in Task.__dataclass_fields__}, "id": "t1",
                   "title": TASK["title"], "body": TASK["body"]})
    said = [Comment(id=1, task_id="t1", author="reminders-kanban:key-1", body="Navy.",
                    created_at=0)]
    # r2 carried the reply but Hermes refused it; the retry r3 carries it again.
    rows = board_rows(("r1", prompt(task, [])), ("r3", follow_up(said)))
    refused = run(2, "r2", 1)
    refused["metadata"]["submit"]["refused"] = True
    runs = [run(1, "r1", 0), refused, run(3, "r3", 1)]
    users = [e["text"] for e in entries(rows, TASK, runs, [comment(1, "Navy.")])["entries"]
             if e["kind"] == "user"]
    assert users == ["Paint the fence\n\nBlue, two coats.", "Navy."]

    # Hermes took r2 but never handed it to a turn, or rejected it: the same.
    runs = [run(1, "r1", 0), run(2, "r2", 1), run(3, "r3", 1)]
    users = [e["text"] for e in entries(rows, TASK, runs, [comment(1, "Navy.")],
                                        started={"r1", "r3"})["entries"]
             if e["kind"] == "user"]
    assert users == ["Paint the fence\n\nBlue, two coats.", "Navy."]


class Transcript:
    def __init__(self, rows, pending=(), missing=False, started=None, tip=None):
        self.rows, self.pending, self.missing, self.asked = rows, list(pending), missing, []
        self.started, self.tip = started, tip

    def transcript(self, session_id):
        self.asked.append(session_id)
        if self.missing:
            raise ChatMissing("not_found")
        return self.rows, self.pending, self.started, self.tip or session_id


def observed(session_id="chat-1", runs=(), comments=()):
    def observe(**binding):
        return dict(
            task={
                "id": binding["task"],
                "assignee": binding["profile"],
                "title": "Paint",
                "body": "",
                "session_id": session_id,
            },
            state="active",
            summary=None,
            comments=list(comments),
            runs=list(runs),
        )

    return observe


def test_a_prompt_admitted_after_the_runs_were_read_shows_only_the_persons_words(
        tmp_path, monkeypatch):
    from reminders_kanban.execution.board import Comment, Task

    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    task = Task(**{**{f: None for f in Task.__dataclass_fields__}, "id": "t",
                   "title": "Paint", "body": ""})
    said = [Comment(id=1, task_id="t", author="reminders-kanban:key-1", body="Navy.",
                    created_at=0)]
    rows = board_rows(("r1", prompt(task, [])), ("r2", follow_up(said)))
    # The resolver's read sees only r1; a reply's prompt r2 lands before the chat is read.
    reads = iter([observed(runs=[run(1, "r1", 0)]),
                  observed(runs=[run(1, "r1", 0), run(2, "r2", 1)],
                           comments=[comment(1, "Navy.")])])

    def observe(**kw):
        return next(reads)(**{k: v for k, v in kw.items() if k != "home"})

    monkeypatch.setattr(task_chat, "observe", observe)
    monkeypatch.setattr(task_links, "observe", observe)
    result = task_chat.read_chat(tmp_path, owner, link, chats=Transcript(rows))
    users = [e["text"] for e in result["chat"]["entries"] if e["kind"] == "user"]
    assert users == ["Paint", "Navy."]
    assert "reminders_kanban" not in json.dumps(result)

    # The task moved on to another chat mid-read: nothing from either is shown.
    reads = iter([observed(), observed("chat-2")])
    assert task_chat.read_chat(tmp_path, owner, link, chats=Transcript(rows)) == {
        "status": "unavailable_owner"}


@dataclass
class AdmissionRow:
    seq: int
    status: str
    request_id: str
    generation: int | None
    admission_id: str
    target_session_id: str
    outcome: str | None = None
    payload: dict | None = None


class MessageRow(dict):
    def as_wire_row(self):
        return dict(self)


class Store:
    """A task's chat and an unrelated API fork that a general resume lookup could follow."""

    def __init__(self, foreign=False):
        self.sessions = {"chat-1": {"id": "chat-1"}, "fork-1": {"id": "fork-1"}}
        self.lineage = SimpleNamespace(chain=lambda key: [key], lineage=lambda key: [key])
        self.messages = SimpleNamespace(read_transcript=self.read_transcript)
        self.admissions = SimpleNamespace(list=self.list_admissions, match=self.match_admissions)
        self.foreign, self.read = foreign, []
        self.prompts = {
            "chat-1": [AdmissionRow(1, "terminal", "r1", 1, "a1", "chat-1", "completed"),
                       AdmissionRow(2, "terminal", "r2", None, "a2", "chat-1", "withdrawn")],
            "fork-1": [AdmissionRow(3, "started", "x", 2, "a3", "fork-1")],
        }

    def read_transcript(self, session_id, request):
        assert request.view == "display" and request.include_lineage
        self.read.append(session_id)
        rows = [MessageRow(id=1, session_id=session_id, role="user", content=session_id,
                           display_metadata={"submission_id": "r1"})]
        if self.foreign:
            rows.append(MessageRow(id=2, session_id="fork-1", role="assistant"))
        return rows

    def match_admissions(self, *, session_id, request_id):
        return [r for r in self.prompts.get(session_id, []) if r.request_id == request_id]

    def list_admissions(self, *, session_id, pending_only):
        return [r for r in self.prompts.get(session_id, [])
                if not pending_only or r.status == "started"]


OLD_NOTICE = ("This turn did not complete. Some actions may already have run; verify their effects "
              "before resending.")


def hermes(monkeypatch):
    """Only the Hermes types the preview imports. Store owns the public repository verbs."""
    import sys
    import types

    messages = types.ModuleType("persistence.conversation.messages")
    messages.TranscriptRead = SimpleNamespace
    messages.TranscriptView = SimpleNamespace(DISPLAY="display")
    copy = types.ModuleType("agent.turn_failure_copy")
    copy.untyped_failed_turn_display_kind = lambda role, content: (
        "failed_turn" if role == "assistant" and content == OLD_NOTICE else None)
    monkeypatch.setitem(sys.modules, messages.__name__, messages)
    monkeypatch.setitem(sys.modules, copy.__name__, copy)


def test_the_preview_reads_exactly_the_tasks_chat_never_a_fork_of_it(tmp_path, monkeypatch):
    import contextlib

    from reminders_kanban.execution.chat import Chats, ChatUnavailable

    hermes(monkeypatch)
    store = Store()
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    found = Chats(tmp_path).transcript("chat-1")
    assert store.read == ["chat-1"] and [r["content"] for r in found[0]] == ["chat-1"]
    failed = {"id": 2, "outcome": "crashed", "error": LOST_TURN,
              "metadata": {"typed": {"admission": "a1"}}}
    preview = entries(found[0], TASK, [failed], [], started=found[2])
    assert [(e["kind"], e["text"]) for e in preview["entries"]] == [
        ("user", "chat-1"), ("error", LOST_TURN)]
    assert found[1] == []  # the fork's running prompt is not this chat's
    assert found[2] == {"r1"}  # a prompt never handed to a turn was not taken
    assert found[3] == "chat-1"  # no compression yet: the chat opens as itself

    # A compressed chat opens at its newest continuation, the one the preview read.
    store.lineage.chain = lambda session_id: [session_id, "chat-1b"]
    store.sessions["chat-1b"] = {"id": "chat-1b"}
    compressed = Chats(tmp_path).transcript("chat-1")
    assert compressed[3] == "chat-1b"
    assert compressed[0][0]["session_id"] == "chat-1b"
    assert compressed[0][0]["admission_id"] == "a1"
    store.prompts["chat-1b"] = [AdmissionRow(4, "terminal", "r1", 1, "a4", "chat-1b")]
    assert Chats(tmp_path).transcript("chat-1")[0][0]["admission_id"] is None

    # Hermes handing back rows of any other chat is refused, never shown.
    store = Store(foreign=True)
    with pytest.raises(ChatUnavailable):
        Chats(tmp_path).transcript("chat-1")
    del store.sessions["chat-1"]
    with pytest.raises(ChatMissing):
        Chats(tmp_path).transcript("chat-1")


def test_admission_recovery_and_stop_read_only_this_chats_records(tmp_path, monkeypatch):
    import contextlib

    from reminders_kanban.execution.chat import Chats

    store = Store()
    store.admissions.get = lambda *, admission_id: next((
        r for rows in store.prompts.values() for r in rows if r.admission_id == admission_id
    ), None)
    store.admissions.settled_result = lambda *, admission_id: SimpleNamespace(
        result={"result": {"final_response": " Done. "}} if admission_id == "a1"
        else {"result": {"failed": True, "error": "Worker stopped"}})
    store.runtime = SimpleNamespace(current_epoch=lambda: 4)
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    chats = Chats(tmp_path)
    assert chats.admission("chat-1", "r1")["turn"] == [0, 1]
    assert chats.admission("chat-1", "x") is None  # the fork owns this admission
    assert chats.busy("chat-1") == []  # a running fork may never be stopped by the board
    assert chats.reply("a1") == "Done."
    assert chats._admission("a1") == ("terminal", None)
    assert chats._admission("a2") == ("terminal", "Worker stopped")
    assert chats._admission("a3") == ("started", None)
    assert chats._admission("missing") == ("gone", None)
    assert chats.account("chat-1", [{"request": "r1", "epoch": 4}, {"request": "x", "epoch": 3},
                                    {"request": "y", "epoch": 4}]) == [{"request": "y", "epoch": 4}]


def test_the_newest_completed_turn_says_whether_a_person_stepped_into_it(tmp_path, monkeypatch):
    """Ticket 09: a redirect leaves no prompt of its own. Hermes' stored result of the turn says
    a person stepped into it (``user_intervened``), read for the newest turn once it completed."""
    import contextlib

    from reminders_kanban.execution.chat import Chats

    store = Store()
    results = {"a1": {"result": {"final_response": "Done.", "user_intervened": True}}}
    asked = []

    def settled(*, admission_id):
        asked.append(admission_id)
        return SimpleNamespace(result=results.get(admission_id))

    store.admissions.settled_result = settled
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    chats = Chats(tmp_path)
    assert [row.get("intervened") for row in chats.prompts("chat-1")] == [True, None]
    results["a1"] = {"result": {"final_response": "Done.", "user_intervened": "yes"}}
    assert chats.prompts("chat-1")[0]["intervened"] is False
    results.pop("a1")
    assert chats.prompts("chat-1")[0]["intervened"] is False
    assert asked == ["a1"] * 3
    # A running turn has no result yet, and a read of what waits reads none.
    assert "intervened" not in chats.prompts("fork-1")[0]
    assert all("intervened" not in row for row in chats.prompts("chat-1", pending_only=True))
    assert asked == ["a1"] * 3


def test_chat_reply_ignores_a_native_empty_turn_notice(tmp_path, monkeypatch):
    import contextlib

    from reminders_kanban.execution.chat import Chats

    store = Store()
    text = "Hermes did not produce a response."
    results = {
        "silent": {"final_response": text, "failed": False, "failure_reason": "empty_response",
                   "turn_exit_reason": "empty_response_exhausted"},
        "real": {"final_response": text, "failed": False},
    }
    store.admissions.settled_result = lambda *, admission_id: SimpleNamespace(
        result={"result": results[admission_id]})
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    chats = Chats(tmp_path)
    assert chats.reply("silent") is None
    assert chats.reply("real") == text


def test_a_message_is_looked_up_only_in_the_tasks_own_chat(tmp_path, monkeypatch):
    import contextlib

    from reminders_kanban.execution.chat import Chats

    hermes(monkeypatch)
    store = Store()
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    chats = Chats(tmp_path)
    assert chats.find("chat-1", request="r1")["admission_id"] == "a1"
    assert chats.find("chat-1", admission="a1")["request_id"] == "r1"
    # The chat read lists a prompt being steered into the running turn with what still waits.
    store.prompts["chat-1"] += [AdmissionRow(4, "started", "r4", 2, "a4", "chat-1"),
                                AdmissionRow(5, "terminal", "r5", 2, "a5", "chat-1", "steering"),
                                AdmissionRow(6, "terminal", "r6", 2, "a6", "chat-1", "steered")]
    assert [p["admission_id"] for p in chats.transcript("chat-1")[1]] == ["a4", "a5"]
    del store.prompts["chat-1"][2:]
    assert chats.find("chat-1", request="x") is None  # the fork's prompt is not this chat's
    assert chats.lineage("chat-1") == {"chat-1"}
    store.lineage = SimpleNamespace(chain=lambda key: [key, "chat-1b"],
                                    lineage=lambda key: [key, "chat-1b"])
    store.sessions["chat-1b"] = {"id": "chat-1b"}
    assert chats.lineage("chat-1") == {"chat-1", "chat-1b"}  # where a message may go: no fork
    del store.sessions["chat-1"]
    with pytest.raises(ChatMissing):
        chats.find("chat-1", request="r1")


def test_the_route_lists_the_persons_waiting_messages(tmp_path, monkeypatch):
    from reminders_kanban.execution import typed

    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    pending = [
        {"seq": 1, "admission_id": "a1", "status": "started", "request_id": "r1",
         "generation": 3, "principal_id": "uid:501", "payload": {"text": "Paint"}},
        {"seq": 2, "admission_id": "a2", "status": "queued", "request_id": "r2",
         "principal_id": "uid:501", "payload": {"text": "Retry"}},
        {"seq": 3, "admission_id": "a3", "status": "queued",
         "request_id": typed.PREFIX + "key-0001", "principal_id": "uid:501",
         "payload": {"text": "Also the totals"}},
        {"seq": 4, "admission_id": "a4", "status": "queued", "request_id": "desk-4",
         "principal_id": "uid:501", "payload": {"text": "And a chart"}},
        {"seq": 5, "admission_id": "a5", "status": "queued", "request_id": "n5",
         "principal_id": "automation:agent:main", "payload": {"text": "Process done"}},
        # Three being steered into the running turn, two with the same words: Hermes wrote
        # "Use red" into the chat once already.
        {"seq": 6, "admission_id": "a6", "status": "terminal", "outcome": "steering",
         "request_id": "desk-6", "principal_id": "uid:501", "payload": {"text": "Use red"}},
        {"seq": 7, "admission_id": "a7", "status": "terminal", "outcome": "steering",
         "request_id": "desk-7", "principal_id": "uid:501", "payload": {"text": "Two coats"}},
        {"seq": 8, "admission_id": "a8", "status": "terminal", "outcome": "steering",
         "request_id": "desk-8", "principal_id": "uid:501", "payload": {"text": "Use red"}},
    ]
    rows = [
        {"id": 1, "role": "user", "content": steered("Two coats"), "display_kind": "steer"},
        {"id": 2, "role": "user", "content": "Paint",
         "display_metadata": {"submission_id": "r1"}},
        {"id": 3, "role": "assistant", "content": "On it."},
        {"id": 4, "role": "user", "content": steered("Use red"), "display_kind": "steer"},
    ]
    look = observed(runs=[run(1, "r1"), run(2, "r2")])
    for module in (task_links, task_chat):
        monkeypatch.setattr(module, "observe",
                            lambda **kw: look(**{k: v for k, v in kw.items() if k != "home"}))
    chat = task_chat.read_chat(tmp_path, owner, link, chats=Transcript(rows, pending))["chat"]
    assert chat["queued"] == 4  # every queued prompt, as before
    # Steer is offered because a turn runs, and names that turn (its admission and generation)
    # for the press to send back. Each one being steered stays listed until Hermes
    # settles its own admission: the words in the thread never say which message they were.
    assert chat["queue"] == [
        {"id": "a3", "key": "key-0001", "text": "Also the totals", "state": "queued",
         "can": ["edit", "steer", "remove"], "turn": "a1:3"},
        {"id": "a4", "key": None, "text": "And a chart", "state": "queued",
         "can": ["edit", "steer", "remove"], "turn": "a1:3"},
        {"id": "a6", "key": None, "text": "Use red", "state": "steering", "can": []},
        {"id": "a7", "key": None, "text": "Two coats", "state": "steering", "can": []},
        {"id": "a8", "key": None, "text": "Use red", "state": "steering", "can": []},
    ]
    assert [e["text"] for e in chat["entries"] if e.get("steer")] == ["Two coats", "Use red"]


def test_the_read_names_the_turn_running_in_the_chat_for_steer_from_the_box(
        tmp_path, monkeypatch):
    """The popup's Steer from the box sends back the turn on screen at the press, never one the
    send's answer names after another turn began."""
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    for module in (task_links, task_chat):
        monkeypatch.setattr(module, "observe", lambda **kw: observed(runs=[run(1, "r1")])(
            **{k: v for k, v in kw.items() if k != "home"}))
    # Compressed: the chat opens at its newest segment, while Hermes keeps every admission on
    # the chat's own session (its test_session_mutation_compress).
    started = {"seq": 1, "admission_id": "a1", "status": "started", "request_id": "r1",
               "generation": 3, "principal_id": "uid:501", "payload": {"text": "Paint"},
               "target_session_id": "chat-1"}
    read = task_chat.read_chat(tmp_path, owner, link,
                               chats=Transcript([], [started], tip="chat-1b"))["chat"]
    assert (read["session"], read["running"], read["turn"]) == ("chat-1b", True, "a1:3")
    # id: the chat itself, the one the task holds, which compression keeps; the popup tells a
    # chat that replaced it under the same task by it, never by the segment it opens at.
    assert read["id"] == "chat-1"
    idle = task_chat.read_chat(tmp_path, owner, link, chats=Transcript([], []))["chat"]
    assert idle["turn"] is None
    assert idle["id"] == idle["session"] == "chat-1"


def test_a_picture_hermes_described_for_a_model_that_cannot_see_shows_as_it_was_sent(
        tmp_path, monkeypatch):
    """For a model that cannot see, Hermes puts a description of the picture (or a note to look at
    it, with its cache path) into the message's words, and keeps no typed ask for a message that
    is text by then. The row Hermes admitted says what the person sent: the thread shows those
    words and the picture, never the description or the path. A board prompt it admitted stays
    the board's own, shown as nothing."""
    import contextlib

    from reminders_kanban.execution.chat import IMAGE_ONLY, Chats
    from reminders_kanban.execution.runner import STANDING

    hermes(monkeypatch)
    store = Store()
    sent = {"text": "@file:.hermes/attachments/plan.md\n\nCheck the photo",
            "attachments_v1": {"media": [{"path": "/c/in/ab.png", "sha256": "ab", "size": 9}]}}
    alone = {"text": IMAGE_ONLY, "attachments_v1": {"media": [{"path": "/c/in/cd.png"}]}}
    described = ("[The user attached an image. Here's what it contains:\nA red square.]\n"
                 "[If you need a closer look, use vision_analyze with image_url: "
                 "/Users/x/.hermes/cache/images/img_ab.png]\n\n")
    referenced = ("[The user attached an image: cd.png]\n[Examine it with the vision_analyze "
                  "tool using image_url: /Users/x/.hermes/cache/images/cd.png]\n\n")
    store.prompts["chat-1"] = [
        AdmissionRow(1, "terminal", "reminders-kanban-typed:k1", 1, "a1", "chat-1",
                     "completed", sent),
        AdmissionRow(2, "terminal", "reminders-kanban-typed:k2", 2, "a2", "chat-1",
                     "completed", alone),
        AdmissionRow(3, "terminal", "board-1", 3, "a3", "chat-1", "completed",
                     {"text": STANDING})]
    store.messages.read_transcript = lambda session_id, request: [
        MessageRow(id=1, session_id=session_id, role="user",
                   content=f"{described}@file:.hermes/attachments/plan.md\n\nCheck the photo",
                   display_metadata={"submission_id": "reminders-kanban-typed:k1"}),
        MessageRow(id=2, session_id=session_id, role="user", content=f"{referenced}{IMAGE_ONLY}",
                   display_metadata={"submission_id": "reminders-kanban-typed:k2"}),
        MessageRow(id=3, session_id=session_id, role="user", content="Looks fine to me",
                   display_metadata={"submission_id": "board-1"})]
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    rows = Chats(tmp_path).transcript("chat-1")[0]
    shown = [e for e in entries(rows, TASK, [], [])["entries"] if e["kind"] == "user"]
    assert [(e["text"], e.get("attachments")) for e in shown] == [
        ("Check the photo", [{"kind": "file", "name": "plan.md"}, {"kind": "image"}]),
        (IMAGE_ONLY, [{"kind": "image"}]),
        (None, None)]
    assert "vision_analyze" not in json.dumps(shown) and "red square" not in json.dumps(shown)


def test_an_older_untagged_failed_turn_notice_is_still_hermes_notice(tmp_path, monkeypatch):
    import contextlib

    from reminders_kanban.execution.chat import Chats

    hermes(monkeypatch)
    store = Store()
    store.messages.read_transcript = lambda session_id, request: [
        MessageRow(id=2, session_id=session_id, role="assistant", content="Checked two of four."),
        MessageRow(id=3, session_id=session_id, role="assistant", content=OLD_NOTICE)]
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(store))
    rows = Chats(tmp_path).transcript("chat-1")[0]
    said = [e for e in entries(rows, TASK, [], [])["entries"] if e["kind"] == "assistant"]
    assert [(e["text"], e.get("failedTurn", False)) for e in said] == [
        ("Checked two of four.", False), (OLD_NOTICE, True)]


def test_the_route_reads_only_the_resolved_tasks_own_chat(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    # Hermes admissions always carry their own id and the chat's session.
    started = {"status": "started", "request_id": "x", "admission_id": "a1",
               "target_session_id": "chat-1", "generation": 1}
    chats = Transcript(ROWS["running"], [started, {"status": "queued"}])
    monkeypatch.setattr(
        task_links,
        "observe",
        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}),
    )
    monkeypatch.setattr(
        task_chat,
        "observe",
        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}),
    )
    result = task_chat.read_chat(tmp_path, owner, link, chats=chats)
    assert chats.asked == ["chat-1"]
    assert (
        result["status"] == "resolved"
        and result["chat"]["running"]
        and result["chat"]["queued"] == 1
    )
    assert result["chat"]["entries"][-1]["status"] == "running"
    assert result["chat"]["session"] == "chat-1"  # what Open in Hermes opens in Desktop

    # Another owner or an unknown link never reads a chat.
    assert task_chat.read_chat(tmp_path, "other", link, chats=chats)["status"] == "wrong_owner"
    assert task_chat.read_chat(tmp_path, owner, "nope", chats=chats)["status"] == "not_found"
    assert chats.asked == ["chat-1"]

    # A task from before chats, or one whose chat was deleted: no preview, the thread stays.
    monkeypatch.setattr(
        task_chat,
        "observe",
        lambda **kw: observed(None)(**{k: v for k, v in kw.items() if k != "home"}),
    )
    assert task_chat.read_chat(tmp_path, owner, link, chats=chats)["chat"] is None
    monkeypatch.setattr(
        task_chat,
        "observe",
        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}),
    )
    gone = task_chat.read_chat(tmp_path, owner, link, chats=Transcript([], missing=True))
    assert gone["chat"] is None and gone["missing"]


def test_route_boundary(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    app = FastAPI()
    app.include_router(task_chat.router)
    client = TestClient(app)
    monkeypatch.setattr(task_chat, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(
        task_chat,
        "observe",
        lambda **kw: observed(None)(**{k: v for k, v in kw.items() if k != "home"}),
    )
    response = client.get(f"/task-links/{owner}/{link}/chat")
    assert response.json()["status"] == "resolved" and response.json()["chat"] is None
    assert response.headers["cache-control"] == "no-store"
    assert client.post(f"/task-links/{owner}/{link}/chat").status_code == 405
    monkeypatch.setattr(task_chat, "profile_home", lambda: None)
    assert client.get(f"/task-links/{owner}/{link}/chat").json() == {"status": "unavailable_owner"}
