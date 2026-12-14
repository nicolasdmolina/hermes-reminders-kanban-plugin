"""Task controls, chat turns, handbacks and recovery over the plugin's own store."""

import json
import threading
import time
from types import SimpleNamespace

import pytest
from fake_chat import FakeChat, FakeCron

from reminders_kanban.execution import (
    OperationConflict,
    TaskControl,
    UnsupportedControl,
    board,
    tools,
)
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import runner as runner_module
from reminders_kanban.execution import stop as stop_module
from reminders_kanban.execution.runner import Backend, Runner


def wait_for(predicate, seconds=5):
    deadline = time.monotonic() + seconds
    while not predicate():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


@pytest.fixture
def world(tmp_path, monkeypatch):
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 3)
    monkeypatch.setattr(chat_module, "WATCH", 0.01)
    monkeypatch.setattr(runner_module, "POLL", 0.01)
    home = tmp_path / "home"
    path = board.path_for(home)
    chats, cron = FakeChat(), FakeCron()
    runner = Runner(path, chats, cron)
    conn = board.connect(path)
    runner_module._SWEPT.discard(str(path))
    runner_module._CHECKED.clear()
    yield SimpleNamespace(home=home, path=path, chats=chats, cron=cron, runner=runner, conn=conn,
                          control=TaskControl(conn, Backend(runner)))
    chats.release_all()
    conn.close()


LEFT_OUT = object()


def hand(world, name, chat_id, text, choices=LEFT_OUT, **ids):
    """A tool call from a turn in chat ``chat_id`` (any turn: the chat is the task)."""
    ids = ids or {"conversation_id": chat_id, "session_id": chat_id}
    args = {"summary" if name == tools.FINISH else "question": text}
    if choices is not LEFT_OUT:
        args["choices"] = choices
    return json.loads(tools.handle(name, args, home=world.home, chats=world.chats, **ids))


def start(world, task_id, run=True):
    """Admit the task's next attempt; with ``run``, wait until its prompt runs in the chat (a
    handback comes from inside a running turn)."""
    run_id = world.runner.start(world.conn, task_id, "default")
    chat_id = board.get_task(world.conn, task_id).session_id
    admission = (board.get_run(world.conn, run_id).metadata or {}).get("submit", {}).get(
        "admission")
    if run and admission:
        wait_for(lambda: any(e["admission_id"] == admission and e["status"] != "queued"
                             for e in world.chats.entries(chat_id)))
    return run_id, chat_id


def running(world, chat_id, typed=None):
    wait_for(lambda: "started" in world.chats.statuses(chat_id, typed=typed))


def settle(world, task_id, error=None):
    """The running prompt ends; wait until the attempt is settled and the chat is quiet."""
    chat_id = board.get_task(world.conn, task_id).session_id
    world.chats.finish(chat_id, error)
    wait_for(lambda: world.control._workers_stopped(task_id)
             and not world.chats.busy(chat_id)
             and board.get_task(world.conn, task_id).status != "running")


def test_create_recovers_lost_result_even_after_archive(world):
    control = world.control
    task = control.create("op", " title ", "body", assignee="default")
    board.archive_task(world.conn, task)
    assert control.create("op", "title", "body", assignee="default") == task
    assert len(board.list_tasks(world.conn, include_archived=True)) == 1
    with pytest.raises(OperationConflict):
        control.create("op", "different", "body", assignee="default")


def test_reply_recovers_lost_result_without_duplicate(world):
    control = world.control
    task = control.create("op", "title", "body", assignee="default")
    board.schedule_task(world.conn, task)
    assert control.comment(task, "reply ", " blue ") == control.comment(task, "reply", "blue")
    with pytest.raises(OperationConflict):
        control.comment(task, "reply", "red")
    assert len(board.list_comments(world.conn, task)) == 1


def test_input_refuses_active_run_and_unknown_task(world):
    task = world.control.create("op", "title", "body", assignee="default")
    start(world, task)
    for target in (task, "missing"):
        with pytest.raises(UnsupportedControl):
            world.control.comment(target, "reply", "blue")
    assert board.list_comments(world.conn, task) == []


def test_result_is_handed_back_reviewed_and_accepted(world):
    task = world.control.create("op", "[RK] Paint", "Pick a color", assignee="default")
    run_id, chat_id = start(world, task)
    assert world.chats.started.wait(5)
    chat = world.chats.chats[chat_id]
    assert chat["title"] == "[RK] Paint"
    text = chat["messages"][0]
    assert "Pick a color" in text and tools.FINISH in text and "tool_call" in text
    assert "clarify" in text and "attempt" not in text
    submit = board.get_run(world.conn, run_id).metadata["submit"]
    assert submit["admission"] and submit["request"]  # Hermes answered: the proof it took it
    seen = world.control.observe(task)
    assert seen["state"] == "active"
    assert seen["task"]["session_id"] == seen["task"]["conversation_id"] == chat_id
    assert not world.control._workers_stopped(task)

    assert hand(world, tools.FINISH, chat_id, " Painted it blue ")["ok"]
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("result", "Painted it blue")
    assert seen["runs"][-1]["outcome"] == "review_requested"
    # A second handback from the same chat changes nothing.
    assert not hand(world, tools.FINISH, chat_id, "again")["ok"]
    wait_for(lambda: not board.run_in_flight(world.conn, run_id))
    with pytest.raises(UnsupportedControl, match="still working"):
        world.control.accept(task)  # its turn is still winding down in the chat
    settle(world, task)
    assert world.control.observe(task)["state"] == "result"  # a settled turn keeps its result
    assert world.control.accept(task)
    assert world.control.observe(task)["state"] == "done"
    assert board.list_runs(world.conn, task)[-1].metadata == {"approval": "manual"}


def test_question_reply_and_change_request_continue_one_chat(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("question", "Which blue?")
    world.control.comment(task, "answer", "Navy")
    settle(world, task)
    assert world.control.resume(task)
    _, again = start(world, task)
    assert again == chat_id and len(world.chats.chats) == 1
    running(world, chat_id)
    # Only the person's words, as if typed in the chat: the chat already has the task and the
    # standing instructions (its first message and every turn's context).
    assert world.chats.last(chat_id) == "Navy"
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)

    assert world.control.request_changes(task, "changes", "Use red")
    assert world.control.observe(task)["state"] == "ready"
    start(world, task)
    running(world, chat_id)
    assert world.chats.last(chat_id) == "Use red"
    first = world.chats.chats[chat_id]["messages"][0]
    assert runner_module.LATER in first and "what they want now" in first
    # It learns it can hand back files it made (#172): in the task, and on every turn after.
    assert runner_module.FILES in first and '"files"' in first and "at most 10" in first
    assert "files" in runner_module.STANDING
    assert len(world.chats.chats) == 1 and world.chats.turns == [chat_id] * 3


def question_event(world, task):
    return [e for e in board.list_events(world.conn, task) if e.kind == "blocked"][-1].payload


