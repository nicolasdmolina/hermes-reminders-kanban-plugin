"""Files and pictures sent with a message from the task popup (task chat parity, ticket 07).

They go as Desktop's composer sends them: staged from their bytes after the attach, a picture as
an explicit attachment and a file as a reference ahead of the words. The same key is the same
message on every try, files and pictures included, and never another task's."""

import base64

import pytest
import test_execution
import test_typed
from test_typed import KEY, OTHER, popup, refused, says, turn_of, working

from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import typed

world = test_execution.world
admission = test_typed.admission
routes = test_typed.routes

PNG = b"\x89PNG\r\n\x1a\n" + bytes(24)
JPEG = b"\xff\xd8\xff\xe0" + bytes(24)
WEBP = b"RIFF\x10\x00\x00\x00WEBPVP8 " + bytes(16)


def url(raw, mime="application/octet-stream"):
    return f"data:{mime};base64,{base64.b64encode(raw).decode()}"


def picture(name="shot.png", raw=PNG):
    return {"kind": "image", "name": name, "data": url(raw, "image/png")}


def note(name="plan.md", raw=b"# Plan\n"):
    return {"kind": "file", "name": name, "data": url(raw, "text/markdown")}


def test_a_picture_alone_goes_as_one_message_that_can_only_be_removed(world, admission):
    task, run_id, chat_id = working(world)
    sent = typed.send(admission, task, key=KEY, text="", attachments=[picture()])
    [entry] = popup(world, chat_id)
    assert entry["payload"]["text"] == chat_module.IMAGE_ONLY
    assert len(entry["payload"]["attachments_v1"]["media"]) == 1
    assert sent["attachments"] == [{"kind": "image"}] and sent["can"] == ["remove"]
    assert world.chats.staged == [("image", chat_id, "shot.png")]


def test_files_go_as_references_ahead_of_the_words_and_the_row_shows_them_apart(
        world, admission):
    task, run_id, chat_id = working(world)
    sent = typed.send(admission, task, key=KEY, text="Read these",
                      attachments=[note(), picture(), note("data.csv", b"a,b\n")])
    [entry] = popup(world, chat_id)
    assert entry["payload"]["text"] == (
        "@file:attachments/plan.md\n@file:attachments/data.csv\n\nRead these")
    assert sent["text"] == "Read these"
    assert sent["attachments"] == [{"kind": "file", "name": "plan.md"},
                                   {"kind": "file", "name": "data.csv"}, {"kind": "image"}]
    # Waiting while a turn runs, it offers neither Edit nor Steer: both would lose the files.
    [row] = typed.waiting(world.chats.prompts(chat_id), set())
    assert row == {**sent, "can": ["remove"]}
    assert says(world, run_id)[0]["refs"] == [
        "@file:attachments/plan.md", "@file:attachments/data.csv"]


def test_edit_and_steer_refuse_a_message_with_files_and_remove_takes_it_back(world, admission):
    task, run_id, chat_id = working(world)
    sent = typed.send(admission, task, key=KEY, text="Read this", attachments=[note()])
    with refused("unsupported"):
        typed.edit(admission, task, sent["id"], key=OTHER, text="Read that")
    with refused("unsupported"):
        typed.steer(admission, task, sent["id"], key="press-0001",
                    turn=turn_of(world.chats, chat_id))
    [entry] = popup(world, chat_id)
    assert entry["status"] == "queued" and entry["payload"]["text"].startswith("@file:")
    typed.withdraw(admission, task, sent["id"])
    assert chat_module.fate(popup(world, chat_id)[0]) == "cancelled"


@pytest.mark.parametrize("lost", ["never", "lost"])
def test_a_retry_after_a_lost_answer_is_the_same_message_files_included(
        world, admission, lost):
    """No answer came: Hermes may have the message or not. The same key again sends the same
    message once, with the references its first try staged (a file staged again would get
    another name), or answers the one Hermes has."""
    task, run_id, chat_id = working(world)
    carried = [note(), picture()]
    world.chats.submit = lost
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Read this", attachments=carried)
    world.chats.submit = "ok"
    again = typed.send(admission, task, key=KEY, text="Read this", attachments=carried)
    [entry] = popup(world, chat_id)
    assert again["id"] == entry["admission_id"] and again["text"] == "Read this"
    assert entry["payload"]["text"] == "@file:attachments/plan.md\n\nRead this"
    assert len(entry["payload"]["attachments_v1"]["media"]) == 1
    assert world.chats.attachment_names == {"plan.md"}  # the file was staged once
    assert [kind for kind, *_ in world.chats.staged].count("file") == 1
    # The same key with other files, other pictures or none is another message.
    for other in ([note()], [note(), picture(raw=JPEG)], [note("other.md"), picture()], None):
        with refused("conflict"):
            typed.send(admission, task, key=KEY, text="Read this", attachments=other)
    assert len(popup(world, chat_id)) == 1


