"""The board follows turns typed in the task's chat (real agent chats, ticket 03).

A message the person types into a parked task's chat (a question, a failed attempt, a result) is a
reply: the task runs again with an attempt that follows that turn, and the agent's handback, or
without one its reply, lands on the card. A done, stopped or paused task's chat is a plain chat.
"""

import json

import pytest
import test_execution
from test_execution import hand, result_in_chat, running, settle, start, wait_for

from reminders_kanban.execution import UnsupportedControl, board, tools
from reminders_kanban.execution import runner as runner_module
from reminders_kanban.execution import stop as stop_module

world = test_execution.world  # the same store, runner and stand-in for Hermes


def follow(world):
    """One board pass's following (``Runner._follow``, run from ``Admission.admit``)."""
    world.runner.reconcile(world.conn)


def hook(world, session_id):
    return tools.follow_turn(home=world.home, session_id=session_id, chats=world.chats)


def state(world, task):
    seen = world.control.observe(task)
    return seen["state"], seen["summary"]


def test_a_message_typed_after_a_result_is_a_reply_and_its_handback_lands(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Make it red instead")
    running(world, chat_id, typed=True)
    follow(world)
    assert state(world, task)[0] == "active"  # the card says Working
    run = board.list_runs(world.conn, task)[-1]
    assert run.metadata["typed"]["text"] == "Make it red instead"
    assert hand(world, tools.FINISH, chat_id, "Painted it red")["ok"]
    assert state(world, task) == ("result", "Painted it red")
    settle(world, task)
    assert world.control.accept(task)
    assert state(world, task)[0] == "done"


def test_the_turns_hook_follows_it_at_once_and_gives_the_standing_instructions(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    # While the board's own turn runs: the instructions, nothing else.
    assert hook(world, chat_id) == {"context": runner_module.STANDING}
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    assert state(world, task) == ("question", "Which blue?")
    world.chats.type(chat_id, "Navy")
    running(world, chat_id, typed=True)
    assert hook(world, chat_id) == {"context": runner_module.STANDING}
    assert state(world, task)[0] == "active"
    assert hand(world, tools.FINISH, chat_id, "Painted it navy")["ok"]
    assert state(world, task) == ("result", "Painted it navy")


def test_a_typed_turns_handback_takes_a_parked_task_back_itself(world):
    """No board pass and no hook saw the turn: its handback is not refused, it lands."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Use red")
    running(world, chat_id, typed=True)
    answer = hand(world, tools.FINISH, chat_id, "Red")
    assert answer["ok"] and answer["message"].startswith("Handed back"), answer
    assert state(world, task) == ("result", "Red")
    settle(world, task)
    follow(world)
    assert state(world, task) == ("result", "Red")  # the same message is never followed twice
    assert world.control.accept(task)


def test_a_typed_turn_without_a_handback_refreshes_the_result_from_its_reply(world):
    """"Is it dry yet?" answered without a handback: Hermes' stored reply to that newest turn is
    the result to review, and Accept takes it."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry yet?")
    running(world, chat_id, typed=True)
    follow(world)
    world.chats.answer(chat_id, "Not yet. Give it another hour.")
    settle(world, task)
    assert state(world, task) == ("result", "Not yet. Give it another hour.")
    run = board.list_runs(world.conn, task)[-1]
    assert run.outcome == "review_requested" and run.metadata["handback"]["reply"] is True
    assert world.control.accept(task)


def test_a_typed_turns_plain_reply_is_held_for_retry_when_a_message_was_steered_into_it(world):
    """The person asks from the popup, queues another message and steers it into that turn, which
    answers in plain words and hands nothing back. It used to fail with "Hermes finished without
    handing back a result." and no Retry. It is a steered result like any other: the reply is
    held with the steer sentence, Accept refuses it, and Retry asks for one that covers it."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry yet?")
    running(world, chat_id, typed=True)
    follow(world)
    world.chats.steer_in_desktop(world.chats.type(chat_id, "Use red"))
    world.chats.answer(chat_id, "Not yet. Give it another hour.")
    settle(world, task)
    run = board.list_runs(world.conn, task)[-1]
    assert run.metadata["handback"]["reply"] is True
    test_execution.held_after_a_steer(world, task, run.id, "Not yet. Give it another hour.")
    follow(world)  # looking again changes nothing
    assert board.list_runs(world.conn, task)[-1].id == run.id
    assert world.control.retry_result(task)
    test_execution.retried_after_a_steer(world, task, chat_id)


def test_a_queued_message_that_ran_and_took_a_steer_holds_its_plain_reply_too(world):
    """The same while the task works: the board's turn hands back with the person's message
    waiting, that message runs as its own turn, a later one is steered into it, and it answers
    without a handback. Its reply is the newest answer, held for Retry."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    world.chats.type(chat_id, "Is it dry?")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Blue")["message"]
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)
    world.chats.steer_in_desktop(world.chats.type(chat_id, "Use red"))
    world.chats.answer(chat_id, "Yes, it's dry.")
    world.chats.finish(chat_id)
    wait_for(lambda: state(world, task)[0] == "result")
    test_execution.held_after_a_steer(world, task, run_id, "Yes, it's dry.")
    assert world.control.retry_result(task)
    test_execution.retried_after_a_steer(world, task, chat_id)