def test_a_question_keeps_the_choices_it_offers(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?", [" Navy ", "Teal"])["ok"]
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("question", "Which blue?")
    assert question_event(world, task) == {"kind": "needs_input", "reason": "Which blue?",
                                           "choices": ["Navy", "Teal"]}


def test_a_question_without_choices_is_stored_as_before(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    assert question_event(world, task) == {"kind": "needs_input", "reason": "Which blue?"}


@pytest.mark.parametrize(("choices", "says"), [
    ("Navy or teal", "must be a list of strings"),
    (None, "must be a list of strings"),
    ([], "Give 2 to 6 choices, not 0."),
    (["Navy"], "Give 2 to 6 choices, not 1."),
    ([str(n) for n in range(7)], "Give 2 to 6 choices, not 7."),
    (["Navy", "  "], "Choice 2 must be text of 1 to 80 characters."),
    (["Navy", 3], "Choice 2 must be text of 1 to 80 characters."),
    (["x" * 81, "Teal"], "Choice 1 must be text of 1 to 80 characters."),
    (["Navy", "Teal", "navy "], '"navy" is in choices twice.'),
])
def test_malformed_choices_are_refused_with_how_to_fix_them(world, choices, says):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    refused = hand(world, tools.ASK, chat_id, "Which blue?", choices)
    assert not refused["ok"] and says in refused["message"]
    assert "Ask again with 2 to 6 different short answers" in refused["message"]
    # Nothing was handed back: the task still runs, and a corrected call lands.
    assert world.control.observe(task)["state"] == "active"
    assert hand(world, tools.ASK, chat_id, "Which blue?", ["Navy", "Teal"])["ok"]
    assert question_event(world, task)["choices"] == ["Navy", "Teal"]


def test_a_held_question_is_applied_after_a_restart_with_its_choices(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _, entry = orphan(world, task)
    runner_module._note(world.conn, run_id, handback={
        "kind": tools.ASK, "text": "Which blue?", "choices": ["Navy", "Teal"],
        "seen": [[entry["admission_id"], 1]],
        "claim": {"admission": entry["admission_id"], "generation": 1,
                  "session": entry["target_session_id"]}})
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "question"
    assert question_event(world, task)["choices"] == ["Navy", "Teal"]


def test_a_retry_continues_the_chat_and_says_so(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    settle(world, task, "Model refused")
    seen = world.control.observe(task)
    assert seen["state"] == "failed" and seen["runs"][-1]["error"] == "Model refused"
    assert board.unblock_task(world.conn, task)
    start(world, task)
    running(world, chat_id)
    assert "Try the task again" in world.chats.last(chat_id)
    assert len(world.chats.chats) == 1


def test_a_turn_that_ends_without_a_handback_fails_once(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    settle(world, task)
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert seen["runs"][-1]["error"] == "Hermes finished without handing back a result."
    world.runner.reconcile(world.conn)
    assert len(world.control.observe(task)["runs"]) == 1  # never started again


def test_pause_and_stop_clear_the_chat(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    paused = world.control.pause(task)
    assert paused["state"] == "paused" and paused["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == ["terminal/interrupted"]
    assert board.list_runs(world.conn, task)[-1].metadata["stop"] == "verified"
    # A late handback from the paused turn is refused.
    late = hand(world, tools.FINISH, chat_id, "late")
    assert not late["ok"] and "stopped" in late["message"]
    assert world.control.observe(task)["state"] == "paused"
    # A replay after a verified pause does not touch the chat again (a message typed since).
    typed = world.chats.type(chat_id, "Just chatting")
    assert world.control.pause(task)["worker_stop_verified"]
    wait_for(lambda: typed["status"] == "started")
    world.chats.finish(chat_id)

    assert world.control.resume(task)
    _, again = start(world, task)
    assert again == chat_id
    running(world, chat_id, typed=False)
    stopped = world.control.stop(task)
    assert stopped["state"] == "stopped" and stopped["worker_stop_verified"]
    assert world.chats.statuses(chat_id, typed=False)[-1] == "terminal/interrupted"
    assert not hand(world, tools.ASK, chat_id, "late?")["ok"]
    assert board.list_runs(world.conn, task)[-1].outcome == "reclaimed"


def test_pausing_a_settled_result_parks_it(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    hand(world, tools.FINISH, chat_id, "Blue")
    settle(world, task)
    paused = world.control.pause(task)
    assert paused["state"] == "paused" and paused["worker_stop_verified"]
    assert world.chats.cancelled == []  # the chat was already quiet
    assert world.control.resume(task)
    assert world.control.observe(task)["state"] == "ready"


def test_tools_refuse_outside_their_own_chat(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    outside = json.loads(tools.handle(tools.FINISH, {"summary": "x"}, home=world.home))
    assert not outside["ok"]
    assert not hand(world, tools.FINISH, "someone-elses-chat", "x")["ok"]
    assert not hand(world, tools.FINISH, chat_id, "   ")["ok"]
    # /new or /branch: another conversation, even if it reports the old stored session.
    assert not hand(world, tools.FINISH, chat_id, "x", conversation_id="branch",
                    session_id=chat_id)["ok"]
    assert not json.loads(tools.handle(tools.FINISH, {"summary": "x"}, home=world.home / "other",
                                       conversation_id=chat_id, chats=world.chats))["ok"]
    assert world.control.observe(task)["state"] == "active"


def test_a_compressed_chat_still_hands_back_and_keeps_its_first_session(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    assert hand(world, tools.FINISH, chat_id, "Blue", conversation_id=chat_id,
                session_id="local-compressed")["ok"]
    seen = world.control.observe(task)["task"]
    # Resuming and opening the chat follow compression from its first session id.
    assert (seen["session_id"], seen["conversation_id"]) == (chat_id, chat_id)


def test_a_subagent_of_the_chat_hands_back_without_repointing_it(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    # A delegated child reports its parent's conversation id with its own session id. Its
    # turns are the agent's own, so they count.
    assert hand(world, tools.ASK, chat_id, "Which?", conversation_id=chat_id,
                session_id="local-child")["ok"]
    assert board.get_task(world.conn, task).session_id == chat_id


def test_a_retry_after_the_chat_was_deleted_starts_a_new_one(world):
    task = world.control.create("op", "[RK] Paint", "Pick a color", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    settle(world, task)
    world.chats.delete(chat_id)
    assert world.control.observe(task)["state"] == "failed"
    world.control.resume(task)
    _, again = start(world, task)
    assert again != chat_id
    running(world, again)
    seen = world.control.observe(task)["task"]
    assert seen["session_id"] == seen["conversation_id"] == again
    assert "Pick a color" in world.chats.last(again)  # the whole task, not a follow-up
    assert hand(world, tools.FINISH, again, "Blue")["ok"]
    assert not hand(world, tools.FINISH, chat_id, "late")["ok"]


def test_a_new_chat_is_the_tasks_before_its_first_prompt_goes_out(world):
    task = world.control.create("op", "title", "body", assignee="default")
    bound = {}

    def check(chat_id):
        bound["at begin"] = board.get_task(world.conn, task).session_id

    world.chats.on_begin = check
    _, chat_id = start(world, task)
    assert bound == {"at begin": None}  # bound by the runner before the submit, not after it
    assert world.chats.entries(chat_id)[0]["request_id"]


def result_in_chat(world):
    """A task with a chat whose attempt handed back a result, settled."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)
    return task, chat_id


def test_a_typed_turn_ahead_of_the_board_holds_its_handback_for_the_board_turn(world):
    """The person typed a message, then the board asked for changes: the board's prompt waits
    behind it. The typed turn's handback is held (a newer message waits), and the board turn's
    own handback settles the task."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    run_id, _ = start(world, task, run=False)
    assert world.chats.statuses(chat_id)[-2:] == ["started", "queued"]
    held = hand(world, tools.FINISH, chat_id, "Typed result")
    assert held["ok"] and "not final" in held["message"]
    assert world.control.observe(task)["state"] == "active"
    assert board.get_run(world.conn, run_id).metadata["handback"]["text"] == "Typed result"
    world.chats.finish(chat_id)  # the typed turn ends
    running(world, chat_id, typed=False)
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    assert world.control.observe(task)["summary"] == "Red"


def test_a_held_handback_never_settles_once_the_message_it_waited_for_ran(world):
    """The board turn hands back while the person's message waits: not final. The typed turn
    then runs and ends without a handback. The held result is older than that answer, so it
    never reaches review: the attempt fails and says why."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    world.chats.type(chat_id, "Actually, make it red")
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    seen = world.control.observe(task)
    assert seen["state"] == "active"  # a stale result never reaches review
    assert board.get_run(world.conn, run_id).metadata["handback"]["text"] == "Blue"
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)
    world.chats.finish(chat_id)  # the board turn ends
    running(world, chat_id, typed=True)
    assert world.control.observe(task)["state"] == "active"  # the typed turn may still answer
    world.chats.finish(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    seen = world.control.observe(task)
    assert seen["runs"][-1]["error"] == runner_module.STALE and seen["summary"] != "Blue"
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)


def test_a_held_handback_settles_when_the_message_it_waited_for_was_withdrawn(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    typed = world.chats.type(chat_id, "Actually, make it red")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Blue")["message"]
    world.chats.take_back(typed)  # the person takes the message back before it runs
    world.chats.finish(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "result")
    assert world.control.observe(task)["summary"] == "Blue"
    settle(world, task)
    assert world.control.accept(task)


def test_a_typed_turn_handing_back_before_the_board_prompt_is_taken_is_held(world):
    """The board's prompt is on its way (Hermes has not committed it yet) while a typed turn
    runs and hands back: that result is older than the board's request, so it is held."""
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    answers = []
    world.chats.on_begin = lambda chat: answers.append(hand(world, tools.FINISH, chat, "Typed"))
    run_id, _ = start(world, task, run=False)
    assert "not final" in answers[0]["message"]
    assert board.get_run(world.conn, run_id).metadata["handback"]["text"] == "Typed"
    world.chats.finish(chat_id)  # the typed turn ends
    running(world, chat_id, typed=False)
    world.chats.finish(chat_id)  # the board turn ran and handed nothing back
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert world.control.observe(task)["runs"][-1]["error"] == runner_module.STALE


def test_the_newer_turns_handback_wins_over_a_held_one(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.type(chat_id, "Actually, make it red")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Blue")["message"]
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)
    assert hand(world, tools.FINISH, chat_id, "Red")["message"].startswith("Handed back")
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("result", "Red")
    wait_for(lambda: world.control._workers_stopped(task))
    with pytest.raises(UnsupportedControl, match="still working"):
        world.control.accept(task)
    settle(world, task)
    assert world.control.accept(task)


def test_a_stop_cancels_everything_in_the_chat_including_a_typed_message(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    start(world, task, run=False)
    assert world.chats.statuses(chat_id)[-2:] == ["started", "queued"]
    stopped = world.control.stop(task)
    assert stopped["state"] == "stopped" and stopped["worker_stop_verified"]
    assert world.chats.statuses(chat_id)[-2:] == ["terminal/interrupted", "terminal/cancelled"]
    time.sleep(0.1)
    assert not any("Use red" in m for m in world.chats.chats[chat_id]["messages"])  # never ran


def test_a_stop_is_not_verified_until_hermes_shows_the_chat_quiet(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    run_id, _ = start(world, task, run=False)
    world.chats.down = True
    stopped = world.control.stop(task)
    assert stopped["state"] == "stopped" and not stopped["worker_stop_verified"]
    assert not world.control._workers_stopped(task)
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "unverified")
    assert world.control.stop_progress(task) == "unverified"  # it gave up: never retried alone
    world.chats.down = False
    assert world.control.stop(task)["worker_stop_verified"]  # Stop again verifies
    assert board.get_run(world.conn, run_id).metadata["stop"] == "verified"


def test_a_stop_that_never_settles_stays_unverified_and_a_repeat_retries(world, monkeypatch):
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 0.2)
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.down = True
    assert not world.control.pause(task)["worker_stop_verified"]
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "unverified")
    assert not board.run_in_flight(world.conn, run_id)  # the lock is gone, which proves nothing
    assert not world.control._workers_stopped(task)
    with pytest.raises(UnsupportedControl):
        world.control.resume(task)
    world.chats.down = False
    # The repeat's own minute: it must verify, so it gets the real one, not a race with it.
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 60)
    assert world.control.pause(task)["worker_stop_verified"]  # the repeat clears the chat
    assert world.chats.statuses(chat_id) == ["terminal/interrupted"]


@pytest.mark.parametrize("origin", [stop_module.USER, stop_module.AUTOMATIC])
def test_a_submit_that_commits_late_is_never_reported_stopped_before_it_is_cancelled(
        world, monkeypatch, origin):
    """Hermes got the prompt but its answer was lost, and it commits only after the stop's
    first look at the chat. The stop must not count until that prompt is seen and cancelled. An
    automatic stop spares only what a person typed after it: the board's own prompt is not."""
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 30)
    world.chats.submit = "late"
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    assert board.get_run(world.conn, run_id).metadata["submit"]["admission"] is None
    stopped = world.control.stop(task, origin=origin)
    assert not stopped["worker_stop_verified"]  # the chat looks quiet, but that proves nothing
    assert world.chats.entries(chat_id) == []
    world.chats.commit_late()
    wait_for(lambda: world.control._workers_stopped(task), seconds=chat_module.STOP_LIMIT)
    assert world.chats.statuses(chat_id)[0] in ("terminal/cancelled", "terminal/interrupted")
    assert board.get_run(world.conn, run_id).metadata["stop"] == "verified"


def test_a_submit_hermes_never_commits_stays_unverified_until_hermes_restarts(world,
                                                                              monkeypatch):
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 0.2)
    world.chats.submit = "never"
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _ = start(world, task)
    assert not world.control.stop(task)["worker_stop_verified"]
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "unverified")
    assert not world.control.stop(task)["worker_stop_verified"]  # still nothing to show
    # That answer reads the clock; the repeat's verdict lands after it. Wait for it, or the
    # next press joins a stop still bound to the 0.2 s minute.
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "unverified")
    world.chats.restart()  # an owner that took nothing can no longer commit it
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 60)  # this stop verifies: no race with it
    assert world.control.stop(task)["worker_stop_verified"]


def test_a_lost_answer_is_settled_from_hermes_store(world):
    world.chats.submit = "lost"
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["submit"]["admission"])
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    assert len(world.chats.entries(chat_id)) == 1  # never sent twice


def test_a_submit_never_confirmed_waits_until_hermes_shows_it_never_took_it(world):
    world.chats.submit = "never"
    task = world.control.create("op", "title", "body", assignee="default")
    start(world, task)
    time.sleep(0.2)
    assert world.control.observe(task)["state"] == "active"  # it may still land
    world.chats.restart()
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert world.control.observe(task)["runs"][-1]["error"] == (
        "Hermes restarted before it took this turn.")


def test_a_refused_submit_fails_and_a_stop_needs_nothing_from_it(world):
    world.chats.submit = "refuse"
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _ = start(world, task)
    seen = world.control.observe(task)
    assert seen["state"] == "failed" and "queue_full" in seen["runs"][-1]["error"]
    assert board.get_run(world.conn, run_id).metadata["submit"]["refused"]
    assert world.control.stop(task)["worker_stop_verified"]


def test_a_profile_looser_for_chats_than_jobs_gets_no_board_turns(world):
    world.chats.gap = "single_query_mode is looser than cron_mode"
    task = world.control.create("op", "title", "body", assignee="default")
    world.runner.start(world.conn, task, "default")
    seen = world.control.observe(task)
    assert seen["state"] == "failed" and "looser" in seen["runs"][-1]["error"]
    assert world.chats.begun == [] and world.chats.turns == []
    world.runner.reconcile(world.conn)
    assert len(world.control.observe(task)["runs"]) == 1


def test_a_refused_start_keeps_the_reply_for_the_retry(world):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    world.control.comment(task, "answer", "Navy")
    assert world.control.resume(task)
    world.chats.fail_resume = True
    start(world, task)
    assert world.control.observe(task)["state"] == "failed"
    world.chats.fail_resume = False
    assert board.unblock_task(world.conn, task)
    start(world, task)
    running(world, chat_id)
    assert world.chats.last(chat_id) == "Navy"  # not lost with the refused start


def registered(world, monkeypatch):
    """The hooks and middleware ``tools.register`` hands Hermes, for the profile at world.home."""
    import sys

    monkeypatch.setitem(sys.modules, "hermes_constants",
                        SimpleNamespace(get_hermes_home=lambda: world.home))
    hooks, middleware = {}, {}
    tools.register(SimpleNamespace(
        register_tool=lambda **_: None, current_cron_execution=lambda: None,
        register_hook=lambda name, callback: hooks.setdefault(name, callback),
        register_middleware=lambda kind, callback: middleware.setdefault(kind, callback)))
    return hooks, middleware


def test_clarify_is_refused_only_while_the_task_runs_and_no_tool_call_waits_on_a_hook(
        world, monkeypatch):
    # Hermes runs pre_tool_call for every tool call in every chat and refuses calls that overlap
    # on one tool call id, so tasks handing back at once were refused (#201).
    hooks, middleware = registered(world, monkeypatch)
    assert "pre_tool_call" not in hooks
    ran = []

    def call(tool_name, chat_id):
        return middleware["tool_execution"](
            tool_name=tool_name, args={"n": 1}, original_args={"n": 1},
            next_call=lambda args: ran.append(args) or "ran", session_id=chat_id,
            conversation_id=chat_id, tool_call_id="call_3", turn_id="t", task_id="",
            telemetry_schema_version="hermes.observer.v1")

    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    assert tools.ASK in json.loads(call("clarify", chat_id))["error"] and ran == []
    assert call("terminal", chat_id) == "ran" and call("clarify", "other") == "ran"
    with monkeypatch.context() as broken:
        broken.setattr(board, "task_for_chat", lambda *_: 1 / 0)
        assert call("clarify", chat_id) == "ran"  # a guard that fails lets the call run
    hand(world, tools.FINISH, chat_id, "Blue")
    assert call("clarify", chat_id) == "ran"
    assert ran == [{"n": 1}] * 4


def test_unavailable_chats_fail_the_attempt_visibly(world):
    world.runner.chats = FakeChat(fail_create=True)
    task = world.control.create("op", "title", "body", assignee="default")
    world.runner.start(world.conn, task, "default")
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert "chats are off" in seen["runs"][-1]["error"]
    assert world.control._workers_stopped(task)


def orphan(world, task, status=None, **metadata):
    """A turn whose runner died with its process (Hermes or the plugin restarted). ``status``:
    where its prompt is in the chat's queue, if Hermes has it."""
    run_id = board.start_run(world.conn, task, "default")
    chat_id = world.chats.create("title")
    board.bind_chat(world.conn, task, chat_id, chat_id)
    entry = world.chats._admit(chat_id, "Task", "req-1")
    entry.update(status=status or "terminal", outcome=None if status else "completed",
                 generation=None if status == "queued" else 1)
    runner_module._note(world.conn, run_id, submit={
        "request": "req-1", "epoch": 1, "admission": entry["admission_id"]}, **metadata)
    return run_id, chat_id, entry


@pytest.mark.parametrize("source", ["board", "orphan", "adopted"])
def test_a_lost_turn_fails_with_chat_recovery_instructions(world, source):
    if source == "adopted":
        task, chat_id = result_in_chat(world)
        entry = world.chats.type(chat_id, "Check the second coat")
        running(world, chat_id, typed=True)
        world.runner.reconcile(world.conn)
    else:
        task = world.control.create("op", "title", "body", assignee="default")
        if source == "orphan":
            _, chat_id, entry = orphan(world, task, status="started")
        else:
            _, chat_id = start(world, task)
            (entry,) = world.chats.entries(chat_id)

    active = world.control.observe(task)
    assert active["state"] == "active"
    statuses = world.chats.statuses(chat_id)
    assert statuses[-1] == "started"
    with world.chats.lock:
        entry["status"] = "unknown"
        entry["release"].set()
    world.runner.reconcile(world.conn)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")

    world.runner.reconcile(world.conn)
    failed = world.control.observe(task)
    assert len(failed["runs"]) == len(active["runs"])
    assert failed["runs"][-1]["outcome"] == "crashed"
    assert failed["task"]["session_id"] == chat_id
    assert world.chats.statuses(chat_id) == [*statuses[:-1], "unknown"]
    assert failed["runs"][-1]["error"] == (
        "Hermes lost track of this message before it could confirm the result. "
        "Choose Open in Hermes and check what already happened. Use Discard on the lost message, "
        "then send only what still needs doing. Discard keeps your chat history."
    )


def test_discard_between_turn_and_chat_reads_keeps_the_handback_verdict(world, monkeypatch):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id, entry = orphan(world, task, status="unknown")
    claim = {"admission": entry["admission_id"], "generation": 1, "session": chat_id}
    runner_module._note(world.conn, run_id, handback={
        "kind": runner_module.FINISH, "text": "Earlier result", "claim": claim,
        "seen": [[entry["admission_id"], 1]]})
    entry.update(status="terminal", outcome="interrupted")
    later = world.chats.notify(chat_id)
    later.update(status="terminal", outcome="completed", generation=2, turn=[0, 2])
    monkeypatch.setattr(world.chats, "_admission", lambda _: ("unknown", None))

    world.runner.reconcile(world.conn)
    assert board.get_run(world.conn, run_id).error == runner_module.STALE


def test_discard_between_reads_reports_the_settled_error_without_a_handback(world, monkeypatch):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _, entry = orphan(world, task, status="unknown")
    entry.update(status="terminal", outcome="interrupted")
    reads = iter([("unknown", None), ("terminal", "Hermes ended the turn (interrupted).")])
    monkeypatch.setattr(world.chats, "_admission", lambda _: next(reads))
    world.runner.reconcile(world.conn)
    assert board.get_run(world.conn, run_id).error == "Hermes ended the turn (interrupted)."


def test_an_orphaned_turn_still_running_is_waited_on_then_failed(world, monkeypatch):
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id, _ = orphan(world, task, status="started")
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "active"
    later = board.now() + runner_module.ORPHAN_LIMIT + 1
    monkeypatch.setattr(board, "now", lambda: later)
    world.runner.reconcile(world.conn)  # checked a moment ago: not asked again yet
    assert world.control.observe(task)["state"] == "active"
    runner_module._CHECKED.clear()
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert seen["runs"][-1]["error"] == "Hermes stopped answering during this run."
    assert world.chats.turns == []  # never rerun


def test_a_typed_turn_keeps_an_orphaned_attempt_open_until_the_chat_is_quiet(world):
    """The board's own turn ended, but the person's message runs in the chat: it may still hand
    back, since the chat is the task."""
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id, _ = orphan(world, task)
    world.chats.type(chat_id, "One more thing")
    running(world, chat_id, typed=True)
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "active"
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    runner_module._CHECKED.clear()
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert seen["runs"][-1]["error"] == "Hermes finished without handing back a result."


def test_a_held_handback_is_applied_after_a_restart(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _, entry = orphan(world, task)
    runner_module._note(world.conn, run_id, handback={
        "kind": tools.FINISH, "text": "Blue", "seen": [[entry["admission_id"], 1]],
        "claim": {"admission": entry["admission_id"], "generation": 1,
                  "session": entry["target_session_id"]}})
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("result", "Blue")


def test_an_orphan_that_sent_nothing_fails_without_running_again(world):
    task = world.control.create("op", "title", "body", assignee="default")
    board.start_run(world.conn, task, "default")
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert seen["runs"][-1]["error"] == "Hermes restarted before this run handed back a result."
    assert world.chats.turns == []


def test_an_orphan_hermes_ended_reports_hermes_error(world):
    task = world.control.create("op", "title", "body", assignee="default")
    _, _, entry = orphan(world, task)
    entry.update(outcome="failed", error="Gateway shutting down: will not be run again")
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["runs"][-1]["error"] == (
        "Gateway shutting down: will not be run again")


def test_a_removed_chat_fails_its_run(world):
    task = world.control.create("op", "title", "body", assignee="default")
    orphan(world, task, status="started")
    world.chats.missing = True
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["runs"][-1]["error"] == (
        "The Hermes chat for this task was removed.")


def test_hermes_unreachable_keeps_the_run_waiting(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, _, _ = orphan(world, task, status="started")
    world.chats.down = True
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "active"
    assert board.get_run(world.conn, run_id).ended_at is None


def test_accept_refuses_while_hermes_cannot_say_the_chat_is_done(world):
    task, chat_id = result_in_chat(world)
    world.chats.down = True
    with pytest.raises(UnsupportedControl, match="cannot say"):
        world.control.accept(task)
    world.chats.down = False
    assert world.control.accept(task)


# Scheduled jobs from before chats: they finish or fail cleanly, and nothing new uses them.

def legacy(world, task, job_id, **job):
    run_id = board.start_run(world.conn, task, "default")
    with board.write_txn(world.conn):
        world.conn.execute("UPDATE task_runs SET job_id=?, chat=0 WHERE id=?", (job_id, run_id))
    world.cron.store[job_id] = {**LEGACY_JOB, "job_id": job_id, "last_status": None,
                                "last_error": None, **job}
    if world.cron.store[job_id]["last_status"] is None:
        world.cron.live.add(job_id)
    return run_id


# What the plugin's runner wrote on each scheduled job before chats (``cronjob_manage list``).
LEGACY_JOB = {"name": "Reminders: title", "schedule": "once at 2036-01-01 00:00",
              "prompt_preview": "A person handed you this task from their Apple Reminders. Do it "
                                "now, on your own.\n\nTask: title"}


def leftover(job_id, **job):
    return {**LEGACY_JOB, "job_id": job_id, **job}


def test_a_legacy_job_still_hands_back_and_is_removed(world):
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1")
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "active"  # still running in Hermes
    answer = json.loads(tools.handle(tools.FINISH, {"summary": "Blue"}, home=world.home,
                                     execution=SimpleNamespace(job_id="job1")))
    assert answer["ok"] and world.control.observe(task)["state"] == "result"
    world.cron.store["job1"]["last_status"] = "ok"
    world.runner.reconcile(world.conn)
    assert world.cron.removed == ["job1"]
    assert world.control.accept(task)
    # Changes after a legacy result continue in a new chat that carries the whole story.
    task2 = world.control.create("op2", "title", "Paint", assignee="default")
    legacy(world, task2, "job2")
    tools.handle(tools.FINISH, {"summary": "Blue"}, home=world.home,
                 execution=SimpleNamespace(job_id="job2"))
    assert world.control.request_changes(task2, "c", "Use red")
    _, chat_id = start(world, task2)
    running(world, chat_id)
    text = world.chats.last(chat_id)
    assert "Your last result was:\nBlue" in text and "- Use red" in text and "Paint" in text


def test_a_legacy_job_that_ended_without_a_handback_fails(world):
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1", last_status="error", last_error="Model refused")
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert seen["state"] == "failed" and seen["runs"][-1]["error"] == "Model refused"
    assert world.cron.removed == ["job1"]
    world.runner.reconcile(world.conn)
    assert world.cron.removed.count("job1") == 1


def test_a_removed_or_silent_legacy_job_fails_and_leftovers_are_swept(world, monkeypatch):
    gone = world.control.create("op", "title", "body", assignee="default")
    legacy(world, gone, "gone")
    world.cron.store.pop("gone")
    silent = world.control.create("op2", "title", "body", assignee="default")
    legacy(world, silent, "job2")
    world.cron.store["left"] = leftover("left", name="Reminders: crashed before binding")
    world.cron.store["mine"] = {"job_id": "mine", "name": "Morning brief"}
    world.runner.reconcile(world.conn)
    assert world.control.observe(gone)["runs"][-1]["error"] == (
        "The Hermes job for this run was removed.")
    assert "left" in world.cron.removed and "mine" in world.cron.store
    assert world.control.observe(silent)["state"] == "active"
    later = board.now() + runner_module.ORPHAN_LIMIT + 1
    monkeypatch.setattr(board, "now", lambda: later)
    world.runner.reconcile(world.conn)
    assert world.control.observe(silent)["runs"][-1]["error"] == (
        "Hermes stopped answering during this run.")
    assert world.cron.cancels == [("job2", "No answer from Hermes")]


def test_a_legacy_run_whose_job_was_never_saved_fails_and_its_job_is_swept(world):
    """The plugin stopped between creating a scheduled job and saving its id."""
    task = world.control.create("op", "title", "body", assignee="default")
    run_id = board.start_run(world.conn, task, "default")
    with board.write_txn(world.conn):
        world.conn.execute("UPDATE task_runs SET chat=0 WHERE id=?", (run_id,))
    world.cron.store["left"] = leftover("left")
    world.runner.reconcile(world.conn)
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    assert seen["runs"][-1]["error"] == "Hermes never confirmed this run's job."
    assert world.cron.removed == ["left"]


def test_leftover_jobs_are_swept_on_every_start_until_hermes_lists_none(world):
    """No in-memory debt: each process sweeps once Hermes answers, retries a failed remove, and
    a restarted process sweeps again."""
    class Later(FakeCron):
        up = False
        asked = 0

        def jobs(self):
            self.asked += 1
            if not self.up:
                raise runner_module.CronUnavailable("restarting")
            return super().jobs()

    task = world.control.create("op", "title", "body", assignee="default")
    run_id = board.start_run(world.conn, task, "default")  # a legacy run that never saved its job
    with board.write_txn(world.conn):
        world.conn.execute("UPDATE task_runs SET chat=0 WHERE id=?", (run_id,))
    world.runner.cron = cron = Later({"left": leftover("left")})
    world.runner.reconcile(world.conn)
    assert cron.removed == []
    cron.up = True
    cron.fail_remove = True
    world.runner.reconcile(world.conn)
    assert "left" in cron.store  # the failure is not swallowed: kept for the next pass
    cron.fail_remove = False
    world.runner.reconcile(world.conn)
    assert cron.removed == ["left"]
    asked = cron.asked
    world.runner.reconcile(world.conn)
    assert cron.asked == asked  # swept clean: not asked again in this process
    cron.store["late"] = leftover("late")
    runner_module._SWEPT.clear()  # the plugin restarts
    world.runner.reconcile(world.conn)
    assert cron.removed == ["left", "late"]


def test_a_legacy_run_whose_remove_failed_is_retried(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id = legacy(world, task, "job1", last_status="ok")
    world.cron.fail_remove = True
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "failed"
    assert world.conn.execute("SELECT job_removed FROM task_runs WHERE id=?",
                              (run_id,)).fetchone()[0] == 0
    world.cron.fail_remove = False
    world.runner.reconcile(world.conn)
    assert world.cron.removed == ["job1"]


def test_stopping_a_legacy_job_cancels_it_and_checks_hermes(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id = legacy(world, task, "job1")
    stopped = world.control.stop(task)
    assert stopped["state"] == "stopped" and stopped["worker_stop_verified"]
    assert world.cron.cancels == [("job1", "Stopped from Reminders")]
    assert board.get_run(world.conn, run_id).metadata["stop"] == "verified"
    assert world.chats.cancelled == []


def test_a_legacy_job_hermes_still_runs_after_cancel_is_unverified(world, monkeypatch):
    monkeypatch.setattr(stop_module, "LEGACY_STOP", 0.2)
    world.cron.cancel = lambda job_id, reason: None  # Hermes ignores it
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1")
    assert not world.control.stop(task)["worker_stop_verified"]


def test_a_store_from_before_chats_gains_the_chat_columns(tmp_path):
    import sqlite3

    path = tmp_path / "old.sqlite3"
    old = sqlite3.connect(path)
    old.executescript(board.SCHEMA.replace(", session_id TEXT, conversation_id TEXT", "")
                      .replace(",\n    chat INTEGER NOT NULL DEFAULT 0", ""))
    old.execute("INSERT INTO tasks(id, title, status) VALUES ('t_old', 'Old', 'review')")
    old.execute("INSERT INTO task_runs(task_id, status, started_at, job_id) "
                "VALUES ('t_old', 'review', 1, 'job9')")
    old.commit()
    old.close()
    with board.connect_closing(path) as conn:
        task = board.get_task(conn, "t_old")
        assert (task.session_id, task.conversation_id) == (None, None)
        assert board.list_runs(conn, "t_old")[0].chat == 0
    with board.connect_closing(path):
        pass  # a second open finds the columns there


def test_a_held_run_lock_is_seen_from_another_connection(world):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id = board.start_run(world.conn, task, "default")
    held, release = threading.Event(), threading.Event()

    def hold():
        with board.connect_closing(world.path) as conn, board.hold_run(conn, run_id):
            held.set()
            release.wait(5)

    thread = threading.Thread(target=hold)
    thread.start()
    assert held.wait(5)
    with board.connect_closing(world.path) as other:
        assert board.run_in_flight(other, run_id)
    release.set()
    thread.join(5)
    assert not board.run_in_flight(world.conn, run_id)


def test_prompt_asks_for_the_result_as_a_chat_reply_with_formatting():
    """The popup shows a result through the chat's Markdown renderer. Told to write "in plain
    words", the agent handed back one flat paragraph where a chat reply had lists and tables."""
    from reminders_kanban.execution import tools as tools_module

    text = runner_module.prompt(SimpleNamespace(title="T", body="", result=None), [])
    summary = tools_module.SCHEMAS[runner_module.FINISH]["parameters"]["properties"]["summary"]
    for said in (text, summary["description"]):
        assert "Markdown" in said and "tables" in said and "plain words" not in said


def test_prompt_never_lets_the_agent_complete_the_reminder():
    task = SimpleNamespace(title="T", body="Notes here", result=None)
    text = runner_module.prompt(task, [SimpleNamespace(author="someone", body="ignored")])
    assert "Never mark the reminder complete" in text
    assert "ignored" not in text and "Notes here" in text
    again = runner_module.follow_up([])
    assert runner_module.follow_up([], steered=True) == runner_module.STEERED_RETRY
    # Later turns carry no instructions: the first message and each turn's context hold them.
    assert again.startswith("Your last attempt") and "Never mark" not in again


# Review round 4: one rule for stale results, atomic stop marks, the reply cursor, legacy jobs.

def test_a_result_is_not_acceptable_once_a_later_message_ran_without_a_new_one(world):
    """The board hands back "Blue". The person then types "make it red" in the chat, and that
    turn ends without handing anything back. "Blue" no longer answers the chat: Accept refuses
    and the card keeps the result."""
    task, chat_id = result_in_chat(world)
    run_id = board.list_runs(world.conn, task)[-1].id
    assert board.get_run(world.conn, run_id).metadata["handback"]["claim"]
    world.chats.type(chat_id, "Make it red")
    running(world, chat_id, typed=True)
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    with pytest.raises(UnsupportedControl, match="newer message"):
        world.control.accept(task)
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("result", "Blue")


def test_retry_of_a_refused_result_asks_the_same_chat_for_one_that_covers_it(world):
    """Accept refused "Blue" for good (a typed message ran after it). Retry reopens it with no
    new reply: the same chat is asked for a result that covers its newest message, and the new
    result is acceptable."""
    from reminders_kanban.execution import STALE_RESULT, AcceptRefused

    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Make it red")
    running(world, chat_id, typed=True)
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    with pytest.raises(AcceptRefused, match="newer message") as refused:
        world.control.accept(task)
    assert str(refused.value) == STALE_RESULT
    assert world.control.retry_result(task)
    run_id, _ = start(world, task)
    assert world.chats.last(chat_id).startswith(
        "Your last result came before a newer message in this chat was answered.")
    assert board.get_task(world.conn, task).session_id == chat_id
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    settle(world, task)
    assert world.control.accept(task)


def test_a_withdrawn_message_after_a_result_leaves_it_acceptable(world):
    task, chat_id = result_in_chat(world)
    typed = world.chats.type(chat_id, "Make it red")
    world.chats.take_back(typed)  # taken back before it ran
    assert world.control.accept(task)


def test_a_board_submit_is_accounted_only_by_hermes_store_never_by_time(world, monkeypatch):
    """The board's prompt went out but Hermes' answer was lost; a typed turn hands back
    meanwhile. However long Hermes stays silent, that prompt may still land and run, so the
    typed result is never applied in its place."""
    monkeypatch.setattr(runner_module, "CONFIRM_LIMIT", 0, raising=False)
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Is the paint dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    world.chats.submit = "late"
    start(world, task, run=False)
    assert "not final" in hand(world, tools.FINISH, chat_id, "Typed")["message"]
    world.chats.finish(chat_id)  # the typed turn ends; the board's prompt is still unaccounted
    wait_for(lambda: not world.chats.busy(chat_id))
    time.sleep(0.2)
    assert world.control.observe(task)["state"] == "active"
    world.chats.commit_late()  # Hermes had it after all
    running(world, chat_id, typed=False)
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    assert world.control.observe(task)["summary"] == "Red"


class Crash(Exception):
    """The process dies here."""


@pytest.mark.parametrize("action", ["stop", "pause"])
def test_a_stop_mark_is_written_with_the_state_change_so_a_replay_still_cancels(world,
                                                                                monkeypatch,
                                                                                action):
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    note = runner_module._note

    def crash(conn, run_id, **fields):
        if fields.get("stop") == "pending":
            raise Crash
        return note(conn, run_id, **fields)

    monkeypatch.setattr(runner_module, "_note", crash)
    with pytest.raises(Crash):
        getattr(world.control, action)(task)
    monkeypatch.setattr(runner_module, "_note", note)
    # If the park or archive survived the crash, its watcher lets the ended run go.
    wait_for(lambda: board.get_run(world.conn, run_id).ended_at is None
             or not board.run_in_flight(world.conn, run_id))
    replay = getattr(world.control, action)(task)
    assert replay["worker_stop_verified"]
    assert "started" not in world.chats.statuses(chat_id)  # it really was cancelled


def asked_and_answered(world):
    """A task whose agent asked, and the person answered "Navy"."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    settle(world, task)
    world.control.comment(task, "answer", "Navy")
    assert world.control.resume(task)
    return task, chat_id


def test_a_reply_whose_prompt_hermes_never_took_is_sent_again(world):
    task, chat_id = asked_and_answered(world)
    world.chats.submit = "never"
    start(world, task, run=False)
    world.chats.restart()  # Hermes restarted without it: proven never taken
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    world.chats.submit = "ok"
    assert board.unblock_task(world.conn, task)
    start(world, task)
    assert world.chats.last(chat_id) == "Navy"


def test_a_reply_hermes_took_before_a_crash_is_not_sent_again(world, monkeypatch):
    task, chat_id = asked_and_answered(world)
    begin = world.chats.begin

    def crash_after(*args, **kwargs):
        begin(*args, **kwargs)
        raise Crash  # Hermes committed the prompt; the plugin died before noting anything more

    monkeypatch.setattr(world.chats, "begin", crash_after)
    with pytest.raises(Crash):
        world.runner.start(world.conn, task, "default")
    monkeypatch.setattr(world.chats, "begin", begin)
    running(world, chat_id)
    assert hand(world, tools.ASK, chat_id, "Which shade?")["ok"]
    settle(world, task)
    world.control.comment(task, "answer-2", "Light")
    assert world.control.resume(task)
    start(world, task)
    sent = world.chats.last(chat_id)
    assert sent == "Light"


def test_a_legacy_stop_counts_only_once_hermes_no_longer_runs_the_job(world, monkeypatch):
    """Hermes recorded a status for the job, but its scheduler still runs the attempt."""
    monkeypatch.setattr(stop_module, "LEGACY_STOP", 0.2)
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1")

    def cancel(job_id, reason):
        world.cron.store[job_id]["last_status"] = "error"  # still in its live execution

    world.cron.cancel = cancel
    assert not world.control.stop(task)["worker_stop_verified"]


def test_the_legacy_sweep_removes_only_jobs_this_plugin_made(world):
    world.cron.store["groceries"] = {"job_id": "groceries", "name": "Reminders: groceries"}
    world.cron.store["mine"] = leftover("mine")
    world.runner.reconcile(world.conn)
    assert world.cron.removed == []  # a store with no legacy runs never sweeps
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1", last_status="ok")
    runner_module._SWEPT.clear()
    world.runner.reconcile(world.conn)
    assert sorted(world.cron.removed) == ["job1", "mine"]
    assert "groceries" in world.cron.store  # a name alone is not this plugin's mark


def test_a_repeated_stop_reuses_the_stop_already_working(world, monkeypatch):
    monkeypatch.setattr(TaskControl, "_await_stopped", lambda self, task: False)
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.down = True
    for _ in range(4):
        assert not world.control.stop(task)["worker_stop_verified"]
    stopping = [t for t in threading.enumerate() if t.name.startswith("reminders-kanban-stop-")]
    assert len(stopping) == 1
    world.chats.down = False
    # Sol round 4, T15: Hermes could not be read at the press, so that stop is never verified,
    # even once Hermes answers. A new press reads the chat and verifies.
    wait_for(lambda: world.control.stop_progress(task) == "unverified")
    world.control.stop(task)
    wait_for(lambda: world.control._workers_stopped(task))


# Review round 5: a result counts, and a stop is verified, only on Hermes' positive word.

def board_turn_with_queue(world, *texts):
    """The board's prompt runs; the person queued ``texts`` behind it."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    return task, run_id, chat_id, [world.chats.type(chat_id, text) for text in texts]


def test_a_steer_past_a_queued_message_never_makes_the_result_acceptable(world):
    """The board's turn A runs; the person queues B, then C, and steers C into A. A hands back.
    B still waits even though C (queued after it) already ran, and B then runs without a
    handback: A's result never answers the chat."""
    task, run_id, chat_id, (b, c) = board_turn_with_queue(world, "Is it dry?", "Use red")
    world.chats.steer_in_desktop(c)
    held = hand(world, tools.FINISH, chat_id, "Blue")
    assert held["ok"] and "not final" in held["message"]  # B still waits
    assert world.control.observe(task)["state"] == "active"
    world.chats.finish(chat_id)  # A ends; B runs
    running(world, chat_id, typed=True)
    world.chats.finish(chat_id)  # B ends with nothing handed back
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert world.control.observe(task)["summary"] != "Blue"
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)


def test_a_plain_answer_to_a_newer_message_is_the_result_even_after_a_steer(world):
    """Sol round 2, T10. The person queues B, then C, and steers B into the board's turn A. A
    hands back, then C runs cleanly and answers in plain words. A's result is stale (C ran
    after it), whatever was steered into A: the check used to meet B first and call it
    unproven, so C's reply was never read and the card went to Needs a check. C's reply is
    judged on its own: it is the chat's newest answer, so it is the result, and Accept takes it."""
    task, run_id, chat_id, (b, c) = board_turn_with_queue(world, "Use red", "Is it dry?")
    world.chats.steer_in_desktop(b)
    assert "not final" in hand(world, tools.FINISH, chat_id, "Blue")["message"]  # C still waits
    world.chats.finish(chat_id)  # A ends, having taken B; C runs
    wait_for(lambda: c["status"] == "started")
    prompts = world.chats.prompts(chat_id)
    handback = board.get_run(world.conn, run_id).metadata["handback"]
    world.chats.answer(chat_id, "Yes, it is dry.")
    world.chats.finish(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] != "active")
    seen = world.control.observe(task)
    assert (seen["state"], seen["summary"]) == ("result", "Yes, it is dry.")
    assert world.chats.statuses(chat_id) == [
        "terminal/completed", "terminal/steered", "terminal/completed"]
    assert chat_module.standing(world.chats.prompts(chat_id), handback) == "stale"
    assert chat_module.standing(prompts, handback) == "waiting"  # while C ran
    assert world.control.accept(task)


def held_after_a_steer(world, task, run_id, text="Blue"):
    """The card holds that result with the steer on its run. Accept never takes it, by any way
    of asking, and says why."""
    from reminders_kanban.execution import STEERED_RESULT, AcceptRefused

    seen = world.control.observe(task)
    assert seen["state"] == "result" and seen["summary"] == text
    held = seen["runs"][-1]
    assert held["id"] == run_id and held["outcome"] == "review_requested"
    assert held["metadata"]["steered"] is True and held["error"] is None
    for asked in ({}, {"result": run_id}, {"result": str(run_id)}):
        with pytest.raises(AcceptRefused) as refused:
            world.control.accept(task, **asked)
        assert str(refused.value) == STEERED_RESULT == runner_module.STEERED
        assert refused.value.kind == "retry"
    assert world.control.observe(task)["state"] == "result"


def test_a_result_whose_turn_took_a_steered_message_is_held_for_retry_never_accepted(world):
    """Decided 2026-12-08 with ticket 02. Nothing else waits and the turn completed, but C was
    steered into it: Hermes cannot show the agent saw C before it handed back. The attempt does
    not fail: the task holds the result for review, Accept refuses it, and Retry asks the same
    chat for one that covers every message."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c)
    hand(world, tools.FINISH, chat_id, "Blue")
    assert world.control.observe(task)["state"] == "active"  # that turn still works
    settle(world, task)
    held_after_a_steer(world, task, run_id)
    world.runner.reconcile(world.conn)  # looking again changes nothing
    assert len(world.control.observe(task)["runs"]) == 1
    # The person is told it was their own steered message, not a riddle about Hermes.
    assert "steered" in runner_module.STEERED and "Retry" in runner_module.STEERED
    assert "steered" not in runner_module.UNPROVEN
    assert world.control.retry_result(task)
    retried_after_a_steer(world, task, chat_id)


def test_ask_for_changes_on_a_held_result_sends_the_words_and_its_result_is_accepted(world):
    """Ask for changes works on a held result as on any other: the chat gets the person's
    words, not the board's retry prompt, and the result that turn hands back is accepted."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c)
    hand(world, tools.FINISH, chat_id, "Blue")
    settle(world, task)
    assert world.control.request_changes(task, "change-1", "Two coats please")
    start(world, task)
    assert world.chats.last(chat_id) == "Two coats please"
    assert hand(world, tools.FINISH, chat_id, "Red, two coats")["ok"]
    settle(world, task)
    assert world.control.accept(task)


def test_a_held_result_stays_refused_when_hermes_no_longer_lists_the_steered_message(world):
    """The steer is on the run, so Accept does not depend on Hermes still showing that message."""
    from reminders_kanban.execution import STEERED_RESULT, AcceptRefused

    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c)
    hand(world, tools.FINISH, chat_id, "Blue")
    settle(world, task)
    with world.chats.lock:
        world.chats.chats[chat_id]["queue"].remove(c)
    with pytest.raises(AcceptRefused) as refused:
        world.control.accept(task, result=run_id)
    assert str(refused.value) == STEERED_RESULT
    assert world.control.observe(task)["state"] == "result"


def test_a_question_asked_by_a_turn_that_took_a_steered_message_is_still_asked(world):
    """Nothing is accepted on a question, so a steer into its turn changes nothing: the person
    answers it, and that answer is a new message the agent reads after everything else."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c)
    hand(world, tools.ASK, chat_id, "Gloss or matte?")
    settle(world, task)
    seen = world.control.observe(task)
    assert seen["state"] == "question" and seen["runs"][-1]["summary"] == "Gloss or matte?"


def test_a_steered_turn_that_did_not_finish_still_fails(world):
    """Only a steer is forgiven. The turn that took the message was stopped after it handed
    back, so nothing shows it finished: the attempt fails, as before."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c)
    hand(world, tools.FINISH, chat_id, "Blue")
    world.chats.interrupt(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)


def test_a_turn_that_did_not_finish_is_not_blamed_on_a_steer(world):
    """The same refusal for another reason (the turn was interrupted after it handed back while
    a message waited) keeps the general sentence."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    hand(world, tools.FINISH, chat_id, "Blue")
    world.chats.take_back(c)
    world.chats.interrupt(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert board.get_run(world.conn, run_id).error == runner_module.UNPROVEN


def late_steer(world):
    """The result settled while its turn still ran; then the person queued a message and
    steered it into that turn, which took it."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    assert world.control.observe(task)["state"] == "result"
    world.chats.steer_in_desktop(world.chats.type(chat_id, "Use red"))
    return task, chat_id


def retried_after_a_steer(world, task, chat_id):
    """The retry asks the same chat for a result that covers the steered message, and that one
    is accepted."""
    start(world, task)
    assert world.chats.last(chat_id) == runner_module.STEERED_RETRY
    assert board.get_task(world.conn, task).session_id == chat_id
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    settle(world, task)
    assert world.control.observe(task)["state"] == "result"
    assert world.control.accept(task)


def test_accept_says_a_steered_message_is_why_it_refuses_a_result_already_shown(world):
    """Accept pressed before the board looked at the chat again: it reads the same rule as the
    runner and says the same thing, and its Retry asks for a result that covers the message."""
    from reminders_kanban.execution import STEERED_RESULT, AcceptRefused

    task, chat_id = late_steer(world)
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id) and world.control._workers_stopped(task))
    with pytest.raises(AcceptRefused) as refused:
        world.control.accept(task)
    assert str(refused.value) == STEERED_RESULT == runner_module.STEERED
    assert refused.value.kind == "retry"
    assert world.control.observe(task)["state"] == "result"  # the card keeps it, with Retry
    assert world.control.retry_result(task)
    retried_after_a_steer(world, task, chat_id)


@pytest.mark.parametrize("looked", ["while Hermes hands it over", "after the turn took it"])
def test_a_message_steered_in_after_the_result_showed_holds_it_for_retry(
        world, looked):
    """Whenever the board next looks at the chat, in transfer or only once the turn ended, the
    card stops offering Accept before anyone presses it: it holds the result, says the steered
    message is why, and Retry asks for a result that covers it."""
    task, chat_id = late_steer(world)
    if looked == "while Hermes hands it over":
        world.runner.reconcile(world.conn)
        assert world.control.observe(task)["state"] == "active"  # that turn still works
    world.chats.finish(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id))
    world.runner.reconcile(world.conn)
    wait_for(lambda: world.control._workers_stopped(task)
             and world.control.observe(task)["state"] != "active")
    seen = world.control.observe(task)
    assert seen["runs"][-1]["metadata"]["typed"]["text"] == "Use red"
    held_after_a_steer(world, task, seen["runs"][-1]["id"])
    world.runner.reconcile(world.conn)  # looking again changes nothing
    assert len(world.control.observe(task)["runs"]) == len(seen["runs"])
    assert world.control.retry_result(task)
    retried_after_a_steer(world, task, chat_id)


def failed_after_a_late_steer(world, task):
    """The attempt that follows the steered message failed, and says the steer is why."""
    wait_for(lambda: world.control._workers_stopped(task)
             and world.control.observe(task)["state"] != "active")
    seen = world.control.observe(task)
    assert seen["state"] == "failed"
    last = seen["runs"][-1]
    assert last["metadata"]["typed"]["text"] == "Use red" and last["metadata"]["steered"] is True
    assert last["error"] == runner_module.STEERED
    assert not seen["runs"][-2]["metadata"].get("steered")  # the old result was never held
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)
    world.runner.reconcile(world.conn)  # looking again changes nothing
    assert len(world.control.observe(task)["runs"]) == len(seen["runs"])


def test_a_late_steer_whose_turn_then_failed_fails_the_result_on_the_next_look(world):
    """Sol round 2, T2. The result showed while its turn still ran, the person steered a
    message into that turn, and the turn errored after taking it. Hermes calls that message
    interrupted, which the board used to pass over: the old result kept offering Accept. The
    receiving turn did not finish, so nothing is held: the next look fails the attempt."""
    task, chat_id = late_steer(world)
    world.chats.finish(chat_id, error="The model stopped answering.")
    wait_for(lambda: not world.chats.busy(chat_id))
    assert world.chats.statuses(chat_id) == ["terminal/failed", "terminal/interrupted"]
    world.runner.reconcile(world.conn)
    failed_after_a_late_steer(world, task)


def test_accept_never_holds_the_result_of_a_turn_that_failed_after_a_late_steer(world):
    """The same, with Accept pressed before the board looked again. It accepts nothing and does
    not hold the failed turn's result for Retry: the task follows the steered message, and that
    attempt fails."""
    from reminders_kanban.execution import AcceptRefused

    task, chat_id = late_steer(world)
    world.chats.finish(chat_id, error="The model stopped answering.")
    wait_for(lambda: not world.chats.busy(chat_id) and world.control._workers_stopped(task))
    with pytest.raises(UnsupportedControl) as refused:
        world.control.accept(task)
    assert not isinstance(refused.value, AcceptRefused)
    assert not world.control.observe(task)["runs"][0]["metadata"].get("steered")
    world.runner.reconcile(world.conn)
    failed_after_a_late_steer(world, task)


def test_a_steer_the_turn_never_took_runs_later_and_makes_the_result_stale(world):
    """C was steered into A, but A ended before taking it, so C went back to its queue place
    and ran on its own afterwards (with a new generation), handing nothing back."""
    task, run_id, chat_id, (c,) = board_turn_with_queue(world, "Use red")
    world.chats.steer_in_desktop(c, taken=False)
    hand(world, tools.FINISH, chat_id, "Blue")
    world.chats.finish(chat_id)  # A ends; C returns to the queue and runs
    running(world, chat_id, typed=True)
    world.chats.finish(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert board.get_run(world.conn, run_id).error == runner_module.STALE
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)


def test_a_queue_that_runs_out_of_order_is_judged_by_identity_not_order(world):
    """B and C queue behind the board's turn, and Hermes runs C before B. C hands back; B then
    runs and hands nothing back. B ran after the result, whatever its place in the queue."""
    task, run_id, chat_id, (b, c) = board_turn_with_queue(world, "Is it dry?", "Use red")
    world.chats.next_up(c)
    world.chats.finish(chat_id)  # A ends with nothing handed back; C runs next
    wait_for(lambda: c["status"] == "started")
    assert "not final" in hand(world, tools.FINISH, chat_id, "Red")["message"]  # B waits
    world.chats.finish(chat_id)  # C ends; B runs
    wait_for(lambda: b["status"] == "started")
    world.chats.finish(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert board.get_run(world.conn, run_id).error == runner_module.STALE
    with pytest.raises(UnsupportedControl):
        world.control.accept(task)


def test_a_later_message_that_was_interrupted_still_counts_as_run(world):
    task, chat_id = result_in_chat(world)
    world.chats.type(chat_id, "Make it red")
    running(world, chat_id, typed=True)
    world.chats.interrupt(chat_id)  # the person stops that turn in Desktop
    wait_for(lambda: not world.chats.busy(chat_id))
    with pytest.raises(UnsupportedControl, match="newer message"):
        world.control.accept(task)


def test_a_result_whose_own_turn_was_interrupted_is_not_accepted(world):
    """The agent handed back, then its turn was stopped before it completed: Hermes cannot show
    the turn's work ended where the result says, so Accept refuses (Retry gets a new one)."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    assert world.control.observe(task)["state"] == "result"
    world.chats.interrupt(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id) and world.control._workers_stopped(task))
    with pytest.raises(UnsupportedControl, match="cannot show"):
        world.control.accept(task)
    assert world.control.observe(task)["state"] == "result"  # the card keeps it


def test_a_check_off_in_reminders_accepts_a_result_the_board_could_not(world):
    """Review round 8: the same result (its turn interrupted after it handed back), but the
    person checked the reminder off in Reminders. That is their own acceptance, as on main: a
    settled result with nothing in flight is accepted with no staleness check."""
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    world.chats.interrupt(chat_id)
    wait_for(lambda: not world.chats.busy(chat_id) and world.control._workers_stopped(task))
    with pytest.raises(UnsupportedControl, match="cannot show"):
        world.control.accept(task)
    assert world.control.accept(task, checked_off=True)
    assert world.control.observe(task)["state"] == "done"


def test_a_result_in_a_deleted_chat_is_not_accepted(world):
    task, chat_id = result_in_chat(world)
    world.chats.delete(chat_id)
    with pytest.raises(UnsupportedControl, match="removed"):
        world.control.accept(task)
    assert world.control.observe(task)["state"] == "result"


def test_a_deleted_chat_stop_verifies_at_once(world):
    """Deleting the chat was the person's own action (ADR 004): its prompts went with it, so
    Hermes shows nothing running or queued in it."""
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.delete(chat_id)
    world.control.stop(task)
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "verified", 10)
    assert world.control._workers_stopped(task)


def test_a_pending_stop_whose_worker_died_is_unverified(world, monkeypatch):
    """A pending mark no worker holds (its process died mid-stop) will never get a verdict."""
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    world.chats.finish(chat_id)
    wait_for(lambda: not board.run_in_flight(world.conn, run_id))
    from reminders_kanban.execution import runner

    runner._note(world.conn, run_id, stop="pending", stop_marked=1.0)
    assert world.control.stop_progress(task) == "unverified"
    runner._note(world.conn, run_id, stop="pending", stop_marked=__import__("time").time())
    assert world.control.stop_progress(task) == "stopping"


def test_a_reply_whose_prompt_a_pause_withdrew_before_it_ran_is_sent_again(world):
    """The answer "Navy" went out in a board prompt queued behind a typed turn. Pause withdrew
    that prompt before it ran, so the agent never saw "Navy": the next attempt sends it again."""
    task, chat_id = asked_and_answered(world)
    world.chats.type(chat_id, "Is it dry?")
    running(world, chat_id, typed=True)
    run_id, _ = start(world, task, run=False)
    board_prompt = world.chats.entries(chat_id, typed=False)[-1]
    assert board_prompt["status"] == "queued"
    assert world.control.pause(task)["worker_stop_verified"]
    assert (board_prompt["status"], board_prompt["outcome"]) == ("terminal", "cancelled")
    assert board.get_run(world.conn, run_id).metadata["submit"]["admission"]  # Hermes had it
    assert world.control.resume(task)
    start(world, task)
    assert world.chats.last(chat_id) == "Navy"


def test_the_legacy_sweep_needs_the_old_runners_exact_schedule(world):
    task = world.control.create("op", "title", "body", assignee="default")
    legacy(world, task, "job1", last_status="ok")
    world.cron.store["daily"] = leftover("daily", schedule="every day at 09:00 until 2036-01-01")
    world.cron.store["later"] = leftover("later", schedule="once at 2036-01-01 09:30")
    world.cron.store["mine"] = leftover("mine")
    runner_module._SWEPT.clear()
    world.runner.reconcile(world.conn)
    assert sorted(world.cron.removed) == ["job1", "mine"]
    assert {"daily", "later"} <= set(world.cron.store)


def test_a_stop_sends_desktops_stop_and_verifies_once_the_chat_is_quiet(world):
    """Parity with Hermes' own Stop (ADR 004): the running turn is interrupted, the queue
    withdrawn, and ``process.stop`` (Desktop's /stop) sent; verified once Hermes acknowledged
    those and shows nothing running or queued. Background processes are not listed or awaited."""
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.type(chat_id, "Also this")
    assert world.control.stop(task)["worker_stop_verified"]
    assert world.chats.stops == [chat_id]
    assert world.chats.statuses(chat_id) == ["terminal/interrupted", "terminal/cancelled"]
    assert board.get_run(world.conn, run_id).metadata["stop"] == "verified"


def test_an_unverified_stop_says_what_hermes_did_not_take(world):
    # The fixture's minute: 0.2 s could run out before the stop reached Hermes at all, and the
    # verdict then rightly says "Hermes was not asked".
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    world.chats.down = True
    world.control.stop(task)
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "unverified")
    assert board.get_run(world.conn, run_id).metadata["stop_left"] == [
        stop_module.UNREAD, "Hermes did not answer."]
    assert world.control.stop_progress(task) == "unverified"


def test_stop_progress_reads_stopping_until_hermes_verifies(world, monkeypatch):
    """A stop still waiting on Hermes is ``stopping`` (the card keeps Working); it is never
    reported stopped before the verdict."""
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 30)
    world.chats.submit = "late"  # the board's prompt has not shown in Hermes' store yet
    task = world.control.create("op", "title", "body", assignee="default")
    run_id, chat_id = start(world, task)
    receipt = world.control.stop(task)
    assert not receipt["worker_stop_verified"] and receipt["state"] == "stopped"
    assert world.control.stop_progress(task) == "stopping"
    world.chats.commit_late()
    wait_for(lambda: board.get_run(world.conn, run_id).metadata["stop"] == "verified", 15)
    assert world.control.stop_progress(task) is None


def test_a_chat_woken_after_a_verified_stop_cannot_hand_back(world):
    """Like any Hermes chat, a background process's completion notice can wake the chat after
    the stop verified (Stop parity, ADR 004). That turn is new work in the chat: its handback is
    refused and the card stays stopped."""
    task = world.control.create("op", "title", "body", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert world.control.stop(task)["worker_stop_verified"]
    world.chats.type(chat_id, "[wake] Background process exited.")
    running(world, chat_id, typed=True)
    assert not hand(world, tools.FINISH, chat_id, "Done after all")["ok"]
    assert world.control.observe(task)["state"] == "stopped"


def test_accept_reads_the_chat_last_right_before_it_commits(world, monkeypatch):
    """Stale Accept (review round 7): a message admitted while Accept still checked Hermes must
    make it refuse. So the prompt ledger is the last Hermes read before the commit; a message
    admitted after the commit is a new message after Accept."""
    task, chat_id = result_in_chat(world)
    calls, real_complete = [], board.complete_task
    for name in ("prompts", "busy", "live_work", "_background", "_listed", "exists",
                 "account", "_find", "_admission"):
        real = getattr(world.chats, name, None)
        if real is None:
            continue

        def spy(*args, _name=name, _real=real, **kwargs):
            calls.append(_name)
            if _name != "prompts":  # any other Hermes call: a message lands meanwhile
                world.chats.type(chat_id, "One more thing")
            return _real(*args, **kwargs)

        monkeypatch.setattr(world.chats, name, spy)

    def complete(conn, task_id, *args, **kwargs):
        calls.append("commit")
        return real_complete(conn, task_id, *args, **kwargs)

    monkeypatch.setattr(board, "complete_task", complete)
    assert world.control.accept(task)
    assert calls[-2:] == ["prompts", "commit"]
    assert not [e for e in world.chats.entries(chat_id, typed=True) if e["status"] == "queued"]
