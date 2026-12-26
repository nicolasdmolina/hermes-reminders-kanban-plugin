"""Edit a waiting message from the task popup (composer parity, ticket 05).

An edit is Desktop's queue edit (``prompt.replace_queued``): Hermes cancels the waiting message
and admits the new words at the back of the queue in one write. Each edit carries its own key,
so a lost answer never makes two messages and never loses one. A message the board still holds
is edited in the board's own store."""

import pytest
import test_execution
from test_execution import running, wait_for
from test_typed import KEY, OTHER, popup, refused, says, working

from reminders_kanban.execution import board, runner, typed
from reminders_kanban.execution.admission import Admission
from reminders_kanban.execution.chat import ChatUnavailable

world = test_execution.world

EDIT, AGAIN = "edit-0001", "edit-0002"


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def waits(world, chat_id):
    """The popup's messages still waiting in Hermes, oldest first."""
    return [(e["text"], e["request_id"]) for e in popup(world, chat_id)
            if e["status"] == "queued"]


def removed(world, run_id):
    return board.get_run(world.conn, run_id).metadata.get("removed", [])


def test_an_edit_puts_the_new_words_at_the_back_of_the_queue_in_place_of_the_old(
        world, admission):
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    typed.send(admission, task, key=OTHER, text="Two coats")
    edited = typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert edited["key"] == EDIT and edited["text"] == "Use green"
    assert edited["state"] == "queued" and edited["id"] != first["id"]
    assert edited["can"] == ["edit", "remove"]
    assert waits(world, chat_id) == [("Two coats", typed.PREFIX + OTHER),
                                     ("Use green", typed.PREFIX + EDIT)]
    assert world.chats.find(chat_id, admission=first["id"])["outcome"] == "cancelled"
    # The edit is the person's message on the attempt's record, and the old one was taken
    # back by the person: never a stop's to count as one it withdrew.
    record = says(world, run_id)[-1]
    assert record["request"] == typed.PREFIX + EDIT and record["admission"] == edited["id"]
    assert record["replaces"] == first["id"] and removed(world, run_id) == [first["id"]]
    assert runner.unaccounted(world.conn, task) == []


def test_a_message_typed_in_desktop_can_be_edited_too(world, admission):
    task, _, chat_id = working(world)
    typed_there = world.chats.type(chat_id, "Use red")
    edited = typed.edit(admission, task, typed_there["admission_id"], key=EDIT, text="Use green")
    assert edited["text"] == "Use green" and waits(world, chat_id) == [
        ("Use green", typed.PREFIX + EDIT)]


