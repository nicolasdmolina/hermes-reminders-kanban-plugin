"""The walk (``typed_walk``) over a fixed set of seeds, and named sequences as scripts under the
same rules (composer parity, ticket 05)."""

import os

import pytest
import test_execution
from typed_walk import Broken, Walk

from reminders_kanban.execution import board, runner, typed

world = test_execution.world

# Each seed is one walk of ``STEPS`` operations. ``RK_WALK_SEEDS=a-b`` walks another range,
# ``RK_WALK_STEPS`` another length.
STEPS = 40
SEEDS = tuple(range(12))
if os.environ.get("RK_WALK_SEEDS"):
    first, _, last = os.environ["RK_WALK_SEEDS"].partition("-")
    SEEDS = range(int(first), int(last or first) + 1)
    STEPS = int(os.environ.get("RK_WALK_STEPS", STEPS))


@pytest.mark.parametrize("seed", SEEDS)
def test_a_walk_from_a_seed_keeps_every_rule(world, monkeypatch, seed):
    Walk(world, monkeypatch, seed=seed).wander(STEPS)


NAMED = {
    # Sent before Hermes started the task: refused for good, and the first prompt has none of
    # it. The same key once the chat runs is one message of its own.
    "sent before the start": [("say",), ("say",), ("tick",), ("replay", 0), ("replay", 0),
                              ("finish", "result")],
    # The start goes unanswered: nothing from the popup goes in until Hermes shows the prompt.
    "start unanswered, then found": [("hermes", "first", "late"), ("tick",), ("say",),
                                     ("type",), ("type",), ("edit", 0), ("steer", 0),
                                     ("late",), ("replay", 0), ("edit", 0)],
    # The start goes unanswered, and Hermes never took it.
    "start unanswered, never taken": [("hermes", "first", "never"), ("tick",), ("say",),
                                      ("restart",), ("tick",), ("replay", 0), ("resume",),
                                      ("tick",), ("say",)],
    # Sent, edited twice, one removed, one steered.
    "edited, removed and steered": [("tick",), ("say",), ("say",), ("say",), ("edit", 0),
                                    ("edit", 0), ("remove", 1), ("steer", 0),
                                    ("finish", "result")],
    # A send whose answer was lost is asked for again, and is one message.
    "a lost answer": [("tick",), ("hermes", "answer", "lost"), ("say",), ("replay", 0),
                      ("hermes", "answer", "late"), ("say",), ("late",), ("replay", 1)],
    # Paused with messages waiting, then started again.
    "pause, then restart": [("tick",), ("say",), ("say",), ("pause",), ("say",),
                            ("replay", 0), ("resume",), ("say",), ("tick",), ("say",)],
    # Hermes loses track of the running turn: it holds the queue behind it, and the stop
    # resolves it with everything that waited.
    "a lost turn holds the queue": [("tick",), ("say",), ("say",), ("lose",), ("say",),
                                    ("edit", 0), ("steer", 0), ("pause",), ("resume",),
                                    ("say",), ("tick",)],
    # A message lands between the stop's snapshot at the press and its first round.
    "a message lands as the stop begins": [("tick",), ("hermes", "answer", "late"), ("say",),
                                           ("land",), ("pause",), ("replay", 0), ("resume",),
                                           ("tick",)],
    "it lands as a stop of a result begins": [("tick",), ("finish", "result"),
                                              ("hermes", "answer", "late"), ("say",),
                                              ("land",), ("stop",), ("replay", 0)],
    # A check-off the board recognized closes the chat to the popup.
    "check-off": [("tick",), ("finish", "result"), ("type",), ("say",), ("check_off",),
                  ("say",), ("edit", 0), ("steer", 0), ("uncheck",), ("say",), ("edit", 0)],
}


@pytest.mark.parametrize("name", sorted(NAMED))
def test_the_walk_keeps_every_rule_through_the_sequences_the_design_names(
        world, monkeypatch, name):
    Walk(world, monkeypatch).run(NAMED[name])


def test_the_walk_sees_a_popup_message_that_went_in_ahead_of_the_tasks_own_prompt(
        world, monkeypatch):
    """The rules are judged from Hermes' inbox: a popup message there while the attempt's first
    prompt has not shown up breaks rule 2, whatever the board's records say."""
    walk = Walk(world, monkeypatch).run([("hermes", "first", "late"), ("tick",)])
    assert walk.step("say") == "refused: not_yet"

    def straight_in(admission, task, *, key, text):
        entry = world.chats._admit(walk._chat(), text, typed.PREFIX + key, True)
        return typed.row(entry)

    monkeypatch.setattr(typed, "send", straight_in)
    with pytest.raises(Broken, match="rule 2"):
        walk.step("say")


def test_the_walk_sees_a_popup_message_inside_a_board_prompt(world, monkeypatch):
    """A message the popup sent is never a reply on the task: a board prompt that carries its
    words breaks rule 1."""
    walk = Walk(world, monkeypatch).run([("say",)])
    board.add_comment(world.conn, walk.task, runner.REPLY + "walk", walk.units[0]["text"])
    with pytest.raises(Broken, match="rule 1"):
        walk.step("tick")
