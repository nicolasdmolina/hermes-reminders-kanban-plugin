"""Messages the person sends into a task's chat from its popup (task chat parity, ticket 01).

A popup message is a message typed in the chat (ADR 004): one ordinary prompt from the person,
sent under the board's lock and queued behind the running turn. Stop withdraws it and counts it;
Remove takes back one still waiting, and Steer (ticket 02) moves one into the running turn."""

import itertools
import threading
import time

import pytest
import test_execution
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import hand, result_in_chat, running, settle, start, wait_for

from reminders_kanban.api import chat_messages, task_chat
from reminders_kanban.execution import board, runner, tools, typed
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import stop as stop_module
from reminders_kanban.execution.admission import Admission
from reminders_kanban.links import Links
from reminders_kanban.runtime import board_for

world = test_execution.world  # the same store, runner and stand-in for Hermes

KEY, OTHER = "key-0001", "key-0002"
KEYS = itertools.count(1)


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def working(world):
    """A task whose board turn runs in its chat."""
    task = world.control.create(f"op-{next(KEYS)}", "title", "Paint it", assignee="default")
    run_id, chat_id = start(world, task)
    running(world, chat_id)
    return task, run_id, chat_id


def popup(world, chat_id):
    return [e for e in world.chats.entries(chat_id)
            if e["request_id"].startswith(typed.PREFIX)]


def refused(reason):
    class Check:
        def __enter__(self):
            return self

        def __exit__(self, kind, error, trace):
            assert kind is typed.Refused, f"not refused ({kind})"
            assert error.reason == reason
            return True

    return Check()


def turn_of(chats, chat_id):
    """The turn running in the chat, as a row offered Steer names it."""
    head = next(e for e in chats.entries(chat_id) if e["status"] == "started")
    return f"{head['admission_id']}:{head['generation']}"


def bare(message):
    """A row without the turn it was offered Steer under (``row`` names one only with Steer)."""
    return {name: value for name, value in message.items() if name != "turn"}


def offered(world, chat_id, message):
    """A waiting message as the chat read lists it while a turn runs: Steer, under that turn."""
    return {**message, "can": ["edit", "steer", "remove"], "turn": turn_of(world.chats, chat_id)}


def shown(chats, message_id):
    """The turn the popup lists this message's Steer under now, or None when it offers none."""
    for chat_id in chats.chats:
        try:
            rows = typed.waiting(chats.prompts(chat_id), set())
        except chat_module.ChatUnavailable:
            continue
        for row in rows:
            if row["id"] == message_id:
                return row.get("turn")
    return None


def steer(admission, task, message_id, key=None):
    """One press of Steer on the row as listed now. Every press carries its own key; a replay
    carries the same one."""
    return typed.steer(admission, task, message_id, key=key or f"press-{next(KEYS):04d}",
                       turn=shown(admission.runner.chats, message_id))


def says(world, run_id):
    return board.get_run(world.conn, run_id).metadata.get("says", [])


# -- Send ------------------------------------------------------------------------------------


def test_a_message_sent_while_hermes_works_queues_one_ordinary_prompt_under_the_lock(
        world, admission):
    task, run_id, chat_id = working(world)
    sent = []
    with admission.serialized():
        thread = threading.Thread(target=lambda: sent.append(
            typed.send(admission, task, key=KEY, text="Also add the totals")))
        thread.start()
        time.sleep(0.2)
        assert world.chats.said == []  # it waits for the board's lock
    thread.join(5)
    [message] = sent
    [entry] = popup(world, chat_id)
    # Answered as the chat read lists it: Steer, under the turn running now (Steer from the box).
    assert message == offered(world, chat_id, {
        "id": entry["admission_id"], "key": KEY, "text": "Also add the totals", "state": "queued"})
    assert queue(world, task, chat_id) == [message]
    assert entry["status"] == "queued" and chat_module.person(entry)
    # On record before Hermes got it, and never a board prompt (it is the person's message).
    [record] = says(world, run_id)
    assert record["request"] == typed.PREFIX + KEY and record["admission"] == entry["admission_id"]
    assert record["segment"] == chat_id
    assert typed.PREFIX + KEY not in runner.board_requests(world.conn, task)
    assert runner.unaccounted(world.conn, task) == []


def test_a_sent_message_is_answered_with_the_steer_a_chat_read_offers(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    # Steer from the box: the press sends back the answer's own turn, with no chat read between.
    assert typed.steer(admission, task, message["id"], key="press-from-box",
                       turn=message["turn"])["state"] == "steering"
    # A retry Hermes already has is answered the same way.
    second = typed.send(admission, task, key=OTHER, text="Two coats")
    assert typed.send(admission, task, key=OTHER, text="Two coats") == second
    assert second == queue(world, task, chat_id)[-1] and "steer" in second["can"]


def test_steer_from_the_box_after_compression_goes_into_the_turn_the_read_shows(
        world, admission):
    """Compression starts a new segment of the chat, but Hermes keeps every admission on the
    chat's own session (its test_session_mutation_compress): the read opens the newest segment
    and still names the turn running in the chat, so Steer from the box goes into it."""
    task, _, chat_id = working(world)
    world.chats.compress(chat_id, "local-segment-2")
    link = Links(world.home).bind("r", "o-box", board_for(world.home), task, "default")
    message = typed.send(admission, task, key=KEY, text="Use red")
    read = task_chat.read_chat(world.home, *link, chats=world.chats)["chat"]
    assert read["session"] == "local-segment-2"  # Open in Hermes opens the newest segment
    assert read["running"] and read["turn"] == turn_of(world.chats, chat_id)
    assert typed.steer(admission, task, message["id"], key="press-from-box",
                       turn=read["turn"])["state"] == "steering"


def test_the_same_key_twice_is_one_message_and_other_words_under_it_are_refused(
        world, admission):
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    assert typed.send(admission, task, key=KEY, text="Use red") == first
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")
    assert len(popup(world, chat_id)) == 1 and len(world.chats.said) == 1


@pytest.mark.parametrize(("key", "text"), [
    ("short", "Hi"), ("bad key!", "Hi"), ("k" * 65, "Hi"), (None, "Hi"), (12345678, "Hi"),
    (KEY, "   "), (KEY, ""), (KEY, None), (KEY, "x" * 4001)])
def test_a_malformed_key_or_text_is_refused_before_anything_is_read(admission, key, text):
    with refused("invalid"):
        typed.send(admission, "missing", key=key, text=text)


def test_a_message_of_exactly_the_limit_is_sent(world, admission):
    task, _, chat_id = working(world)
    assert typed.send(admission, task, key=KEY, text="x" * 4000)["state"] == "queued"


def test_a_stopped_paused_or_finished_task_or_one_that_is_not_there_is_refused(world, admission):
    with refused("closed"):
        typed.send(admission, "missing", key=KEY, text="Hi")

    stopped, _, chat_id = working(world)
    assert world.control.stop(stopped)["worker_stop_verified"]
    with refused("closed"):
        typed.send(admission, stopped, key=KEY, text="Hi")

    paused, _, _ = working(world)
    assert world.control.pause(paused)["worker_stop_verified"]
    with refused("closed"):
        typed.send(admission, paused, key=KEY, text="Hi")

    done, _ = result_in_chat(world)
    assert world.control.accept(done)
    with refused("closed"):
        typed.send(admission, done, key=KEY, text="Hi")
    assert world.chats.said == []


def test_a_task_whose_stop_is_still_open_is_refused(world, admission, monkeypatch):
    """Stop parks the task and records its request under the board's lock before its worker
    first reads the queue: a send that takes the lock after it is refused."""
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 30)
    task, run_id, _ = working(world)
    world.chats.down = True  # the stop cannot finish
    assert not world.control.stop(task)["worker_stop_verified"]
    assert world.control.stop_progress(task) == "stopping"
    with refused("closed"):
        typed.send(admission, task, key=KEY, text="Hi")
    assert world.chats.said == []
    world.chats.down = False  # let the stop end


