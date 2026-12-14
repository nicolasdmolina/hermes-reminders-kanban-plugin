"""Nothing from the popup changes what Hermes works on against the board's own record
(composer parity, ticket 05, round 4, C35).

Two things on record close a task's chat to the popup: a check-off of the reminder that the
workflows took for the person's acceptance (``TaskControl.checked_off``), and an attempt whose
first prompt Hermes has not shown yet. Send, Edit and Steer read both when the request arrives
and again right before the call to Hermes goes out, because a tick of the workflows takes no
lock. Judged from what the stand-in for Hermes received."""

import pytest
import test_execution
from test_execution import result_in_chat, running, start
from test_typed import KEY, OTHER, offered, popup, refused, says, steer

from reminders_kanban.execution import board, typed
from reminders_kanban.execution.admission import Admission

world = test_execution.world

EDIT, PRESS = "edit-0001", "press-0001"


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def followed(world, admission):
    """A result the person typed a follow-up on in Desktop: that turn runs, the board follows
    it, and a message from the popup waits behind it."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    world.runner.reconcile(world.conn)
    assert world.control.following(task)
    return task, chat_id, typed.send(admission, task, key=KEY, text="Use red")


def untouched(world, chat_id):
    """Hermes got no edit and no steer, and the popup's message still waits as it was sent."""
    [entry] = popup(world, chat_id)
    return (world.chats.replaced == [] and world.chats.steers == []
            and (entry["text"], entry["status"]) == ("Use red", "queued"))


# -- A check-off the board recognized -----------------------------------------------------------


def test_after_a_recognized_check_off_send_edit_and_steer_are_refused_and_hermes_gets_nothing(
        world, admission):
    task, chat_id, waiting = followed(world, admission)
    assert world.control.checked_off(task)  # a tick read the reminder checked off
    with refused("closed"):
        steer(admission, task, waiting["id"])
    with refused("closed"):
        typed.edit(admission, task, waiting["id"], key=EDIT, text="Use green")
    with refused("closed"):
        typed.send(admission, task, key=OTHER, text="Two coats")
    assert untouched(world, chat_id) and len(world.chats.said) == 1

    # Unchecked again: the chat takes the person's changes again.
    world.control.unchecked(task)
    edited = typed.edit(admission, task, waiting["id"], key=EDIT, text="Use green")
    steer(admission, task, edited["id"])
    assert world.chats.steers == [edited["id"]]


@pytest.mark.parametrize("act", ["steer", "edit", "send"])
def test_a_check_off_recognized_while_the_call_attaches_stops_it_before_it_goes_out(
        world, admission, act):
    """The workflows' tick takes no lock, so it can land after the request was read. The last
    look is right before the call to Hermes: the check-off stands by then, so nothing is sent."""
    task, chat_id, waiting = followed(world, admission)
    row = offered(world, chat_id, waiting)
    world.chats.on_attach = lambda: world.control.checked_off(task)
    say = world.chats.say

    def attach_then_say(*args, **kwargs):
        world.chats.on_attach()
        return say(*args, **kwargs)

    world.chats.say = attach_then_say
    with refused("closed"):
        if act == "steer":
            typed.steer(admission, task, waiting["id"], key=PRESS, turn=row["turn"])
        elif act == "edit":
            typed.edit(admission, task, waiting["id"], key=EDIT, text="Use green")
        else:
            typed.send(admission, task, key=OTHER, text="Two coats")
    world.chats.on_attach, world.chats.say = None, say
    assert board.checked_off(world.conn, task)
    assert untouched(world, chat_id)
    assert [e["text"] for e in popup(world, chat_id)] == ["Use red"]  # no second message landed
    # The same request again is answered the same way, and still sends nothing.
    with refused("closed"):
        if act == "steer":
            typed.steer(admission, task, waiting["id"], key=PRESS, turn=row["turn"])
        elif act == "edit":
            typed.edit(admission, task, waiting["id"], key=EDIT, text="Use green")
        else:
            typed.send(admission, task, key=OTHER, text="Two coats")
    assert untouched(world, chat_id)


def test_a_check_off_recognized_during_steers_last_turn_read_stops_it_before_it_goes_out(
        world, admission, monkeypatch):
    """Sol round 5, C35. Steer's last look reads which turn runs from Hermes. A tick can land
    during that read, so the board's record is read after it: nothing is steered."""
    task, chat_id, waiting = followed(world, admission)
    row = offered(world, chat_id, waiting)
    prompts, attached, ticked = world.chats.prompts, [], []

    def read_then_tick(*args, **kwargs):
        rows = prompts(*args, **kwargs)
        if attached and not ticked:  # Steer's read of the running turn after the call attached
            ticked.append(world.control.checked_off(task))
        return rows

    monkeypatch.setattr(world.chats, "prompts", read_then_tick)
    world.chats.on_attach = lambda: attached.append(True)
    with refused("closed"):
        typed.steer(admission, task, waiting["id"], key=PRESS, turn=row["turn"])
    world.chats.on_attach = None
    assert ticked and board.checked_off(world.conn, task)
    assert untouched(world, chat_id)