def test_the_same_edit_again_answers_the_message_it_made(world, admission):
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    edited = typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert typed.edit(admission, task, first["id"], key=EDIT, text="Use green") == edited
    assert len(world.chats.replaced) == 1 and len(waits(world, chat_id)) == 1
    with refused("conflict"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Use blue")
    # An edit of the edit is a new edit, under its own key.
    again = typed.edit(admission, task, edited["id"], key=AGAIN, text="Use blue")
    assert waits(world, chat_id) == [("Use blue", typed.PREFIX + AGAIN)]
    assert again["id"] != edited["id"]


@pytest.mark.parametrize("answer", ["lost", "never"])
def test_an_edit_whose_answer_was_lost_never_makes_two_messages_or_loses_one(
        world, admission, answer):
    """``lost``: Hermes made the edit and never said so. ``never``: it changed nothing."""
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.replace_answer = answer
    with refused("unconfirmed"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert len(waits(world, chat_id)) == 1  # one message waits, whichever it is
    # Unaccounted until Hermes shows it, so a stop waits for it like any popup message.
    assert [record["request"] for record in runner.unaccounted(world.conn, task)] == [
        typed.PREFIX + EDIT]
    world.chats.replace_answer = "ok"
    edited = typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert edited["text"] == "Use green" and edited["key"] == EDIT
    assert waits(world, chat_id) == [("Use green", typed.PREFIX + EDIT)]
    assert runner.unaccounted(world.conn, task) == []
    assert removed(world, run_id) == [first["id"]]


def test_an_edit_of_a_message_hermes_already_started_changes_nothing_and_says_so(
        world, admission):
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.finish(chat_id)  # the board's turn ends, and Hermes starts the message
    running(world, chat_id, typed=True)
    with pytest.raises(typed.Refused) as refusal:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert refusal.value.reason == "started"
    assert refusal.value.message == {"id": first["id"], "key": KEY, "text": "Use red",
                                     "state": "running", "can": []}
    assert world.chats.replaced == [] and removed(world, run_id) == []


def test_a_message_that_starts_while_the_edit_is_on_its_way_is_left_as_it_was(
        world, admission):
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")

    def starts():
        world.chats.finish(chat_id)
        running(world, chat_id, typed=True)

    world.chats.on_attach = starts
    with pytest.raises(typed.Refused) as refusal:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert refusal.value.reason == "started" and refusal.value.message["state"] == "running"
    [entry] = popup(world, chat_id)
    assert entry["text"] == "Use red" and entry["status"] == "started"
    # Hermes said nothing changed: the edit is no message, and the old one was never removed.
    assert says(world, run_id)[-1]["refused"] and removed(world, run_id) == []
    assert runner.unaccounted(world.conn, task) == []


def test_a_hermes_from_before_the_edit_verb_refuses_it_with_nothing_changed(world, admission):
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.replace_answer = "old"
    with refused("unsupported"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert waits(world, chat_id) == [("Use red", typed.PREFIX + KEY)]
    assert removed(world, run_id) == [] and runner.unaccounted(world.conn, task) == []


def test_only_a_waiting_message_a_person_sent_can_be_edited(world, admission):
    task, run_id, chat_id = working(world)
    prompt = world.chats.entries(chat_id)[0]
    with refused("not_yours"):  # the board's own prompt, running
        typed.edit(admission, task, prompt["admission_id"], key=EDIT, text="Hi")
    board_prompt = world.chats._admit(chat_id, "A board prompt", "board-1")
    runner._note(world.conn, run_id, submit={"request": "board-1"})
    with refused("not_yours"):
        typed.edit(admission, task, board_prompt["admission_id"], key=EDIT, text="Hi")
    with refused("gone"):
        typed.edit(admission, task, "adm-missing", key=EDIT, text="Hi")
    first = typed.send(admission, task, key=KEY, text="Use red")
    typed.withdraw(admission, task, first["id"])
    with refused("gone"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Hi")
    for key, text in (("bad key!", "Hi"), (EDIT, "  "), (None, "Hi"), (EDIT, "x" * 4001)):
        with refused("invalid"):
            typed.edit(admission, task, first["id"], key=key, text=text)
    world.control.stop(task)
    with refused("closed"):
        typed.edit(admission, task, first["id"], key=AGAIN, text="Hi")
    assert world.chats.replaced == []


def test_a_message_being_steered_cannot_be_edited(world, admission):
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_taken = False
    typed.steer(admission, task, first["id"], key="press-0001",
                turn=typed.waiting(world.chats.prompts(chat_id), set())[0]["turn"])
    with refused("steering"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert world.chats.replaced == []



def test_an_edit_that_loses_to_a_steer_from_another_window_says_it_is_being_steered(
        world, admission):
    """C7. The edit read the message as waiting, another window steered it, and Hermes refused
    the edit (``admission_started``, its word for any message that no longer waits in the queue).
    The refusal says what the message is doing now: a steer may yet come back to the queue."""
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    [entry] = popup(world, chat_id)
    world.chats.on_attach = lambda: world.chats.steer_in_desktop(entry, taken=False)
    with pytest.raises(typed.Refused) as refusal:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert refusal.value.reason == "steering"
    assert refusal.value.message == {"id": first["id"], "key": KEY, "text": "Use red",
                                     "state": "steering", "can": []}
    assert says(world, run_id)[-1]["refused"] and removed(world, run_id) == []
    assert runner.unaccounted(world.conn, task) == []


def test_an_edit_refused_over_a_steer_that_came_back_says_the_message_still_waits(
        world, admission):
    """C7. By the time the refusal is read the turn ended without taking the steer, and Hermes
    put the message back in the queue behind the one it runs next: it waits, and the same edit
    can be saved again."""
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=OTHER, text="Two coats")
    first = typed.send(admission, task, key=KEY, text="Use red")
    _, entry = popup(world, chat_id)
    world.chats.on_attach = lambda: world.chats.steer_in_desktop(entry, taken=False)
    replace = world.chats.replace

    def refused_then_back(*args, **kwargs):
        try:
            return replace(*args, **kwargs)
        except ChatUnavailable:
            world.chats.on_attach = None
            world.chats.interrupt(chat_id)  # the turn ends before it took the message
            raise

    world.chats.replace = refused_then_back
    with pytest.raises(typed.Refused) as refusal:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert refusal.value.reason == "not_now"
    assert refusal.value.message["id"] == first["id"]
    assert refusal.value.message["state"] == "queued"
    assert ("Use red", typed.PREFIX + KEY) in waits(world, chat_id)
    assert says(world, run_id)[-1]["refused"] and removed(world, run_id) == []
    world.chats.replace = replace
    edited = typed.edit(admission, task, first["id"], key=AGAIN, text="Use green")
    assert edited["text"] == "Use green"
    assert ("Use green", typed.PREFIX + AGAIN) in waits(world, chat_id)
    assert ("Use red", typed.PREFIX + KEY) not in waits(world, chat_id)


def test_an_edit_refused_over_a_message_that_ended_meanwhile_says_it_is_gone(world, admission):
    """C7. Started and finished between the edit and the reread: it definitely left the queue."""
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    replace = world.chats.replace

    def started_then_done(*args, **kwargs):
        world.chats.finish(chat_id)
        running(world, chat_id, typed=True)
        try:
            return replace(*args, **kwargs)
        except ChatUnavailable:
            world.chats.finish(chat_id)
            wait_for(lambda: "started" not in world.chats.statuses(chat_id))
            raise

    world.chats.replace = started_then_done
    with pytest.raises(typed.Refused) as refusal:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    assert refusal.value.reason == "gone" and refusal.value.message is None
    assert removed(world, run_id) == []


@pytest.mark.parametrize("first_landed", [True, False])
def test_an_older_edit_asked_again_after_a_newer_one_never_brings_its_words_back(
        world, admission, first_landed):
    """Sol round 5, C44. Edit to green goes out with no answer, another window edits the same
    message to blue, then the green edit is asked for again. Whether or not green reached
    Hermes, blue is what waits and Hermes is never asked to put green back."""
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.replace_answer = "lost" if first_landed else "never"
    with refused("unconfirmed"):
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    world.chats.replace_answer = "ok"
    [(_, request)] = waits(world, chat_id)
    current = next(e for e in popup(world, chat_id) if e["request_id"] == request)
    typed.edit(admission, task, current["admission_id"], key=AGAIN, text="Use blue")

    try:
        typed.edit(admission, task, first["id"], key=EDIT, text="Use green")
    except typed.Refused:
        pass  # refused is fine: what matters is what Hermes holds
    assert waits(world, chat_id) == [("Use blue", typed.PREFIX + AGAIN)]
    assert [e["status"] for e in popup(world, chat_id) if e["text"] == "Use green"] in (
        [], ["terminal"])  # never waiting or running again
