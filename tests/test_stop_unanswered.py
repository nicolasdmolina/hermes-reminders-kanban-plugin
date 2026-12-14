"""A stop accounts for a send Hermes never answered (composer parity, ticket 05, round 4, C36).

A message sent from the popup whose answer was lost may land in Hermes at any time. If it
lands and runs to its end after Stop or Pause was pressed, the stop did not stop it: the
verdict is unverified and names the message, even when no round of the stop ever read it
waiting. One the press itself read as already over ran before the press, and keeps nothing
open."""

import threading

import pytest
import test_execution
from test_execution import wait_for
from test_typed import KEY, refused, working

from reminders_kanban.execution import board, typed
from reminders_kanban.execution.admission import Admission

world = test_execution.world


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def unanswered(world, admission):
    """A task at work, and a popup message that went out with no answer: Hermes has not
    committed it yet."""
    task, run_id, chat_id = working(world)
    world.chats.submit = "late"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.submit = "ok"
    assert world.chats.entries(chat_id, typed=True) == []
    return task, run_id, chat_id


def lands_and_runs(world, chat_id):
    """The turn at work ends on its own, the late message lands, starts and runs to its end."""
    world.chats.commit_late()
    [entry] = world.chats.entries(chat_id, typed=True)
    entry["release"].set()  # its own turn ends as soon as it starts
    world.chats.finish(chat_id)
    wait_for(lambda: (entry["status"], entry["outcome"]) == ("terminal", "completed"))
    return entry


@pytest.mark.parametrize("action", ["pause", "stop"])
def test_a_stop_is_never_verified_when_an_unanswered_send_ran_to_its_end_after_the_press(
        world, admission, monkeypatch, action):
    task, run_id, chat_id = unanswered(world, admission)
    clear, landed = world.chats.clear, []

    def late(*args, **kwargs):
        if not landed:  # after the press, before the stop's worker first reads the chat
            landed.append(lands_and_runs(world, chat_id))
        return clear(*args, **kwargs)

    monkeypatch.setattr(world.chats, "clear", late)
    assert not getattr(world.control, action)(task)["worker_stop_verified"]
    [entry] = landed
    assert world.chats.statuses(chat_id) == ["terminal/completed", "terminal/completed"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert (metadata["stop"], metadata["stop_started"]) == ("unverified", 1)
    assert metadata["stop_left"] == [
        f"Hermes ran prompt {entry['admission_id']} to its end, and the stop cannot show that "
        "was before it was asked for"]
    assert metadata["stop_started_said"] == [
        {"admission": entry["admission_id"], "text": "Use red"}]
    assert world.control.stop_progress(task) == "unverified"


@pytest.mark.parametrize("action", ["pause", "stop"])
def test_a_send_that_lands_and_ends_while_the_press_reads_hermes_keeps_the_stop_unverified(
        world, admission, monkeypatch, action):
    """Sol round 5, C36. The message lands and runs to its end right after the press's last
    read of Hermes: no read showed it over, so nothing shows it ran before the press."""
    task, run_id, chat_id = unanswered(world, admission)
    prompts, landed = world.chats.prompts, []

    def read_then_land(*args, **kwargs):
        rows = prompts(*args, **kwargs)
        # Only the press's own read (this thread): the run's watcher reads Hermes too, and a
        # landing in its read would come before the press.
        if not landed and threading.current_thread() is threading.main_thread():
            landed.append(None)
            landed[0] = lands_and_runs(world, chat_id)
        return rows

    monkeypatch.setattr(world.chats, "prompts", read_then_land)
    assert not getattr(world.control, action)(task)["worker_stop_verified"]
    [entry] = landed
    metadata = board.get_run(world.conn, run_id).metadata
    assert metadata["stop"] == "unverified"
    assert metadata["stop_request"]["unanswered"] == [entry["request_id"]]
    assert entry["admission_id"] not in {
        row["admission_id"] for row in metadata["stop_request"]["shown"]}
    assert metadata["stop_left"] == [
        f"Hermes ran prompt {entry['admission_id']} to its end, and the stop cannot show that "
        "was before it was asked for"]
    assert world.control.stop_progress(task) == "unverified"


def test_an_unanswered_send_that_ran_before_the_press_keeps_no_stop_open(world, admission):
    """The press reads Hermes: the message is already over, so it ran before the press."""
    task, run_id, chat_id = unanswered(world, admission)
    lands_and_runs(world, chat_id)
    world.chats.type(chat_id, "Is the paint dry?")  # something still runs to be stopped
    wait_for(lambda: "started" in world.chats.statuses(chat_id, typed=True))
    assert world.control.pause(task)["worker_stop_verified"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert metadata["stop"] == "verified" and "stop_started" not in metadata
    assert metadata["stop_left"] == []


def test_an_unanswered_send_the_stop_takes_back_when_it_lands_is_counted_and_verified(
        world, admission, monkeypatch):
    """It lands while the stop works and a round finds it waiting: withdrawn like any other."""
    task, run_id, chat_id = unanswered(world, admission)
    clear, landed = world.chats.clear, []

    def late(*args, **kwargs):
        if not landed:
            landed.append(True)
            world.chats.commit_late()
        return clear(*args, **kwargs)

    monkeypatch.setattr(world.chats, "clear", late)
    assert world.control.pause(task)["worker_stop_verified"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert (metadata["stop"], metadata["stop_cancelled"]) == ("verified", 1)
    assert world.chats.statuses(chat_id, typed=True) == ["terminal/cancelled"]