def test_a_message_sent_just_after_a_handback_is_a_reply_the_board_follows(world, admission):
    task, chat_id = result_in_chat(world)
    typed.send(admission, task, key=KEY, text="Make it red")
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "active"


def test_a_deleted_chat_or_hermes_down_refuses_and_sends_nothing(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.down = True
    with refused("unavailable"):
        typed.send(admission, task, key=KEY, text="Hi")
    world.chats.down = False
    world.chats.delete(chat_id)
    with refused("gone"):
        typed.send(admission, task, key=OTHER, text="Hi")
    assert says(world, run_id) == []


def test_a_send_hermes_refused_is_not_waited_on_by_a_stop(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.submit = "refuse"
    with refused("full"):
        typed.send(admission, task, key=KEY, text="Hi")
    assert says(world, run_id)[0]["refused"]
    assert runner.unaccounted(world.conn, task) == []
    world.chats.submit = "ok"
    assert world.control.stop(task)["worker_stop_verified"]


# -- A lost answer and a retry (review additions 1 and 2) -------------------------------------


@pytest.mark.parametrize("origin", [stop_module.USER, stop_module.AUTOMATIC])
def test_a_send_whose_answer_was_lost_is_withdrawn_before_the_stop_counts(
        world, admission, monkeypatch, origin):
    """Hermes got the message but its answer was lost, and it commits only after the stop's
    first look at the chat. The stop must not count until that message is seen and withdrawn.
    An automatic stop spares only what the person typed after it: this was sent before."""
    monkeypatch.setattr(chat_module, "STOP_LIMIT", 30)
    task, run_id, chat_id = working(world)
    world.chats.submit = "late"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    assert popup(world, chat_id) == []
    assert [s["request"] for s in runner.unaccounted(world.conn, task)] == [typed.PREFIX + KEY]
    stopped = world.control.stop(task, origin=origin)
    assert not stopped["worker_stop_verified"]  # the chat looks quiet, but that proves nothing
    world.chats.commit_late()
    wait_for(lambda: world.control._workers_stopped(task), seconds=chat_module.STOP_LIMIT)
    [entry] = popup(world, chat_id)
    assert (entry["status"], entry["outcome"]) in (("terminal", "cancelled"),
                                                   ("terminal", "interrupted"))
    assert board.get_run(world.conn, run_id).metadata["stop"] == "verified"


def test_a_refused_retry_leaves_the_lost_first_send_for_the_stop_to_wait_on(world, admission):
    """The first send went out without an answer; Hermes refuses the retry. The first may still
    land, so a stop keeps waiting for it."""
    task, run_id, chat_id = working(world)
    world.chats.submit = "late"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.submit = "refuse"
    with refused("unconfirmed"):  # never "Not sent": the first try may still land
        typed.send(admission, task, key=KEY, text="Use red")
    assert [s["request"] for s in runner.unaccounted(world.conn, task)] == [typed.PREFIX + KEY]
    assert not world.control.stop(task)["worker_stop_verified"]


def test_a_refused_retry_after_hermes_restarted_does_not_reopen_the_first_send(world, admission):
    """The first send never landed and Hermes restarted, so it never can. A retry Hermes refuses
    lands nothing either: the stop still verifies."""
    task, run_id, chat_id = working(world)
    world.chats.submit = "never"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    first = says(world, run_id)[0]
    world.chats.restart()
    world.chats.submit = "refuse"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    assert says(world, run_id) == [first]  # the first try's own epoch, not the retry's
    world.chats.submit = "ok"
    assert world.control.stop(task)["worker_stop_verified"]


def test_a_retry_after_the_task_stopped_answers_the_message_hermes_had(world, admission):
    """The answer to a send was lost, then the task was stopped (the stop withdrew it). A Retry
    from a popup that still showed Working answers that message, not a refusal."""
    task, run_id, chat_id = working(world)
    world.chats.submit = "lost"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.submit = "ok"
    assert world.control.stop(task)["worker_stop_verified"]
    again = typed.send(admission, task, key=KEY, text="Use red")
    assert again["key"] == KEY and again["state"] == "ended" and again["can"] == []
    assert len(world.chats.said) == 1
    with refused("closed"):  # a new message is still refused
        typed.send(admission, task, key=OTHER, text="Use green")


def test_a_retry_after_a_lost_answer_answers_the_message_hermes_already_has(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.submit = "lost"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.compress(chat_id, "local-segment-2")  # found across the chat's own lineage
    world.chats.submit = "ok"
    again = typed.send(admission, task, key=KEY, text="Use red")
    [entry] = popup(world, chat_id)
    assert again["id"] == entry["admission_id"] and again["state"] == "queued"
    assert len(world.chats.said) == 1  # answered from Hermes' store: never sent twice
    assert says(world, run_id)[0]["admission"] == entry["admission_id"]
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")


def test_a_retry_never_sends_when_hermes_attaches_another_id_than_the_first_try(
        world, admission):
    task, run_id, chat_id = working(world)
    world.chats.submit = "never"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.compress(chat_id, "local-segment-2")
    world.chats.resumes[chat_id] = "local-segment-2"  # Hermes now answers another id
    world.chats.submit = "ok"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    assert popup(world, chat_id) == []
    assert [s[3] for s in world.chats.said] == [None, chat_id]  # attached, but nothing went in
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")


def test_a_message_sent_after_compression_goes_in_under_the_id_hermes_answers(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.compress(chat_id, "local-segment-2")  # Hermes still answers the owner
    sent = typed.send(admission, task, key=KEY, text="Use red")
    [entry] = popup(world, chat_id)
    assert sent["id"] == entry["admission_id"] and sent["state"] == "queued"
    assert says(world, run_id)[0]["segment"] == chat_id


def test_a_retry_into_the_same_segment_sends_again_and_hermes_keeps_one(world, admission):
    task, run_id, chat_id = working(world)
    world.chats.submit = "late"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.submit = "ok"
    again = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.commit_late()  # the first one commits after: Hermes keeps one per request id
    [entry] = popup(world, chat_id)
    assert again["id"] == entry["admission_id"]
    assert [s[3] for s in world.chats.said] == [None, chat_id]  # only into the same segment


def test_a_retry_after_a_restart_waits_on_the_newer_owner(world, admission):
    """The first try went to an owner that restarted: it can never land. The retry's own owner
    is the one a stop must wait on."""
    task, run_id, chat_id = working(world)
    world.chats.submit = "never"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    world.chats.restart()
    world.chats.submit = "never"
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    assert [s["epoch"] for s in runner.unaccounted(world.conn, task)] == [world.chats.epoch]
    assert world.chats.account(chat_id, runner.unaccounted(world.conn, task))


# -- Remove ----------------------------------------------------------------------------------


def test_remove_takes_back_a_waiting_message_the_person_sent(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    desktop = world.chats.type(chat_id, "Or green")  # typed in Desktop: theirs too
    typed.withdraw(admission, task, message["id"])
    typed.withdraw(admission, task, desktop["admission_id"])
    assert world.chats.statuses(chat_id)[-2:] == ["terminal/cancelled", "terminal/cancelled"]
    assert world.chats.withdrew == [message["id"], desktop["admission_id"]]


def test_remove_refuses_a_board_prompt_a_started_message_and_another_chats(world, admission):
    task, chat_id = result_in_chat(world)
    started = world.chats.type(chat_id, "Is it dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    start(world, task, run=False)
    board_prompt = world.chats.entries(chat_id, typed=False)[-1]
    notice = world.chats.notify(chat_id)
    assert board_prompt["status"] == "queued"
    with refused("not_yours"):
        typed.withdraw(admission, task, board_prompt["admission_id"])
    with refused("not_yours"):
        typed.withdraw(admission, task, notice["admission_id"])
    with refused("gone"):
        typed.withdraw(admission, task, started["admission_id"])
    with refused("gone"):
        typed.withdraw(admission, task, "adm-unknown")
    other = world.chats.branch(chat_id)
    elsewhere = world.chats.type(other, "Not this task")
    with refused("gone"):
        typed.withdraw(admission, task, elsewhere["admission_id"])
    assert world.chats.withdrew == []
    assert board_prompt["status"] == "queued" and elsewhere["status"] in chat_module.LIVE


def test_remove_on_a_stopped_task_is_refused(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    assert world.control.stop(task)["worker_stop_verified"]
    with refused("closed"):
        typed.withdraw(admission, task, message["id"])


# -- Steer (ticket 02) -------------------------------------------------------------------------


def queue(world, task, chat_id):
    """What the chat route lists above the popup's box."""
    return typed.waiting(world.chats.prompts(chat_id), runner.board_requests(world.conn, task))


def test_steer_moves_a_waiting_message_into_the_running_turn_under_the_lock(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    desktop = world.chats.type(chat_id, "Two coats")  # typed in Desktop: theirs too
    assert [row["can"] for row in queue(world, task, chat_id)] == [["edit", "steer", "remove"]] * 2
    done = []
    with admission.serialized():
        thread = threading.Thread(target=lambda: done.append(
            steer(admission, task, message["id"])))
        thread.start()
        time.sleep(0.2)
        assert world.chats.steers == []  # it waits for the board's lock
    thread.join(5)
    assert done == [{"id": message["id"], "key": KEY, "text": "Use red", "state": "steering",
                     "can": []}]
    assert world.chats.steers == [message["id"]]
    assert popup(world, chat_id)[0]["outcome"] == chat_module.STEERING
    # While Hermes takes it, the row is listed as such, with nothing to do on it.
    assert queue(world, task, chat_id) == [
        done[0],
        {"id": desktop["admission_id"], "key": None, "text": "Two coats", "state": "queued",
         "can": ["edit", "steer", "remove"], "turn": turn_of(world.chats, chat_id)}]
    assert steer(admission, task, desktop["admission_id"])["state"] == "steering"


def test_steer_is_only_for_a_waiting_message_a_person_sent_in_this_chat(world, admission):
    task, chat_id = result_in_chat(world)
    started = world.chats.type(chat_id, "Is it dry?")
    running(world, chat_id, typed=True)
    assert world.control.request_changes(task, "changes", "Use red")
    start(world, task, run=False)
    board_prompt = world.chats.entries(chat_id, typed=False)[-1]
    notice = world.chats.notify(chat_id)
    removed = world.chats.type(chat_id, "Never mind")
    world.chats.take_back(removed)
    assert [row["can"] for row in queue(world, task, chat_id)] == []  # nothing here is steerable
    with refused("not_yours"):
        steer(admission, task, board_prompt["admission_id"])
    with refused("not_yours"):
        steer(admission, task, notice["admission_id"])
    with refused("started"):
        steer(admission, task, started["admission_id"])
    with refused("gone"):
        steer(admission, task, removed["admission_id"])
    with refused("gone"):
        steer(admission, task, "adm-unknown")
    with refused("gone"):
        steer(admission, task, None)
    elsewhere = world.chats.type(world.chats.branch(chat_id), "Not this task")
    with refused("gone"):
        steer(admission, task, elsewhere["admission_id"])
    assert world.chats.steers == []
    assert board_prompt["status"] == "queued" and elsewhere["status"] in chat_module.LIVE


@pytest.mark.parametrize(("hermes", "reason"), [
    ("admission_started", "started"), ("unsupported_control", "unsupported"),
    ("session_idle", "idle"), ("steer_unavailable field=admission_id", "not_now")])
def test_a_steer_hermes_refuses_leaves_the_message_waiting_and_says_why(
        world, admission, hermes, reason):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = hermes
    with refused(reason):
        steer(admission, task, message["id"])
    assert world.chats.steers == [message["id"]]
    assert queue(world, task, chat_id) == [offered(world, chat_id, message)]


@pytest.mark.parametrize("opens", ["before", "during"])
def test_a_steer_into_a_turn_waiting_on_the_person_sends_nothing_and_the_message_waits(
        world, admission, monkeypatch, opens):
    """Hermes takes a steer whatever the turn waits on, and would hand the message to a turn
    held on an approval or a question (S5). Desktop queues typed words then. So nothing is sent
    while the turn waits, read from the attach or right before the steer would go out after the
    last look at the turn (``during``); the message keeps its place, and the same press again
    says so and never sends."""
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    look = typed._still
    if opens == "before":
        world.chats.asking = True
    else:
        def still(conn, task_id):
            world.chats.asking = True  # an approval opens during the last look
            return look(conn, task_id)

        monkeypatch.setattr(typed, "_still", still)
    with refused("waiting"):
        steer(admission, task, message["id"], key="press-one")
    assert world.chats.steers == []
    assert [e["status"] for e in popup(world, chat_id)] == ["queued"]
    monkeypatch.setattr(typed, "_still", look)
    world.chats.asking = False
    with refused("waiting"):
        steer(admission, task, message["id"], key="press-one")  # the same press: never sent
    assert world.chats.steers == []
    # Once the person answered, a new press goes in.
    assert steer(admission, task, message["id"])["state"] == "steering"
    assert world.chats.steers == [message["id"]]


@pytest.mark.parametrize("committed", [True, False])
def test_an_error_after_the_steer_went_out_is_never_called_a_refusal(world, admission, committed):
    """Hermes answers ``storage_unavailable`` for a failure that may follow the commit, so the
    answer proves nothing. Hermes' own record of the message does: in transfer, it is steering.
    Still waiting, it may yet go in, so it is not confirmed until a later read says."""
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer, world.chats.steer_commits = "storage_unavailable", committed
    if committed:
        assert steer(admission, task, message["id"]) == {
            **bare(message), "state": "steering", "can": []}
    else:
        with refused("unconfirmed"):
            steer(admission, task, message["id"])
        assert queue(world, task, chat_id) == [offered(world, chat_id, message)]
    assert world.chats.steers == [message["id"]]


def test_a_steer_hermes_may_have_done_is_unconfirmed_while_its_record_cannot_be_read(
        world, admission, monkeypatch):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = "lost"
    find, reads = world.chats.find, []

    def once(*args, **kwargs):
        reads.append(kwargs)
        if len(reads) > 1:
            raise chat_module.ChatUnavailable("restarting")
        return find(*args, **kwargs)

    monkeypatch.setattr(world.chats, "find", once)
    with refused("unconfirmed"):
        steer(admission, task, message["id"])
    assert popup(world, chat_id)[0]["outcome"] == chat_module.STEERING


def test_steer_while_hermes_is_down_or_the_chat_is_gone_touches_nothing(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.down = True
    with refused("unavailable"):
        steer(admission, task, message["id"])
    world.chats.down = False
    assert popup(world, chat_id)[0]["status"] == "queued" and world.chats.steers == []
    world.chats.delete(chat_id)
    with refused("gone"):
        steer(admission, task, message["id"])


def test_steer_on_a_stopped_task_is_refused(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    assert world.control.stop(task)["worker_stop_verified"]
    with refused("closed"):
        steer(admission, task, message["id"])
    assert world.chats.steers == []


@pytest.mark.parametrize("lost", ["lost", "unheard"])
def test_a_steer_without_an_answer_is_settled_by_hermes_own_record(world, admission, lost):
    """Hermes may have done it (``lost``) or not (``unheard``). Its record of the message says:
    in transfer, the steer is answered as done; still waiting, it is not confirmed."""
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = lost
    if lost == "lost":
        assert steer(admission, task, message["id"])["state"] == "steering"
    else:
        with refused("unconfirmed"):
            steer(admission, task, message["id"])
    [row] = queue(world, task, chat_id)
    assert (row["state"], row["can"]) == (
        ("steering", []) if lost == "lost" else ("queued", ["edit", "steer", "remove"]))
    assert world.chats.steers == [message["id"]]


def test_a_steer_asked_again_reads_what_became_of_the_first_and_never_sends_another(
        world, admission):
    """Hermes takes a repeat for a message back in its queue as a new steer, into whichever turn
    runs by then. So a transfer already made is only read: steering into the next turn takes a
    press on the row once it is shown waiting again."""
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Two coats")
    second = typed.send(admission, task, key=OTHER, text="Use red")
    world.chats.steer_taken = False  # the turn ends before it reads the words
    assert steer(admission, task, second["id"])["state"] == "steering"
    assert steer(admission, task, second["id"]) == {**bare(second), "state": "steering",
                                                          "can": []}
    assert world.chats.steers == [second["id"]]  # asked again in transfer: nothing was sent
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)  # Hermes put it back, and the first message runs
    assert world.chats.statuses(chat_id) == ["terminal/completed", "started", "queued"]
    assert queue(world, task, chat_id) == [offered(world, chat_id, second)]
    world.chats.steer_taken = True
    assert steer(admission, task, second["id"])["state"] == "steering"  # a fresh press
    assert world.chats.steers == [second["id"]] * 2
    world.chats.finish(chat_id)
    wait_for(lambda: popup(world, chat_id)[1]["outcome"] == "steered")
    # Asked once more after Hermes settled it: still that one steer, nothing new.
    assert steer(admission, task, second["id"])["state"] == "ended"
    assert world.chats.steers == [second["id"]] * 2
    assert first["id"] != second["id"]


def test_a_replayed_steer_never_goes_into_a_turn_that_started_since(world, admission):
    """The press went out and no answer came back; the turn ended without taking it and the next
    message runs. The same request arriving again is that first press, bound to the turn that ran
    then: it only reads what became of it. Hermes would take it as a new steer, into the turn
    running now. A new press is the person's, and goes in."""
    task, _, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Is it dry?")
    target = typed.send(admission, task, key=OTHER, text="Use red")
    world.chats.steer_answer = "unheard"
    with refused("unconfirmed"):
        steer(admission, task, target["id"], key="press-one")
    world.chats.steer_answer = "ok"
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)  # the first message's turn runs now
    with refused("not_now"):
        steer(admission, task, target["id"], key="press-one")
    assert world.chats.steers == [target["id"]]  # the replay sent nothing
    assert queue(world, task, chat_id) == [offered(world, chat_id, target)]
    assert steer(admission, task, target["id"], key="press-two")["state"] == "steering"
    assert world.chats.steers == [target["id"]] * 2


def test_a_stale_popups_steer_on_a_message_desktop_steered_is_on_record_too(world, admission):
    """Sol round 3, T3. The message was steered in Desktop. A popup that still lists it waiting
    sends Steer and is answered ``steering`` from Hermes' record, with nothing sent. That press is
    written down like any other: when the turn ends without reading the message and another
    runs, the same request arriving again is not a new steer into that turn."""
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Is it dry?")
    target = typed.send(admission, task, key=OTHER, text="Use red")
    world.chats.steer_in_desktop(popup(world, chat_id)[1], taken=False)
    head = world.chats.entries(chat_id)[0]
    assert steer(admission, task, target["id"], key="press-one")["state"] == "steering"
    assert world.chats.steers == []  # Hermes already had it in transfer
    assert board.get_run(world.conn, run_id).metadata["steers"] == [
        {"key": "press-one", "message": target["id"],
         "turn": [head["admission_id"], head["generation"]]}]
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)  # put back unread, and the first message runs
    assert popup(world, chat_id)[1]["status"] == "queued"
    with refused("not_now"):
        steer(admission, task, target["id"], key="press-one")
    assert world.chats.steers == []  # the replay sent nothing into the new turn
    assert popup(world, chat_id)[1]["status"] == "queued"


def test_a_replayed_steer_is_unconfirmed_while_its_own_turn_still_runs(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = "unheard"
    for _ in range(2):
        with refused("unconfirmed"):
            steer(admission, task, message["id"], key="press-one")
    assert world.chats.steers == [message["id"]]  # it may still go in: never asked for twice
    world.chats.steer_answer = "lost"  # Hermes did it and the answer was lost
    assert steer(admission, task, message["id"], key="press-two")["state"] == "steering"
    assert steer(admission, task, message["id"], key="press-two") == {
        **bare(message), "state": "steering", "can": []}
    assert world.chats.steers == [message["id"]] * 2


def test_a_replayed_steer_hermes_refused_is_refused_the_same_way(world, admission):
    task, _, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = "steer_unavailable field=admission_id"
    for _ in range(2):
        with refused("not_now"):
            steer(admission, task, message["id"], key="press-one")
    assert world.chats.steers == [message["id"]]


def test_a_steer_needs_its_own_key_and_a_key_names_one_message(world, admission):
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Two coats")
    second = typed.send(admission, task, key=OTHER, text="Use red")
    for key in (None, "", "short", "has space!", 7):
        with refused("invalid"):
            typed.steer(admission, task, first["id"], key=key,
                        turn=turn_of(world.chats, chat_id))
    assert steer(admission, task, first["id"], key="press-one")["state"] == "steering"
    with refused("conflict"):
        steer(admission, task, second["id"], key="press-one")
    assert world.chats.steers == [first["id"]]


def test_a_steer_names_the_turn_its_row_was_shown_under_and_is_refused_once_that_ended(
        world, admission):
    """Sol round 3, T14. Hermes cannot be told which turn a steer is for, so the row says which
    turn it was offered under and the press carries that back. A press without it, or from a
    popup still showing a turn that ended, is refused before anything is sent, and answers the
    row as it is now."""
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Is it dry?")
    target = typed.send(admission, task, key=OTHER, text="Use red")
    stale = offered(world, chat_id, target)
    assert queue(world, task, chat_id)[1] == stale
    with pytest.raises(typed.Refused) as said:
        typed.steer(admission, task, target["id"], key="press-zero", turn=None)
    assert (said.value.reason, said.value.message) == ("not_now", stale)
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)  # the first message's turn runs now
    fresh = offered(world, chat_id, target)
    assert fresh["turn"] != stale["turn"]
    with pytest.raises(typed.Refused) as said:
        typed.steer(admission, task, target["id"], key="press-one", turn=stale["turn"])
    assert (said.value.reason, said.value.message) == ("not_now", fresh)
    assert world.chats.steers == []  # nothing reached Hermes
    assert "steers" not in board.get_run(world.conn, run_id).metadata
    assert typed.steer(admission, task, target["id"], key="press-two",
                       turn=fresh["turn"])["state"] == "steering"
    assert world.chats.steers == [target["id"]]


def test_a_steer_is_not_sent_when_no_turn_runs_at_the_read(world, admission):
    """Sol round 3, T14. Between two turns Hermes shows nothing running. A stale popup's Steer
    sent then would land in whichever turn starts while the call attaches, so it is refused
    without being sent."""
    task, _, chat_id = working(world)
    target = typed.send(admission, task, key=KEY, text="Use red")
    stale = offered(world, chat_id, target)["turn"]
    world.chats.chats[chat_id]["hold"] = True  # the next turn is not claimed yet
    world.chats.finish(chat_id)
    wait_for(lambda: "started" not in world.chats.statuses(chat_id))
    with pytest.raises(typed.Refused) as said:
        typed.steer(admission, task, target["id"], key="press-one", turn=stale)
    assert said.value.reason == "idle"
    assert said.value.message == {**bare(target), "can": ["edit", "remove"]}
    assert world.chats.steers == []
    world.chats.chats[chat_id]["hold"] = False


def test_a_turn_that_starts_while_the_steer_attaches_is_never_steered_into(world, admission):
    """Sol round 3, T14. The turn the row was shown under still ran when the press was read, then
    ended while the call attached, and the next message started. The turn is compared again
    right before the steer goes out: it changed, so nothing is sent."""
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Is it dry?")
    target = typed.send(admission, task, key=OTHER, text="Use red")
    stale = offered(world, chat_id, target)["turn"]

    def attach():
        world.chats.finish(chat_id)
        wait_for(lambda: turn_of_or_none(world.chats, chat_id) not in (None, stale))

    world.chats.on_attach = attach
    with pytest.raises(typed.Refused) as said:
        typed.steer(admission, task, target["id"], key="press-one", turn=stale)
    world.chats.on_attach = None
    fresh = offered(world, chat_id, target)
    assert (said.value.reason, said.value.message) == ("not_now", fresh)
    assert world.chats.steers == [] and popup(world, chat_id)[1]["status"] == "queued"
    # The press is on record as refused: the same request again is never sent either.
    assert board.get_run(world.conn, run_id).metadata["steers"][0]["refused"] == "not_now"
    with refused("not_now"):
        typed.steer(admission, task, target["id"], key="press-one", turn=fresh["turn"])
    assert world.chats.steers == []


def test_a_turn_that_starts_during_hermes_live_read_is_never_steered_into(world, admission):
    """S5, round 4. The turn shown runs with another message queued ahead of the one steered.
    The last look at the turn passes, then Hermes' live read (whether the turn waits on the
    person) takes time: the turn ends and the message ahead starts the next turn meanwhile. The
    turn is looked at once more after that read, so nothing goes into the next turn."""
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Is it dry?")
    target = typed.send(admission, task, key=OTHER, text="Use red")
    stale = offered(world, chat_id, target)["turn"]

    def live_read():
        world.chats.finish(chat_id)
        wait_for(lambda: turn_of_or_none(world.chats, chat_id) not in (None, stale))

    world.chats.on_live_read = live_read
    with pytest.raises(typed.Refused) as said:
        typed.steer(admission, task, target["id"], key="press-one", turn=stale)
    world.chats.on_live_read = None
    fresh = offered(world, chat_id, target)
    assert fresh["turn"] != stale
    assert (said.value.reason, said.value.message) == ("not_now", fresh)
    assert world.chats.steers == [] and popup(world, chat_id)[1]["status"] == "queued"
    assert board.get_run(world.conn, run_id).metadata["steers"][0]["refused"] == "not_now"
    with refused("not_now"):
        typed.steer(admission, task, target["id"], key="press-one", turn=fresh["turn"])
    assert world.chats.steers == []


def turn_of_or_none(chats, chat_id):
    try:
        return turn_of(chats, chat_id)
    except StopIteration:
        return None


def test_a_steer_the_turn_never_took_waits_in_its_old_place_again(world, admission):
    task, _, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    second = typed.send(admission, task, key=OTHER, text="Two coats")
    world.chats.steer_taken = False  # the turn ends before it reads the words
    assert steer(admission, task, second["id"])["state"] == "steering"
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)  # the first message runs; the steered one waits again
    assert queue(world, task, chat_id) == [offered(world, chat_id, second)]
    assert first["id"] not in [row["id"] for row in queue(world, task, chat_id)]


def test_remove_on_a_message_being_steered_says_so_and_leaves_it_to_come_back(world, admission):
    """A window that still lists it waiting presses Remove. Hermes will not cancel a transfer,
    and the message may yet come back to the queue, so it is neither gone nor recorded removed."""
    task, _, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Two coats")
    second = typed.send(admission, task, key=OTHER, text="Use red")
    world.chats.steer_taken = False  # the turn ends before it reads the words
    steer(admission, task, second["id"])
    with refused("steering"):
        typed.withdraw(admission, task, second["id"])
    assert world.chats.withdrew == [] and runner.removed(world.conn, task) == set()
    world.chats.finish(chat_id)
    running(world, chat_id, typed=True)
    assert queue(world, task, chat_id) == [offered(world, chat_id, second)]
    typed.withdraw(admission, task, second["id"])  # waiting again: Remove takes it back
    assert queue(world, task, chat_id) == [] and world.chats.withdrew == [second["id"]]


def test_a_result_handed_back_after_a_steer_is_held_and_retry_gets_one_that_is_accepted(
        world, admission):
    """ADR 004: Hermes cannot show the agent read the steered message before it handed back, so
    the card holds the result, Accept refuses it saying so, and Retry asks the same chat for a
    result that covers it. That one is accepted."""
    from reminders_kanban.execution import STEERED_RESULT, AcceptRefused

    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    steer(admission, task, message["id"])
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)
    seen = world.control.observe(task)
    assert seen["state"] == "result" and seen["runs"][-1]["metadata"]["steered"] is True
    assert queue(world, task, chat_id) == []
    with pytest.raises(AcceptRefused) as refused:
        world.control.accept(task, result=run_id)
    assert str(refused.value) == STEERED_RESULT
    assert world.control.retry_result(task)
    start(world, task)
    assert world.chats.last(chat_id) == runner.STEERED_RETRY
    assert board.get_task(world.conn, task).session_id == chat_id
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    settle(world, task)
    assert world.control.observe(task)["state"] == "result"
    assert world.control.accept(task)


def unread_steer(world, admission):
    """A working task with a message being steered that the turn has not read, and one waiting."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    typed.send(admission, task, key=OTHER, text="Two coats")
    world.chats.steer_taken = False
    steer(admission, task, message["id"])
    return task, run_id, chat_id


def test_stop_while_a_steer_is_in_flight_takes_back_one_hermes_never_read(world, admission):
    """The transfer is committed but the turn has not read the words. The stop interrupts the
    turn, Hermes puts the message back in its queue place, and the stop withdraws it there: it
    never ran, so it is counted with the queue."""
    task, run_id, chat_id = unread_steer(world, admission)
    world.chats.returned = "waits"  # still queued when the stop looks again
    assert world.control.stop(task)["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == [
        "terminal/interrupted", "terminal/cancelled", "terminal/cancelled"]
    assert not world.chats.busy(chat_id)
    metadata = board.get_run(world.conn, run_id).metadata
    assert metadata["stop_cancelled"] == 2 and "stop_started" not in metadata


def test_stop_ends_the_turn_hermes_started_for_an_unread_steer_and_says_so(world, admission):
    """Hermes cannot cancel a steer in transfer, and starts the message it puts back as soon as
    the interrupted turn ends. The stop goes back for it at once, without waiting out its round,
    and interrupts that turn too. It started, so the stop says so and never counts it as
    withdrawn; it never finished, so the board stays stopped."""
    task, run_id, chat_id = unread_steer(world, admission)
    world.chats.returned = "starts"
    began = time.monotonic()
    assert world.control.stop(task)["worker_stop_verified"]
    assert time.monotonic() - began < chat_module.STOP_LIMIT / chat_module.STOP_PASSES / 2
    assert world.chats.statuses(chat_id) == [
        "terminal/interrupted", "terminal/interrupted", "terminal/cancelled"]
    assert not world.chats.busy(chat_id)
    metadata = board.get_run(world.conn, run_id).metadata
    assert (metadata["stop"], metadata["stop_cancelled"], metadata["stop_started"]) == (
        "verified", 1, 1)
    world.runner.reconcile(world.conn)
    assert world.control.observe(task)["state"] == "stopped"
    assert world.chats.statuses(chat_id)[1] == "terminal/interrupted"  # nothing started it again


def test_stop_is_never_verified_when_an_unread_steer_ran_to_its_end_after_the_press(
        world, admission):
    """Sol round 2, T1. The stop interrupts the turn, Hermes puts the unread message back in the
    queue, starts it, and it finishes before the stop looks again. A message sent before the
    press ran after it, so the chat going quiet proves nothing: the stop is unverified and says
    which message ran, never Stopped. Pressing Stop again finds nothing left and verifies."""
    task, run_id, chat_id = unread_steer(world, admission)
    world.chats.returned = "runs"
    message = world.chats.entries(chat_id, typed=True)[0]["admission_id"]
    assert not world.control.stop(task)["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == [
        "terminal/interrupted", "terminal/completed", "terminal/cancelled"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert (metadata["stop"], metadata["stop_cancelled"], metadata["stop_started"]) == (
        "unverified", 1, 1)
    assert metadata["stop_left"] == [
        f"Hermes ran prompt {message} to its end before the stop could take it back"]
    world.runner.reconcile(world.conn)
    # What the board reads before it may say Stopped: the card says Needs you, with Stop.
    assert world.control.stop_progress(task) == "unverified"
    assert world.control.stop(task)["worker_stop_verified"]  # a new press: nothing is left
    assert world.chats.statuses(chat_id)[1] == "terminal/completed"  # nothing started it again


def test_stop_is_not_verified_when_hermes_could_not_be_read_at_the_press(
        world, admission, monkeypatch):
    """Sol round 4, T15. The same race, but the read at the press fails once. A failed read is
    not an empty chat: with nothing to check against, the stop is unverified whatever its rounds
    find, and it names the typed message that ran to its end and that no attempt accounts for."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_taken = False
    steer(admission, task, message["id"])
    entry = world.chats.entries(chat_id, typed=True)[0]
    busy, failed = world.chats.busy, []

    def unread(session_id):
        if not failed:
            failed.append(True)
            raise chat_module.ChatUnavailable("restarting")
        return busy(session_id)

    clear, raced = world.chats.clear, []

    def late(*args, **kwargs):
        if not raced:
            raced.append(True)
            entry["release"].set()
            world.chats.finish(chat_id)
            wait_for(lambda: entry["status"] == "terminal" and entry["outcome"] == "completed")
        return clear(*args, **kwargs)

    monkeypatch.setattr(world.chats, "busy", unread)
    monkeypatch.setattr(world.chats, "clear", late)
    assert not world.control.stop(task)["worker_stop_verified"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert failed and raced and "shown" not in metadata["stop_request"]
    assert metadata["stop"] == "unverified"
    assert metadata["stop_left"] == [
        "Hermes could not be read when the stop was asked for",
        f"Hermes ran prompt {entry['admission_id']} to its end, and the stop cannot show that "
        "was before it was asked for"]
    assert metadata["stop_started"] == 1
    assert metadata["stop_started_said"] == [
        {"admission": entry["admission_id"], "text": "Use red"}]
    assert world.control.stop_progress(task) == "unverified"


@pytest.mark.parametrize("read_at_the_press", [False, True])
def test_stop_names_the_message_from_the_one_read_that_saw_it_ended(
        world, admission, monkeypatch, read_at_the_press):
    """Sol round 5, T21. An unread steer runs to its end before the stop's first round. One read
    of Hermes' store sees that, and every read after it fails. The verdict stands on the read
    that succeeded: it names the message with its words as well as its id, whether or not
    Hermes could be read at the press."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_taken = False
    steer(admission, task, message["id"])
    entry = world.chats.entries(chat_id, typed=True)[0]
    busy, clear, prompts = world.chats.busy, world.chats.clear, world.chats.prompts
    failed, raced, saw, looking = [], [], [], threading.local()

    def unread(session_id):
        if not read_at_the_press and not failed:
            failed.append(True)
            raise chat_module.ChatUnavailable("restarting")
        looking.busy = True  # what is waiting or running: never shows a message that ended
        try:
            return busy(session_id)
        finally:
            looking.busy = False

    def late(*args, **kwargs):
        if not raced:
            raced.append(True)
            entry["release"].set()
            world.chats.finish(chat_id)
            wait_for(lambda: entry["status"] == "terminal" and entry["outcome"] == "completed")
        return clear(*args, **kwargs)

    def once(session_id, pending_only=False):
        if pending_only or getattr(looking, "busy", False):
            return prompts(session_id, pending_only)
        if saw:  # a full read already saw the message ended: Hermes is gone again
            raise chat_module.ChatUnavailable("restarting")
        rows = prompts(session_id)
        if any(row["admission_id"] == entry["admission_id"]
               and chat_module.fate(row) == "completed" for row in rows):
            saw.append(True)
        return rows

    monkeypatch.setattr(world.chats, "busy", unread)
    monkeypatch.setattr(world.chats, "clear", late)
    monkeypatch.setattr(world.chats, "prompts", once)
    assert not world.control.stop(task)["worker_stop_verified"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert raced and saw and ("shown" in metadata["stop_request"]) == read_at_the_press
    assert metadata["stop"] == "unverified"
    assert any(f"Hermes ran prompt {entry['admission_id']} to its end" in line
               for line in metadata["stop_left"])
    assert metadata["stop_started"] == 1
    assert metadata["stop_started_said"] == [
        {"admission": entry["admission_id"], "text": "Use red"}]


def test_a_stop_with_nothing_typed_is_still_not_verified_without_the_read_at_the_press(
        world, admission, monkeypatch):
    """T15, the plain case: the read at the press fails and the chat is quiet by the first
    round. What waited at the press is not known, so the stop does not say Stopped."""
    task, run_id, chat_id = working(world)
    busy, failed = world.chats.busy, []

    def unread(session_id):
        if not failed:
            failed.append(True)
            raise chat_module.ChatUnavailable("restarting")
        return busy(session_id)

    monkeypatch.setattr(world.chats, "busy", unread)
    assert not world.control.stop(task)["worker_stop_verified"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert failed and metadata["stop"] == "unverified"
    assert metadata["stop_left"] == ["Hermes could not be read when the stop was asked for"]
    assert "stop_started" not in metadata
    # Pressing Stop again reads the chat, finds it quiet and verifies.
    assert world.control.stop(task)["worker_stop_verified"]


def test_stop_names_an_unread_steer_that_ran_before_the_stop_first_looked(
        world, admission, monkeypatch):
    """Sol round 3, T1. Stop is pressed while the turn holds a steer it has not read. The turn
    ends on its own and Hermes runs the message put back to its end before the stop's worker
    reads the chat, so no round ever sees it waiting. The stop is checked against what Hermes
    showed at the press: that message waited then and ran after, so the stop is unverified and
    names it, never Stopped with nothing left."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_taken = False
    steer(admission, task, message["id"])
    entry = world.chats.entries(chat_id, typed=True)[0]
    clear, raced = world.chats.clear, []

    def late(*args, **kwargs):
        if not raced:
            raced.append(True)
            entry["release"].set()  # its own turn ends as soon as it starts
            world.chats.finish(chat_id)  # the turn it was steered into ends, never having read it
            wait_for(lambda: entry["status"] == "terminal" and entry["outcome"] == "completed")
        return clear(*args, **kwargs)

    monkeypatch.setattr(world.chats, "clear", late)
    assert not world.control.stop(task)["worker_stop_verified"]
    assert raced and world.chats.statuses(chat_id) == [
        "terminal/completed", "terminal/completed"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert (metadata["stop"], metadata["stop_started"]) == ("unverified", 1)
    assert "stop_cancelled" not in metadata
    assert metadata["stop_left"] == [
        f"Hermes ran prompt {entry['admission_id']} to its end before the stop could take it "
        "back"]
    # Sol round 4, T1: the verdict carries which message that was, with its words.
    assert metadata["stop_started_said"] == [
        {"admission": entry["admission_id"], "text": "Use red"}]
    shown = metadata["stop_request"]["shown"]  # what Hermes showed at the press
    assert [(row["admission_id"], chat_module.fate(row), row["generation"]) for row in shown] == [
        (world.chats.entries(chat_id)[0]["admission_id"], "started", 1),
        (entry["admission_id"], "steering", 1)]
    assert world.control.stop_progress(task) == "unverified"


def test_stop_after_hermes_took_a_steer_ends_it_with_the_turn_and_never_counts_it(
        world, admission):
    """The words reached the running turn. The stop interrupts that turn, the steered message
    ends with it, and only the message still waiting is counted as withdrawn."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    typed.send(admission, task, key=OTHER, text="Two coats")
    steer(admission, task, message["id"])
    assert world.control.stop(task)["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == [
        "terminal/interrupted", "terminal/interrupted", "terminal/cancelled"]
    assert not world.chats.busy(chat_id)
    assert board.get_run(world.conn, run_id).metadata["stop_cancelled"] == 1
    with refused("closed"):
        steer(admission, task, message["id"])


def test_stop_after_a_steer_whose_answer_was_lost_still_accounts_for_it(world, admission):
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.steer_answer = "lost"  # Hermes' record still says it went
    assert steer(admission, task, message["id"])["state"] == "steering"
    assert world.control.stop(task)["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == ["terminal/interrupted", "terminal/interrupted"]
    assert not world.chats.busy(chat_id) and runner.unaccounted(world.conn, task) == []
    assert "stop_cancelled" not in board.get_run(world.conn, run_id).metadata


# -- Stop (review addition 3) ------------------------------------------------------------------


def test_stop_withdraws_a_waiting_popup_message_and_counts_it(world, admission):
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Use red")
    assert world.control.stop(task)["worker_stop_verified"]
    assert world.chats.statuses(chat_id) == ["terminal/interrupted", "terminal/cancelled"]
    assert board.get_run(world.conn, run_id).metadata["stop_cancelled"] == 1


def test_a_message_removed_before_the_stop_is_not_counted_by_it(world, admission):
    task, run_id, chat_id = working(world)
    first = typed.send(admission, task, key=KEY, text="Use red")
    typed.send(admission, task, key=OTHER, text="Or green")
    typed.withdraw(admission, task, first["id"])
    assert world.control.stop(task)["worker_stop_verified"]
    assert board.get_run(world.conn, run_id).metadata["stop_cancelled"] == 1


def test_a_remove_without_an_answer_leaves_the_stop_unable_to_say_who_withdrew_it(
        world, admission):
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    world.chats.cancel = "lost"
    with refused("unconfirmed"):
        typed.withdraw(admission, task, message["id"])
    assert world.control.stop(task)["worker_stop_verified"]
    assert popup(world, chat_id)[0]["outcome"] == "cancelled"
    assert "stop_cancelled" not in board.get_run(world.conn, run_id).metadata


def test_a_message_hermes_started_before_the_stop_reached_it_is_not_counted(
        world, admission, monkeypatch):
    """The stop read it queued, but a turn claimed it first, so Hermes interrupted it instead
    (Desktop's cancel does the same). It ran: the stop did not withdraw it."""
    task, run_id, chat_id = working(world)
    message = typed.send(admission, task, key=KEY, text="Use red")
    clear = world.chats.clear

    def racing(session_id, **kwargs):
        missed = clear(session_id, **kwargs)
        with world.chats.lock:
            for entry in world.chats.entries(chat_id):
                if entry["admission_id"] == message["id"]:
                    entry.update(outcome="interrupted", generation=9, turn=[0, 9])
        return missed

    monkeypatch.setattr(world.chats, "clear", racing)
    assert world.control.stop(task)["worker_stop_verified"]
    assert "stop_cancelled" not in board.get_run(world.conn, run_id).metadata


def test_a_stop_that_cannot_read_the_chat_after_counts_nothing(world, admission, monkeypatch):
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=KEY, text="Use red")
    clear = world.chats.clear

    def then_deleted(session_id, **kwargs):
        missed = clear(session_id, **kwargs)
        world.chats.delete(chat_id)
        return missed

    monkeypatch.setattr(world.chats, "clear", then_deleted)
    assert world.control.stop(task)["worker_stop_verified"]
    assert "stop_cancelled" not in board.get_run(world.conn, run_id).metadata


# -- The queue the chat route lists ----------------------------------------------------------


def test_the_queue_is_the_persons_waiting_messages_oldest_first():
    def row(seq, status, request, principal="uid:501", outcome=None, **payload):
        return {"admission_id": f"adm-{seq}", "seq": seq, "status": status, "outcome": outcome,
                "request_id": request, "principal_id": principal, "target_session_id": "chat-1",
                "generation": 7 if status == "started" else None,
                "payload": {"text": f"said {seq}", **payload}}

    rows = [row(5, "queued", typed.PREFIX + KEY), row(1, "started", typed.PREFIX + OTHER),
            row(2, "queued", "board-1"), row(3, "queued", "desktop-3"),
            row(4, "queued", "auto-4", principal="automation:agent"),
            row(6, "unknown", "desktop-6")]
    # Each row offered Steer names the turn it would go into: that turn's admission and
    # generation, which the press sends back.
    assert typed.waiting(rows, {"board-1"}) == [
        {"id": "adm-3", "key": None, "text": "said 3", "state": "queued",
         "can": ["edit", "steer", "remove"], "turn": "adm-1:7"},
        {"id": "adm-5", "key": KEY, "text": "said 5", "state": "queued",
         "can": ["edit", "steer", "remove"], "turn": "adm-1:7"},
    ]
    assert "turn" not in typed.waiting(rows[2:], set())[0]  # nothing runs: no Steer, no turn


def test_steer_is_offered_only_where_hermes_would_take_it():
    """Hermes' own rule (``queued_controls``): a queued message of plain text, shown to the
    person, while a turn runs in the segment it waits in."""
    def row(seq, status="queued", segment="chat-1", outcome=None, **payload):
        return {"admission_id": f"adm-{seq}", "seq": seq, "status": status, "outcome": outcome,
                "request_id": f"desktop-{seq}", "principal_id": "uid:501",
                "target_session_id": segment, "payload": {"text": f"said {seq}", **payload}}

    def can(*rows):
        return {r["id"]: r["can"] for r in typed.waiting(list(rows), set())}

    turn = row(1, "started")
    assert can(turn, row(2)) == {"adm-2": ["edit", "steer", "remove"]}
    assert can(row(2)) == {"adm-2": ["edit", "remove"]}  # nothing runs: it is next anyway
    assert can(row(1, "started", segment="chat-1b"), row(2)) == {"adm-2": ["edit", "remove"]}
    assert can(turn, row(2, attachments_v1=[{"name": "a.png"}]),
               row(3, finite=True), row(4, display_v1={"kind": "hidden"}),
               row(5, surface_v1={"client": "desktop"}, display_v1={"kind": "voice"}),
               {**row(6), "payload": {"text": "  "}}) == {
        "adm-2": ["remove"], "adm-3": ["remove"], "adm-4": ["remove"],
        "adm-5": ["edit", "steer", "remove"], "adm-6": ["remove"]}


def test_a_message_being_steered_is_listed_until_hermes_settles_its_own_admission():
    """Its own outcome in Hermes' store is the only evidence: words in the thread never say
    which message they were, so two with the same words are each listed until each settles."""
    def row(seq, status, outcome=None, text=None):
        return {"admission_id": f"adm-{seq}", "seq": seq, "status": status, "outcome": outcome,
                "request_id": f"desktop-{seq}", "principal_id": "uid:501",
                "target_session_id": "chat-1", "payload": {"text": text or f"said {seq}"}}

    def listed(*rows):
        return [(r["id"], r["state"], r["can"]) for r in typed.waiting(list(rows), set())]

    turn, waits = row(1, "started"), ("adm-6", "queued", ["edit", "steer", "remove"])
    assert listed(turn, row(2, "terminal", "steering", "Use red"),
                  row(3, "terminal", "steering", "Use red"), row(4, "terminal", "steered"),
                  row(5, "terminal", "interrupted"), row(6, "queued")) == [
        ("adm-2", "steering", []), ("adm-3", "steering", []), waits]
    # The turn took one and ended before the other: that one waits in its place again.
    assert listed(row(1, "terminal", "completed"), row(2, "terminal", "steered", "Use red"),
                  row(3, "queued", None, "Use red"), row(7, "started"), row(6, "queued")) == [
        ("adm-3", "queued", ["edit", "steer", "remove"]), waits]


# -- The routes --------------------------------------------------------------------------------


def observed(state="active", session_id="chat-1", status="running"):
    def observe(**binding):
        return dict(task={"id": binding["task"], "assignee": binding["profile"],
                          "title": "Paint", "body": "", "session_id": session_id},
                    state=state, host_status=status, summary=None, comments=[], runs=[])

    return observe


@pytest.fixture
def routes(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    calls = []
    app = FastAPI()
    app.include_router(chat_messages.router)
    monkeypatch.setattr(chat_messages, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(chat_messages, "observe",
                        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}))
    monkeypatch.setattr(chat_messages, "Admission", lambda home: ("admission", home))

    def send(admission, task_id, *, key, text, attachments=None, chat=None):
        extra = tuple(item for item in (chat, attachments) if item)
        calls.append(("send", admission, task_id, key, text, *extra))
        return {"id": "adm-1", "key": key, "text": text, "state": "queued",
                "can": ["edit", "remove"]}

    def withdraw(admission, task_id, message_id):
        calls.append(("remove", admission, task_id, message_id))

    def steer(admission, task_id, message_id, *, key, turn):
        calls.append(("steer", admission, task_id, message_id, key, turn))
        return {"id": message_id, "key": None, "text": "Hi", "state": "steering", "can": []}

    monkeypatch.setattr(typed, "send", send)
    monkeypatch.setattr(typed, "withdraw", withdraw)
    monkeypatch.setattr(typed, "steer", steer)
    return TestClient(app), owner, link, calls, tmp_path


def test_the_send_route_acts_only_on_the_resolved_task(routes):
    client, owner, link, calls, home = routes
    base = f"/task-links/{owner}/{link}/chat/messages"
    response = client.post(base, json={"key": KEY, "text": "Hi"})
    assert response.json() == {"status": "sent", "message": {
        "id": "adm-1", "key": KEY, "text": "Hi", "state": "queued", "can": ["edit", "remove"]}}
    assert response.headers["cache-control"] == "no-store"
    assert calls == [("send", ("admission", home), "t", KEY, "Hi")]
    removed = client.post(f"{base}/adm-1", json={"action": "remove"})
    assert removed.json() == {"status": "removed"}
    assert calls[-1] == ("remove", ("admission", home), "t", "adm-1")

    # Another owner, an unknown link or an older occurrence never reaches a chat.
    assert client.post(f"/task-links/other/{link}/chat/messages",
                       json={"key": KEY, "text": "Hi"}).json()["status"] == "wrong_owner"
    assert client.post(f"/task-links/{owner}/nope/chat/messages",
                       json={"key": KEY, "text": "Hi"}).json()["status"] == "not_found"
    assert client.post(f"{base}/adm-1", params={"occurrence": "nope"},
                       json={"action": "remove"}).json()["status"] == "not_found"
    assert len(calls) == 2
    # A slash command's words name the chat the popup showed, which the send checks against the
    # task's (``typed.send``): never a target. Nothing else names a chat, a session or a path.
    client.post(base, json={"key": KEY, "text": "Hi", "chat": "c1"})
    assert calls.pop() == ("send", ("admission", home), "t", KEY, "Hi", "c1")
    for body in ({"key": KEY, "text": "Hi", "session_id": "x"}, {"key": KEY},
                 {"key": KEY, "text": 5}, {"key": KEY, "text": "Hi", "chat": 3}):
        assert client.post(base, json=body).status_code == 422
    assert client.post(f"{base}/adm-1", json={"action": "replace"}).status_code == 422
    assert client.post(f"{base}/adm-1",
                       json={"action": "steer", "session_id": "x"}).status_code == 422
    assert len(calls) == 2


def test_the_steer_route_acts_only_on_the_resolved_task_and_says_why_it_was_refused(
        routes, monkeypatch):
    client, owner, link, calls, home = routes
    base = f"/task-links/{owner}/{link}/chat/messages"
    press = {"action": "steer", "key": OTHER, "turn": "adm-0:4"}
    steered = client.post(f"{base}/adm-1", json=press)
    assert steered.json() == {"status": "steering", "message": {
        "id": "adm-1", "key": None, "text": "Hi", "state": "steering", "can": []}}
    assert steered.headers["cache-control"] == "no-store"
    # The press's own key, and the turn its row was shown under.
    assert calls == [("steer", ("admission", home), "t", "adm-1", OTHER, "adm-0:4")]
    assert client.post(f"/task-links/other/{link}/chat/messages/adm-1",
                       json=press).json()["status"] == "wrong_owner"
    assert client.post(f"{base}/adm-1", params={"occurrence": "nope"},
                       json=press).json()["status"] == "not_found"
    assert client.post(f"{base}/adm-1", json={**press, "key": 5}).status_code == 422
    assert len(calls) == 1

    waits = {"id": "adm-1", "key": None, "text": "Hi", "state": "queued",
             "can": ["edit", "steer", "remove"], "turn": "adm-9:5"}

    def no(admission, task_id, message_id, *, key, turn):
        if not key:
            raise typed.Refused("invalid")
        raise typed.Refused("not_now", waits if turn is None else None)

    monkeypatch.setattr(typed, "steer", no)
    assert client.post(f"{base}/adm-1", json=press).json() == {
        "status": "refused", "reason": "not_now"}
    # A press without the turn its row was shown under is ``typed.steer``'s to refuse too, and
    # the refusal carries the row as it is now.
    assert client.post(f"{base}/adm-1", json={"action": "steer", "key": OTHER}).json() == {
        "status": "refused", "reason": "not_now", "message": waits}
    # A press without its key is ``typed.steer``'s to refuse: it could not be told from a replay.
    assert client.post(f"{base}/adm-1", json={"action": "steer"}).json() == {
        "status": "refused", "reason": "invalid"}
    Links(home).bind("r", "o2", "b", "t2", "default")  # a newer occurrence replaced it
    assert client.post(f"{base}/adm-1", params={"occurrence": "o"},
                       json=press).json() == {"status": "refused", "reason": "closed"}


def test_send_and_remove_naming_the_occurrence_on_screen_reach_it_until_it_is_replaced(routes):
    """The popup names the occurrence it shows. Named while current, it is not an older one;
    once the reminder moved on, both are refused before any chat is touched."""
    client, owner, link, calls, home = routes
    base = f"/task-links/{owner}/{link}/chat/messages"
    assert client.post(base, params={"occurrence": "o"},
                       json={"key": KEY, "text": "Hi"}).json()["status"] == "sent"
    assert client.post(f"{base}/adm-1", params={"occurrence": "o"},
                       json={"action": "remove"}).json() == {"status": "removed"}
    assert [call[2] for call in calls] == ["t", "t"]
    Links(home).bind("r", "o2", "b", "t2", "default")  # a newer occurrence replaced it
    for path, body in ((base, {"key": OTHER, "text": "Hi"}), (f"{base}/adm-1",
                                                               {"action": "remove"})):
        assert client.post(path, params={"occurrence": "o"}, json=body).json() == {
            "status": "refused", "reason": "closed"}
    assert len(calls) == 2


def test_the_send_route_refuses_an_older_occurrence_and_says_why(routes, monkeypatch):
    client, owner, link, calls, home = routes
    Links(home).bind("r", "o2", "b", "t2", "default")  # a newer occurrence takes the link
    base = f"/task-links/{owner}/{link}/chat/messages"
    older = client.post(base, params={"occurrence": "o"}, json={"key": KEY, "text": "Hi"})
    assert older.json() == {"status": "refused", "reason": "closed"}
    assert calls == []

    def no(admission, task_id, *, key, text, attachments=None, chat=None):
        raise typed.Refused("conflict")

    monkeypatch.setattr(typed, "send", no)
    assert client.post(base, json={"key": KEY, "text": "Hi"}).json() == {
        "status": "refused", "reason": "conflict"}
    monkeypatch.setattr(chat_messages, "profile_home", lambda: None)
    assert client.post(base, json={"key": KEY, "text": "Hi"}).json() == {
        "status": "unavailable_owner"}