def test_a_key_is_never_another_tasks_message_or_files(world, admission):
    first, first_run, first_chat = working(world)
    second, second_run, second_chat = working(world)
    world.chats.submit = "never"
    with refused("unconfirmed"):
        typed.send(admission, first, key=KEY, text="Mine", attachments=[note("mine.md")])
    world.chats.submit = "ok"
    typed.send(admission, second, key=KEY, text="Yours", attachments=[note("yours.md")])
    [theirs] = popup(world, second_chat)
    assert theirs["payload"]["text"] == "@file:attachments/yours.md\n\nYours"
    assert popup(world, first_chat) == []
    assert says(world, second_run)[0]["refs"] == ["@file:attachments/yours.md"]
    again = typed.send(admission, first, key=KEY, text="Mine", attachments=[note("mine.md")])
    [mine] = popup(world, first_chat)
    assert again["id"] == mine["admission_id"]
    assert mine["payload"]["text"] == "@file:attachments/mine.md\n\nMine"
    assert says(world, first_run)[0]["refs"] == ["@file:attachments/mine.md"]


def test_words_alone_keep_the_digest_they_always_had(world, admission):
    """A send recorded before attachments existed is still the same message."""
    assert typed._digest("Use red") == typed._digest("Use red", [])
    assert typed._digest("Use red") != typed._digest("Use red", typed.checked([note()]))


def test_a_send_hermes_cannot_stage_sends_nothing_and_the_key_can_go_again(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.stage_answer = "invalid_params"
    with refused("invalid"):
        typed.send(admission, task, key=KEY, text="Hi", attachments=[note()])
    world.chats.stage_answer = "storage_unavailable"
    with refused("unavailable"):
        typed.send(admission, task, key=KEY, text="Hi", attachments=[note()])
    assert popup(world, chat_id) == [] and says(world, run_id) == []
    world.chats.stage_answer = "ok"
    sent = typed.send(admission, task, key=KEY, text="Hi", attachments=[note()])
    assert sent["state"] == "queued" and len(popup(world, chat_id)) == 1


def test_what_a_send_may_carry(world, admission, monkeypatch):
    task, run_id, chat_id = working(world)
    monkeypatch.setattr(typed, "ATTACH_BYTES", 64)
    monkeypatch.setattr(typed, "ATTACH_TOTAL", 100)
    wrong = [
        [note()] * 11,  # more than Hermes takes in one message
        [note(raw=bytes(65))],  # one too big
        [note(raw=bytes(60)), note("b.md", bytes(60))],  # too much in all
        [note(raw=b"")],
        [picture(raw=b"%PDF-1.7 not a picture")],  # a picture Hermes would not admit
        [{**note(), "data": "data:text/plain;base64,@@@"}],
        [{**note(), "data": "/Users/someone/secret.txt"}],
        [{**note(), "path": "/etc/hosts"}],  # nothing names a path
        [{**note(), "kind": "folder"}],
        [note("../up.md")], [note("a\\b.md")], [note("..")], [note(" ")], [note("a\nb")],
        [note("x" * 256)], "plan.md", [None],
    ]
    for carried in wrong:
        with refused("invalid"):
            typed.send(admission, task, key=KEY, text="Hi", attachments=carried)
    with refused("invalid"):  # words alone must say something
        typed.send(admission, task, key=KEY, text="  ", attachments=[])
    assert world.chats.said == [] and world.chats.staged == []


def test_a_picture_goes_to_hermes_under_its_bytes_extension():
    named = {item["name"]: item["filename"] for item in typed.checked([
        picture("shot.png", JPEG), picture("photo.JPEG", JPEG), picture("scan", PNG),
        picture("art.webp", WEBP), picture("art.gif", PNG)])}
    assert named == {"shot.png": "shot.jpg", "photo.JPEG": "photo.JPEG", "scan": "scan.png",
                     "art.webp": "art.webp", "art.gif": "art.png"}


def test_the_send_route_takes_files_and_pictures_by_their_bytes_only(routes):
    client, owner, link, calls, home = routes
    base = f"/task-links/{owner}/{link}/chat/messages"
    carried = [note(), picture()]
    assert client.post(base, json={"key": KEY, "text": "Hi", "attachments": carried,
                                   "intent": "redirect"}).json() == {
        "status": "refused", "reason": "invalid"}
    assert client.post(base, json={"key": KEY, "text": "", "attachments": carried}).json()[
        "status"] == "sent"
    assert calls == [("send", ("admission", home), "t", KEY, "", carried)]
    for item in ({**note(), "path": "/etc/hosts"}, {**note(), "kind": "folder"},
                 {"kind": "file", "name": "a.md"}, {**note(), "data": 5}):
        assert client.post(base, json={"key": KEY, "text": "Hi",
                                       "attachments": [item]}).status_code == 422
    assert len(calls) == 1