# -- An attempt whose first prompt Hermes has not shown -----------------------------------------


def unconfirmed(world):
    """The attempt's first prompt went out with no answer, and the person typed two messages in
    Desktop meanwhile: the first runs, the second waits."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    world.chats.submit = "late"
    _, chat_id = start(world, task, run=False)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    return task, chat_id, world.chats.type(chat_id, "Use red")


def test_edit_and_steer_put_nothing_in_hermes_while_the_first_prompt_is_unconfirmed(
        world, admission):
    task, chat_id, waiting = unconfirmed(world)
    with refused("not_yet"):
        typed.edit(admission, task, waiting["admission_id"], key=EDIT, text="Use green")
    with refused("not_yet"):
        steer(admission, task, waiting["admission_id"])
    assert world.chats.replaced == [] and world.chats.steers == []
    assert world.chats.find(chat_id, admission=waiting["admission_id"])["status"] == "queued"

    world.chats.commit_late()  # Hermes shows the board's prompt: the chat takes changes
    world.chats.submit = "ok"
    edited = typed.edit(admission, task, waiting["admission_id"], key=EDIT, text="Use green")
    assert world.chats.replaced == [(waiting["admission_id"], "Use green", typed.PREFIX + EDIT)]
    steer(admission, task, edited["id"])
    assert world.chats.steers == [edited["id"]]


def test_a_send_between_the_prompt_going_out_and_hermes_confirming_it_records_nothing(
        world, admission):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    world.chats.submit = "late"
    run_id, chat_id = start(world, task, run=False)
    for _ in range(2):  # a Retry gets the same definite answer
        with refused("not_yet"):
            typed.send(admission, task, key=KEY, text="Use red")
    assert world.chats.entries(chat_id) == [] and world.chats.said == []
    assert board.list_comments(world.conn, task) == [] and says(world, run_id) == []

    # Hermes shows the prompt: the same key now goes into Hermes' own queue, behind it.
    world.chats.commit_late()
    world.chats.submit = "ok"
    running(world, chat_id)
    assert typed.send(admission, task, key=KEY, text="Use red")["state"] == "queued"
    assert [e["text"] for e in popup(world, chat_id)] == ["Use red"]
    first, second = world.chats.entries(chat_id)
    assert not first["typed"] and second["text"] == "Use red"  # the task's own prompt first


def test_a_send_while_hermes_cannot_say_whether_it_has_the_prompt_is_refused_as_unavailable(
        world, admission):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    world.chats.submit = "late"
    start(world, task, run=False)
    world.chats.down = True
    with refused("unavailable"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.down = False
    assert board.list_comments(world.conn, task) == [] and world.chats.said == []


# -- A task Hermes has not started --------------------------------------------------------------


class Crash(Exception):
    """The process dies here."""


def nothing_on_record(world, task):
    """No message reached Hermes, and the board wrote nothing down for one: no reply on the
    task, nothing on any run."""
    entries = [e for chat in world.chats.chats for e in world.chats.entries(chat)]
    return (world.chats.said == [] and not any(e["typed"] for e in entries)
            and board.list_comments(world.conn, task) == []
            and all(not (run.metadata or {}).get("says")
                    for run in board.list_runs(world.conn, task)))


def test_a_task_waiting_for_its_start_takes_no_message(world, admission):
    """Typing before Hermes starts is not built (#254): the send is refused for good, as on the
    release before the composer, and nothing is kept for later."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    for _ in range(2):
        with refused("closed"):
            typed.send(admission, task, key=KEY, text="Use red")
    admission.ready(task)  # parked for a free slot
    with refused("closed"):
        typed.send(admission, task, key=OTHER, text="Two coats")
    assert nothing_on_record(world, task)
    # Started since: the first prompt carries neither, and the same key is a message of its own.
    assert admission.admit()["started"]
    chat_id = board.get_task(world.conn, task).session_id
    running(world, chat_id)
    [prompt] = world.chats.entries(chat_id)
    assert "Use red" not in prompt["text"] and "Two coats" not in prompt["text"]
    assert typed.send(admission, task, key=KEY, text="Use red")["state"] == "queued"
    assert [e["text"] for e in popup(world, chat_id)] == ["Use red"]


def test_a_start_that_died_before_its_prompt_takes_no_message(world, admission):
    """Sends and starts share the board's lock, so a send finds an attempt open with no prompt
    on record only when the start died there. No chat is bound: the task takes no message."""
    task = world.control.create("op", "title", "Paint it", assignee="default")

    def crash(chat_id):
        raise Crash

    world.chats.on_begin = crash
    with pytest.raises(Crash):
        start(world, task, run=False)
    world.chats.on_begin = None
    assert board.get_task(world.conn, task).session_id is None
    with refused("closed"):
        typed.send(admission, task, key=KEY, text="Use red")
    assert nothing_on_record(world, task)
