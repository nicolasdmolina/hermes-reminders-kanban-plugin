"""Files and pictures sent with Reply and Ask for changes (task chat parity, ticket 11).

The reply and its files are saved together, before the task moves on. The board keeps the bytes
until the task is done or archived, and every turn that carries the reply stages them anew, as
the popup's box does (ticket 07). The journal names each file by kind, name and digest, never
its bytes, and a replay needs none."""

import json
import threading

import pytest
import test_execution
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_attention import conversation, submission  # noqa: F401
from test_delegation import ready, setup  # noqa: F401
from test_execution import hand, running, settle, start
from test_typed_attachments import JPEG, note, picture

from reminders_kanban.api.attention import router
from reminders_kanban.api.delegation import service
from reminders_kanban.execution import OperationConflict, board, tools, typed
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import runner as runner_module
from reminders_kanban.workflow.attention import Attention

world = test_execution.world


def asked(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    return task, chat_id


def delivered(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Painted it blue")["ok"]
    settle(world, task)
    return task, chat_id


def test_a_reply_and_its_files_go_with_the_next_turn_in_their_order(world):
    task, chat_id = asked(world)
    files = typed.checked([note(), picture(), note("data.csv", b"a,b\n")])
    comment = world.control.comment(task, "answer", "This shade", files)
    seen = world.control.observe(task)["comments"]
    assert seen[-1]["id"] == comment and seen[-1]["attachments"] == [
        {"kind": "file", "name": "plan.md"}, {"kind": "image", "name": "shot.png"},
        {"kind": "file", "name": "data.csv"}]
    assert "base64" not in json.dumps(seen)
    assert world.control.resume(task)
    start(world, task)
    # Staged after the attach, then named in one finite board turn, as Desktop's composer sends.
    assert world.chats.staged[-3:] == [("image", chat_id, "shot.png"),
                                       ("file", chat_id, "plan.md"),
                                       ("file", chat_id, "data.csv")]
    [sent] = world.chats.submitted
    assert sent["text"] == ("@file:attachments/plan.md\n@file:attachments/data.csv\n\n"
                            "This shade")
    assert len(sent["pictures"]) == 1 and sent["finite"]
    entry = world.chats.entries(chat_id, typed=False)[-1]
    assert len(entry["payload"]["attachments_v1"]["media"]) == 1
    assert entry["payload"]["finite"]


def test_a_change_request_can_be_files_alone(world):
    task, chat_id = delivered(world)
    assert world.control.request_changes(task, "changes", "  ", typed.checked([note()]))
    start(world, task)
    assert world.chats.last(chat_id) == "@file:attachments/plan.md"
    [reply] = [c for c in world.control.observe(task)["comments"] if c["attachments"]]
    assert reply["body"] == ""


def test_a_picture_alone_asks_what_it_shows(world):
    task, chat_id = asked(world)
    world.control.comment(task, "answer", "", typed.checked([picture()]))
    assert world.control.resume(task)
    start(world, task)
    assert world.chats.last(chat_id) == chat_module.IMAGE_ONLY


def test_a_reply_key_matches_by_digest_and_never_takes_other_files(world):
    task, _ = asked(world)
    files = typed.checked([picture()])
    first = world.control.comment(task, "answer", "Navy", files)
    # A replay names the files by kind, name and digest: no bytes needed.
    digests = [{k: f[k] for k in ("kind", "name", "sha")} for f in files]
    assert world.control.comment(task, "answer", "Navy", digests) == first
    with pytest.raises(OperationConflict):
        world.control.comment(task, "answer", "Navy", typed.checked([picture(raw=JPEG)]))
    with pytest.raises(OperationConflict):
        world.control.comment(task, "answer", "Navy")
    with pytest.raises(ValueError):
        world.control.comment(task, "other", "", ())
    # A new reply is never saved without its bytes.
    with pytest.raises(ValueError):
        world.control.comment(task, "other", "Navy", digests)
    assert len(board.list_comments(world.conn, task)) == 1


def test_a_reply_whose_prompt_a_pause_withdrew_is_sent_again_with_its_files(world):
    task, chat_id = asked(world)
    world.control.comment(task, "answer", "Navy", typed.checked([picture(), note()]))
    assert world.control.resume(task)
    world.chats.type(chat_id, "Is it dry?")
    running(world, chat_id, typed=True)
    start(world, task, run=False)
    assert world.control.pause(task)["worker_stop_verified"]
    assert world.control.resume(task)
    start(world, task)
    first, again = world.chats.submitted
    assert again["text"] == first["text"].replace("plan.md", "plan-2.md")
    assert again["pictures"] == first["pictures"]


def test_a_refused_file_fails_the_attempt_visibly_and_retry_sends_it(world):
    task, chat_id = asked(world)
    world.control.comment(task, "answer", "Navy", typed.checked([note()]))
    assert world.control.resume(task)
    world.chats.stage_answer = "invalid_params"
    run_id, _ = start(world, task, run=False)
    failed = board.get_task(world.conn, task)
    assert (failed.status, failed.block_kind) == ("blocked", "failed")
    assert board.get_run(world.conn, run_id).metadata["submit"]["refused"]
    assert world.chats.last(chat_id) != "Navy"  # nothing went out without its file
    world.chats.stage_answer = "ok"
    assert world.control.resume(task)
    start(world, task)
    assert world.chats.last(chat_id) == "@file:attachments/plan.md\n\nNavy"


def test_a_new_chat_carries_every_earlier_reply_with_its_files(world):
    task, chat_id = asked(world)
    world.control.comment(task, "answer", "", typed.checked([note()]))
    assert world.control.resume(task)
    world.chats.delete(chat_id)
    start(world, task, run=False)
    [sent] = world.chats.submitted
    assert sent["session"] != chat_id
    assert sent["text"].startswith("@file:attachments/plan.md\n\nA person handed you this task")
    assert "\n- (attached: plan.md)\n" in sent["text"]
    assert runner_module.LATEST in sent["text"]


def test_finishing_the_task_keeps_the_names_and_lets_go_of_the_bytes(world):
    task, _ = delivered(world)
    comment = world.control.comment(task, "changes", "Darker", typed.checked([picture()]))
    assert board.held_files(world.conn, [comment])[0]["data"].startswith("data:image/png")
    board.archive_task(world.conn, task)
    assert board.held_files(world.conn, [comment])[0]["data"] is None
    assert board.reply_files(world.conn, task)[comment][0]["name"] == "shot.png"


def test_a_reply_with_released_files_is_never_sent_without_them(world):
    task, chat_id = asked(world)
    world.control.comment(task, "answer", "Navy", typed.checked([note()]))
    assert world.control.resume(task)
    world.conn.execute("UPDATE rk_reply_files SET data=NULL")
    run_id, _ = start(world, task, run=False)
    assert board.get_task(world.conn, task).status == "blocked"
    assert "no longer held" in board.get_run(world.conn, run_id).error
    assert world.chats.last(chat_id) != "Navy"


# The attention journal: one reply per key, files by digest, never bytes.

def with_files(owner):
    saved = {}

    def comment(task, key, text, files=()):
        saved.setdefault(key, (text.strip(), list(files)))
        return list(saved).index(key) + 1

    owner.comment = comment
    owner.commented = lambda task, key: list(saved).index(key) + 1 if key in saved else None
    owner.request_changes = lambda task, key, text, files=(): (
        comment(task, key, text, files), owner.resume(task))[1]
    return saved


def journal(attention, key):
    with attention.owner.store.connection() as db:
        row = db.execute("SELECT request FROM attention_submissions WHERE key=?",
                         (key,)).fetchone()
    return row["request"]


def test_a_submission_journals_digests_and_saves_the_bytes_with_the_reply(conversation):  # noqa: F811
    attention, _, owner, admission, phase, _ = conversation
    saved = with_files(owner)
    phase("question")
    body = dict(submission(attention), text="", attachments=[picture(), note()])
    before = admission.starts
    assert attention.submit(**body)["status"] == "submitted"
    request = journal(attention, "one")
    assert "base64" not in request
    assert [kind for kind, _, _ in json.loads(request)["attachments"]] == ["image", "file"]
    [(text, files)] = saved.values()
    assert text == "" and [f["name"] for f in files] == ["shot.png", "plan.md"]
    assert all(f["data"].startswith("data:") for f in files)
    # The same key is the same message: other files are not.
    with pytest.raises(OperationConflict):
        attention.submit(**dict(body, attachments=[picture(raw=JPEG)]))
    assert attention.submit(**body)["status"] == "submitted"
    assert admission.starts == before + 1


def test_a_lost_change_request_settles_from_its_digests(conversation):  # noqa: F811
    attention, _, owner, admission, phase, _ = conversation
    saved = with_files(owner)
    phase("result")
    body = dict(submission(attention, "request_changes"), attachments=[note()])
    before = admission.starts
    resume = owner.resume
    owner.resume = lambda task: (_ for _ in ()).throw(OSError("lost response"))
    with pytest.raises(OSError):
        attention.submit(**body)
    owner.resume = resume
    attention.recover()
    [(_, files)] = saved.values()
    assert [f["name"] for f in files] == ["plan.md"] and admission.starts == before + 1
    assert attention.submit(**body)["status"] == "submitted"
    assert admission.starts == before + 1


def test_words_or_files_are_required_and_bad_files_are_refused(conversation):  # noqa: F811
    attention, _, owner, _, phase, _ = conversation
    with_files(owner)
    phase("question")
    body = submission(attention)
    with pytest.raises(ValueError):
        attention.submit(**dict(body, text=" "))
    with pytest.raises(ValueError, match="attachments refused"):
        attention.submit(**dict(body, attachments=[{"kind": "image", "name": "x.png",
                                                     "data": "data:image/png;base64,AAAA"}]))
    with pytest.raises(ValueError, match="attachments refused"):
        attention.submit(**dict(body, attachments=[{"kind": "file", "name": "a",
                                                     "path": "/etc/hosts"}]))


def test_http_takes_files_alone_and_never_a_path(conversation):  # noqa: F811
    attention, _, owner, _, phase, _ = conversation
    saved = with_files(owner)
    phase("question")
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[service] = lambda: attention.owner
    client = TestClient(app)
    body = dict(submission(attention), text="", attachments=[note()])
    assert client.post("/attention/submissions", json=body).json()["status"] == "submitted"
    assert len(saved) == 1
    path = dict(body, key="two", attachments=[dict(note(), path="/etc/hosts")])
    assert client.post("/attention/submissions", json=path).status_code == 422
    assert client.post("/attention/submissions",
                       json=dict(body, key="three", attachments=None, text="")
                       ).json()["status"] == "attention"


# A reply whose save broke off: replaced only when it never reached Hermes, finished when it did.

def broken_off(attention, owner, body, *, written):
    """Leaves ``body`` journaled as pending, as a crash or a lost answer would: its reply save
    failed before the reply was stored (written=False) or after (written=True)."""
    store = owner.comment

    def failing(task, key, text, files=()):
        if written:
            store(task, key, text, files)
        raise OSError("lost")

    owner.comment = failing
    with pytest.raises(OSError):
        attention.submit(**body)
    owner.comment = store


def receipt_of(attention, key):
    with attention.owner.store.connection() as db:
        row = db.execute("SELECT receipt FROM attention_submissions WHERE key=?",
                         (key,)).fetchone()
    return json.loads(row["receipt"])


def test_a_reply_key_reads_back_only_once_written(world):
    task, _ = asked(world)
    assert world.control.commented(task, "answer") is None
    comment = world.control.comment(task, "answer", "Navy", typed.checked([note()]))
    assert world.control.commented(task, "answer") == comment


def test_a_reply_that_never_saved_can_be_sent_again_without_its_lost_file(conversation):  # noqa: F811
    attention, _, owner, admission, phase, _ = conversation
    saved = with_files(owner)
    phase("question")
    first = dict(submission(attention), text="Navy", attachments=[note()])
    before = admission.starts
    broken_off(attention, owner, first, written=False)
    assert not saved
    # The file's bytes are gone from the box: the words go again, alone, under a new key.
    again = dict(first, key="two", attachments=None)
    assert attention.submit(**again)["status"] == "submitted"
    assert list(saved) == [receipt_of(attention, "two")["comment_key"]]
    assert receipt_of(attention, "one")["status"] == "replaced"
    assert admission.starts == before + 1
    # The first send, retried late, writes nothing and starts nothing.
    late = attention.submit(**first)
    assert (late["status"], late["reason"]) == ("conflict", "attention_already_submitted")
    assert late["submission"]["key"] == "two"
    assert len(saved) == 1 and admission.starts == before + 1
    # A third send after the replacement is refused too.
    third = attention.submit(**dict(again, key="three", text="Teal"))
    assert third["reason"] == "attention_already_submitted"
    assert len(saved) == 1 and admission.starts == before + 1


def test_a_reply_saved_before_its_answer_was_lost_is_finished_not_replaced(conversation):  # noqa: F811
    attention, _, owner, admission, phase, _ = conversation
    saved = with_files(owner)
    phase("question")
    first = dict(submission(attention), text="Navy", attachments=[note()])
    before = admission.starts
    broken_off(attention, owner, first, written=True)
    out = attention.submit(**dict(first, key="two", attachments=None))
    assert (out["status"], out["reason"]) == ("conflict", "attention_already_submitted")
    assert out["submission"]["key"] == "one" and out["submission"]["status"] == "submitted"
    assert len(saved) == 1 and admission.starts == before + 1
    assert attention.submit(**first)["status"] == "submitted"
    assert len(saved) == 1 and admission.starts == before + 1


def test_two_replacements_at_once_send_one_reply(conversation):  # noqa: F811
    attention, _, owner, admission, phase, _ = conversation
    saved = with_files(owner)
    phase("question")
    first = dict(submission(attention), text="Navy", attachments=[note()])
    before = admission.starts
    broken_off(attention, owner, first, written=False)
    store, other = owner.comment, {}

    def racing(task, key, text, files=()):
        # Another replacement arrives while this one saves its reply. It waits its turn.
        late = dict(first, key="three", text="Teal", attachments=None)
        other["thread"] = threading.Thread(
            target=lambda: other.update(out=Attention(attention.owner).submit(**late)))
        other["thread"].start()
        other["thread"].join(0.3)
        assert other["thread"].is_alive()
        return store(task, key, text, files)

    owner.comment = racing
    assert attention.submit(**dict(first, key="two", attachments=None))["status"] == "submitted"
    owner.comment = store
    other["thread"].join(10)
    assert other["out"]["reason"] == "attention_already_submitted"
    assert len(saved) == 1 and admission.starts == before + 1