def test_a_turn_without_a_reply_or_handback_fails_and_says_so(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry yet?")
    running(world, chat_id, typed=True)
    follow(world)
    world.chats.finish(chat_id)
    wait_for(lambda: state(world, task)[0] == "failed")
    assert board.list_runs(world.conn, task)[-1].error == (
        "Hermes finished without handing back a result.")


def test_a_board_turns_stale_handback_gives_way_to_the_typed_turn_that_answered_last(world):
    """The board hands back "Blue" while the person's message waits. That message then runs and
    answers without a handback: its reply, the newest answer, is the result."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    world.chats.type(chat_id, "Is it dry?")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Blue")["message"]
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)
    world.chats.answer(chat_id, "Yes, it's dry.")
    world.chats.finish(chat_id)
    wait_for(lambda: state(world, task)[0] == "result")
    assert state(world, task) == ("result", "Yes, it's dry.")
    assert board.get_run(world.conn, run_id).outcome == "review_requested"
    assert world.control.accept(task)


def test_the_boards_own_turn_never_counts_as_a_reply(world):
    """The board's turn ends without a handback: it fails as before, whatever it replied."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.answer(chat_id, "I painted it.")
    settle(world, task)
    assert state(world, task)[0] == "failed"


def test_typing_while_the_followed_turn_runs_queues_and_the_card_stays_working(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Use red")
    running(world, chat_id, typed=True)
    follow(world)
    world.chats.type(chat_id, "Actually green")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Red")["message"]
    assert state(world, task)[0] == "active"
    world.chats.finish(chat_id)
    wait_for(lambda: world.chats.statuses(chat_id)[-1] == "started")
    assert state(world, task)[0] == "active"
    assert hand(world, tools.FINISH, chat_id, "Green")["ok"]
    settle(world, task)
    follow(world)
    assert state(world, task) == ("result", "Green")
    assert len(board.list_runs(world.conn, task)) == 2  # the board's, one followed turn: no more


def test_typing_into_a_done_tasks_chat_is_plain_chat(world):
    task, chat_id = result_in_chat(world)
    assert world.control.accept(task)
    world.chats.type(chat_id, "Thanks! What brand was the paint?")
    running(world, chat_id, typed=True)
    assert hook(world, chat_id) is None  # no instructions, nothing adopted
    answer = hand(world, tools.FINISH, chat_id, "Benjamin Moore")
    assert not answer["ok"] and answer["message"] == tools.CLOSED
    world.chats.answer(chat_id, "Benjamin Moore.")
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    follow(world)
    assert state(world, task) == ("done", "Blue")


def test_typing_into_a_stopped_or_paused_tasks_chat_is_plain_chat(world):
    task, chat_id = result_in_chat(world)
    assert world.control.stop(task)["worker_stop_verified"]
    world.chats.type(chat_id, "Never mind, what color was it?")
    running(world, chat_id, typed=True)
    assert hook(world, chat_id) is None
    answer = hand(world, tools.FINISH, chat_id, "Blue")
    assert not answer["ok"] and answer["message"] == tools.CLOSED  # answer in the chat instead
    world.chats.finish(chat_id)
    follow(world)
    assert state(world, task)[0] == "stopped"

    paused = world.control.create("op2", "title", "Paint it", assignee="default")
    _, paused_chat = start(world, paused)
    running(world, paused_chat)
    assert hand(world, tools.FINISH, paused_chat, "Blue")["ok"]
    settle(world, paused)
    assert world.control.pause(paused)["worker_stop_verified"]
    world.chats.type(paused_chat, "Hello?")
    running(world, paused_chat, typed=True)
    assert hook(world, paused_chat) is None
    assert hand(world, tools.ASK, paused_chat, "Which one?")["message"] == tools.CLOSED
    world.chats.finish(paused_chat)
    follow(world)
    assert state(world, paused)[0] == "paused"


def test_hermes_waking_the_chat_on_its_own_is_not_a_reply(world):
    task, chat_id = result_in_chat(world)
    world.chats.notify(chat_id)
    running(world, chat_id, typed=True)
    follow(world)
    assert state(world, task) == ("result", "Blue")


def test_a_message_withdrawn_before_it_ran_is_not_followed(world):
    task, chat_id = result_in_chat(world)
    world.chats.take_back(world.chats.type(chat_id, "Make it red"))
    follow(world)
    assert state(world, task) == ("result", "Blue")
    assert world.control.accept(task)


def test_a_branched_chat_is_not_the_tasks(world):
    """``/branch`` or ``/new`` start another conversation: the card does not move for it."""
    task, chat_id = result_in_chat(world)
    other = world.chats.branch(chat_id)
    world.chats.type(other, "Make it red")
    running(world, other, typed=True)
    assert hook(world, other) is None
    assert hand(world, tools.FINISH, other, "Red",
                conversation_id=other, session_id=other)["ok"] is False
    follow(world)
    assert state(world, task) == ("result", "Blue")


def test_a_compressed_chat_still_follows_its_typed_turns(world):
    task, chat_id = result_in_chat(world)
    world.chats.compress(chat_id, "local-segment-2")
    world.chats.type(chat_id, "Make it red")
    running(world, chat_id, typed=True)
    assert hook(world, "local-segment-2") == {"context": runner_module.STANDING}
    assert state(world, task)[0] == "active"


def test_a_store_from_before_the_board_followed_typed_turns_keeps_its_cards(world):
    """A result from before this change, and a message typed and answered before the upgrade:
    the first look counts what already ran as covered, so the card keeps its result."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Make it red")
    running(world, chat_id, typed=True)
    world.chats.answer(chat_id, "OK.")
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    run = board.list_runs(world.conn, task)[-1]
    metadata = {k: v for k, v in run.metadata.items() if k not in ("follows", "seen")}
    world.conn.execute("UPDATE task_runs SET metadata=? WHERE id=?",
                       (json.dumps(metadata), run.id))
    follow(world)
    assert state(world, task) == ("result", "Blue")
    world.chats.type(chat_id, "Now make it green")  # typed after the upgrade: followed
    running(world, chat_id, typed=True)
    follow(world)
    assert state(world, task)[0] == "active"


def test_accept_that_loses_to_a_typed_turn_never_completes_the_reminder(world, monkeypatch):
    """The chat's last read says the result stands, then a typed turn takes the task back
    before Accept commits: Accept raises, so the board never completes the reminder."""
    task, chat_id = result_in_chat(world)
    read = world.chats.prompts

    def racing(session_id, **kwargs):
        rows = read(session_id, **kwargs)
        board.adopt_run(world.conn, task, {"admission": "adm-x", "text": "Wait"},
                        lambda conn, task_id: set())
        return rows

    monkeypatch.setattr(world.chats, "prompts", racing)
    with pytest.raises(UnsupportedControl, match="still working"):
        world.control.accept(task)
    assert board.get_task(world.conn, task).status == "running"


def test_a_stop_says_how_many_typed_messages_it_withdrew(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.type(chat_id, "Use red")
    world.chats.type(chat_id, "Or green")
    world.chats.notify(chat_id)  # Hermes' own wake-up is not the person's
    assert world.control.stop(task)["worker_stop_verified"]
    assert board.get_run(world.conn, run_id).metadata["stop_cancelled"] == 2


def test_a_stop_with_nothing_typed_queued_says_nothing(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    assert world.control.stop(task)["worker_stop_verified"]
    assert "stop_cancelled" not in board.get_run(world.conn, run_id).metadata


def test_a_stopped_followed_turn_cancels_the_queue_and_counts_it(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Use red")
    running(world, chat_id, typed=True)
    follow(world)
    world.chats.type(chat_id, "Or green")
    assert world.control.stop(task)["worker_stop_verified"]
    run = board.list_runs(world.conn, task)[-1]
    assert run.metadata["typed"] and run.metadata["stop_cancelled"] == 1
    assert world.chats.statuses(chat_id)[-2:] == ["terminal/interrupted", "terminal/cancelled"]


def test_the_board_knows_when_a_running_attempt_follows_a_typed_turn(world):
    """Gate review at d7ce2e94: a check-off waits through a followed turn instead of stopping it
    (``TaskControl.following``), and once its result lands the check-off accepts that newest
    result. The board's own attempt is not a followed turn."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert not world.control.following(task)  # the board's own turn
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)
    assert not world.control.following(task)  # settled: nothing runs
    world.chats.type(chat_id, "Make it red instead")
    running(world, chat_id, typed=True)
    follow(world)
    assert world.control.following(task)
    with pytest.raises(UnsupportedControl):
        world.control.accept(task, checked_off=True)  # still running: it waits
    assert hand(world, tools.FINISH, chat_id, "Painted it red")["ok"]
    settle(world, task)
    assert not world.control.following(task)
    assert world.control.accept(task, checked_off=True)
    assert state(world, task) == ("done", "Painted it red")


def test_accept_names_the_result_on_screen_and_refuses_a_newer_one(world):
    """Gate review at d7ce2e94: the popup still shows result A when a typed follow-up hands
    back B. Accept carries A's run id, and the board refuses it without recording a refusal (no
    Retry): the popup re-reads and shows B, whose Accept goes through. The task link names the
    run whose result it shows, so the popup sends the result it rendered."""
    from reminders_kanban.execution import ResultChanged
    from reminders_kanban.links import Links

    task, chat_id = result_in_chat(world)
    shown = board.list_runs(world.conn, task)[-1].id  # A, on screen
    world.chats.type(chat_id, "Make it red instead")
    running(world, chat_id, typed=True)
    follow(world)
    assert hand(world, tools.FINISH, chat_id, "Painted it red")["ok"]
    settle(world, task)
    newer = board.list_runs(world.conn, task)[-1].id  # B
    assert newer != shown
    with pytest.raises(ResultChanged):
        world.control.accept(task, result=str(shown))
    assert not board.complete_task(world.conn, task, result=shown)  # the atomic backstop
    assert state(world, task) == ("result", "Painted it red")

    links = Links(world.home)
    owner, link = links.bind("reminder", "occurrence", "board", task, "default")
    view = links.resolve(owner, link, lambda **_: world.control.observe(task))
    assert view["result"] == "Painted it red" and view["result_run"] == newer
    assert world.control.accept(task, result=view["result_run"])
    assert state(world, task)[0] == "done"


def test_an_automatic_stop_never_cancels_a_message_typed_after_it(world, monkeypatch):
    """Gate review at d7ce2e94: an automatic stop (a changed reminder) withdraws what was in the
    chat when it was asked for, and nothing Nicky typed after that. A message admitted after the
    stop's first calls were acknowledged is his new message: later rounds leave it alone, and it
    does not keep the stop from being verified. Only the earlier one is counted as withdrawn."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.type(chat_id, "Use red")  # queued before the stop: withdrawn by it
    clear, later = world.chats.clear, []

    def first_round_then_typed(session_id, **kwargs):
        missed = clear(session_id, **kwargs)
        if not later:  # Nicky types once the first round's calls were acknowledged
            later.append(world.chats.type(chat_id, "Never mind, what color was it?"))
        return missed

    monkeypatch.setattr(world.chats, "clear", first_round_then_typed)
    world.control.stop(task, origin=stop_module.AUTOMATIC)
    wait_for(lambda: board.get_run(world.conn, run_id).metadata.get("stop") != "pending")
    metadata = board.get_run(world.conn, run_id).metadata
    assert metadata["stop"] == "verified" and metadata["stop_cancelled"] == 1
    assert later[0]["outcome"] != "cancelled"  # his new message runs as plain chat
    assert world.chats.statuses(chat_id, typed=True)[0] == "terminal/cancelled"


def test_a_stop_nicky_pressed_still_clears_everything_queued_when_he_pressed_it(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.type(chat_id, "Use red")
    assert world.control.stop(task, origin=stop_module.USER, key="press-1")["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == ["terminal/interrupted", "terminal/cancelled"]
