"""Redirect from the task popup's box (task chat parity, ticket 09).

Redirect is Desktop's busy send (``session.redirect``): the person's words go into the turn
Hermes is running now as a correction, and the turn goes on with them. Only the turn the popup
showed takes them. Where it no longer runs, or Hermes takes nothing, the words wait as the next
message, as Desktop puts them back in its queue. Each press carries its own key and is on the
run's record before Hermes is asked, so the same press never goes in twice."""

import pytest
import test_execution
import test_typed
from test_execution import hand, result_in_chat, settle, start, wait_for
from test_typed import KEY, OTHER, popup, refused, says, turn_of, turn_of_or_none, working

from reminders_kanban.execution import (
    REDIRECTED_RESULT,
    STEERED_RESULT,
    AcceptRefused,
    board,
    runner,
    tools,
    typed,
)
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution.admission import Admission

world = test_execution.world
routes = test_typed.routes


@pytest.fixture
def admission(world):
    return Admission(world.home, chats=world.chats)


def presses(world, run_id):
    return board.get_run(world.conn, run_id).metadata.get("redirects", [])


def test_redirect_goes_into_the_turn_running_now_and_queues_nothing(world, admission):
    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    head = next(e for e in world.chats.entries(chat_id) if e["status"] == "started")
    answer = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert answer == {"status": "redirected",
                      "redirect": {"key": KEY, "text": "Use red", "turn": turn}}
    # That segment, fenced on that turn's generation; the turn reads the words.
    assert world.chats.redirects == [(chat_id, head["generation"], "Use red")]
    assert world.chats.last(chat_id) == "Use red"
    assert popup(world, chat_id) == [] and says(world, run_id) == []
    assert turn_of(world.chats, chat_id) == turn  # the same turn goes on
    [press] = presses(world, run_id)
    assert press["status"] == "redirected" and press["key"] == KEY
    assert runner.unaccounted(world.conn, task) == []


def test_the_same_press_again_never_goes_in_twice_and_other_words_under_it_are_refused(
        world, admission):
    task, _, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    first = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert typed.redirect(admission, task, key=KEY, text="Use red", turn=turn) == first
    assert typed.redirect(admission, task, key=KEY, text="Use red", turn="adm-x:9") == first
    with refused("conflict"):
        typed.redirect(admission, task, key=KEY, text="Use green", turn=turn)
    assert len(world.chats.redirects) == 1 and popup(world, chat_id) == []


@pytest.mark.parametrize("hermes", ["rejected", *chat_module.REDIRECT_REFUSED])
def test_words_hermes_did_not_take_wait_as_the_next_message(world, admission, hermes):
    task, run_id, chat_id = working(world)
    world.chats.redirect_answer = hermes
    turn = turn_of(world.chats, chat_id)
    answer = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert answer["status"] == "sent"
    message = answer["message"]
    assert (message["key"], message["text"], message["state"]) == (KEY, "Use red", "queued")
    [entry] = popup(world, chat_id)
    assert entry["request_id"] == typed.PREFIX + KEY and entry["status"] == "queued"
    assert says(world, run_id)[0]["request"] == typed.PREFIX + KEY
    assert len(world.chats.redirects) == 1
    # Asked again, it answers that message and never asks Hermes or queues again; Queue (and
    # Enter) under the key is the same message, and other words under it are refused.
    assert typed.redirect(admission, task, key=KEY, text="Use red", turn=turn) == answer
    assert typed.send(admission, task, key=KEY, text="Use red")["id"] == message["id"]
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")
    assert len(world.chats.redirects) == 1 and len(popup(world, chat_id)) == 1


def test_a_turn_that_ended_before_the_press_was_read_gets_the_words_as_the_next_message(
        world, admission):
    task, _, chat_id = working(world)
    answer = typed.redirect(admission, task, key=KEY, text="Use red", turn="adm-old:1")
    assert answer["status"] == "sent" and answer["message"]["state"] == "queued"
    assert world.chats.redirects == [] and len(popup(world, chat_id)) == 1


def test_a_turn_that_ends_while_the_redirect_attaches_never_takes_the_words(world, admission):
    task, run_id, chat_id = working(world)
    typed.send(admission, task, key=OTHER, text="Is it dry?")  # starts when the turn ends
    stale = turn_of(world.chats, chat_id)

    def attach():
        world.chats.finish(chat_id)
        wait_for(lambda: turn_of_or_none(world.chats, chat_id) not in (None, stale))

    world.chats.on_attach = attach
    answer = typed.redirect(admission, task, key=KEY, text="Use red", turn=stale)
    world.chats.on_attach = None
    assert answer["status"] == "sent" and answer["message"]["state"] == "queued"
    assert world.chats.redirects == []
    assert [e["request_id"] for e in popup(world, chat_id) if e["status"] == "queued"] == [
        typed.PREFIX + KEY]


def test_slash_text_is_only_ever_queued(world, admission):
    task, _, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    answer = typed.redirect(admission, task, key=KEY, text="/compact", turn=turn)
    assert answer["status"] == "sent" and world.chats.redirects == []
    # A path is not a command (Desktop's ``SLASH_COMMAND_RE``).
    assert typed.redirect(admission, task, key=OTHER, text="/tmp/a/b is the folder",
                          turn=turn)["status"] == "redirected"


@pytest.mark.parametrize("hermes", ["unheard", "lost", "ambiguous"])
def test_a_redirect_without_an_answer_is_unconfirmed_and_never_sent_again(
        world, admission, hermes):
    """No answer, or a live agent's ``rejected`` (which can follow a delivery whose reply timed
    out): the words may be in the turn. Neither a retry nor Queue under the key sends them
    again, and nothing queues them."""
    task, run_id, chat_id = working(world)
    world.chats.redirect_answer = hermes
    turn = turn_of(world.chats, chat_id)
    with refused("unconfirmed"):
        typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    world.chats.redirect_answer = "ok"
    with refused("unconfirmed"):
        typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    with refused("unconfirmed"):
        typed.send(admission, task, key=KEY, text="Use red")
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")
    assert len(world.chats.redirects) == 1 and popup(world, chat_id) == []
    assert presses(world, run_id)[0]["status"] == "sending"
    assert says(world, run_id) == []


def test_queue_under_a_key_a_redirect_used_answers_that_press_and_sends_nothing(
        world, admission):
    """One key names one press of words, whichever control sent it: Queue (or Enter) after
    the redirect went in answers the redirect, and leaves nothing that would change a later
    retry."""
    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    went = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    with pytest.raises(typed.WentIn) as answered:
        typed.send(admission, task, key=KEY, text="Use red")
    assert answered.value.answer == went
    with refused("conflict"):
        typed.send(admission, task, key=KEY, text="Use green")
    assert typed.redirect(admission, task, key=KEY, text="Use red", turn=turn) == went
    with pytest.raises(typed.WentIn):
        typed.send(admission, task, key=KEY, text="Use red")
    assert len(world.chats.redirects) == 1 and popup(world, chat_id) == []
    assert says(world, run_id) == []
    [press] = presses(world, run_id)
    assert press["status"] == "redirected"


def test_a_press_hermes_never_got_leaves_its_key_to_one_queued_message(
        world, admission, monkeypatch):
    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)

    def unreachable(*args, **kwargs):
        raise chat_module.ChatUnavailable("Hermes did not answer.")

    with monkeypatch.context() as patch:
        patch.setattr(world.chats, "redirect", unreachable)
        with refused("unavailable"):
            typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert presses(world, run_id)[0]["status"] == "refused"
    message = typed.send(admission, task, key=KEY, text="Use red")
    assert message["state"] == "queued"
    again = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert again["status"] == "sent" and again["message"]["id"] == message["id"]
    assert world.chats.redirects == [] and len(popup(world, chat_id)) == 1


def test_a_turn_waiting_on_the_person_gets_the_words_as_the_next_message(world, admission):
    """Desktop queues typed words while the turn waits on an approval
    (``busy-submit-state.ts``): Hermes would hand a redirect to the agent only once the prompt is
    answered. Read again right before the redirect would go out."""
    task, run_id, chat_id = working(world)
    world.chats.asking = True
    answer = typed.redirect(admission, task, key=KEY, text="Use red",
                            turn=turn_of(world.chats, chat_id))
    assert answer["status"] == "sent" and answer["message"]["state"] == "queued"
    assert world.chats.redirects == [] and len(popup(world, chat_id)) == 1
    assert presses(world, run_id)[0]["status"] == "queued"


def test_a_question_that_opens_during_the_last_look_queues_the_words_once(
        world, admission, monkeypatch):
    """The last look at the turn takes time and a prompt can open meanwhile: Hermes' live read
    right before the redirect would go out says so, and the words wait as the next message,
    once. The same press again answers that message."""
    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    look = typed._still

    def still(conn, task_id):
        world.chats.asking = True
        return look(conn, task_id)

    monkeypatch.setattr(typed, "_still", still)
    answer = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    monkeypatch.setattr(typed, "_still", look)
    assert answer["status"] == "sent" and answer["message"]["state"] == "queued"
    assert world.chats.redirects == [] and len(popup(world, chat_id)) == 1
    world.chats.asking = False
    again = typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    assert again["status"] == "sent" and again["message"]["id"] == answer["message"]["id"]
    assert world.chats.redirects == [] and len(popup(world, chat_id)) == 1
    assert presses(world, run_id)[0]["status"] == "queued"


def test_the_box_reads_whether_the_turn_running_now_waits_on_the_person(world, admission):
    task, _, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    assert typed.blocked(admission, task) == {"turn": turn, "blocked": False}
    world.chats.asking = True
    assert typed.blocked(admission, task) == {"turn": turn, "blocked": True}
    world.chats.down = True
    with refused("unavailable"):
        typed.blocked(admission, task)
    world.chats.down = False
    world.chats.finish(chat_id)
    wait_for(lambda: turn_of_or_none(world.chats, chat_id) is None)
    assert typed.blocked(admission, task) == {"turn": None, "blocked": False}
    with refused("gone"):
        typed.blocked(admission, "missing")


def test_hermes_down_or_the_chat_gone_refuses_and_a_later_press_may_go_in(world, admission):
    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    world.chats.down = True
    with refused("unavailable"):
        typed.redirect(admission, task, key=KEY, text="Use red", turn=turn)
    world.chats.down = False
    assert world.chats.redirects == [] and popup(world, chat_id) == []
    # Nothing was sent, so the same press may go in now.
    assert typed.redirect(admission, task, key=KEY, text="Use red",
                          turn=turn)["status"] == "redirected"
    world.chats.delete(chat_id)
    with refused("gone"):
        typed.redirect(admission, task, key=OTHER, text="Two coats", turn=turn)


def test_a_stopped_paused_or_finished_task_or_one_that_is_not_there_is_refused(world, admission):
    with refused("closed"):
        typed.redirect(admission, "missing", key=KEY, text="Hi", turn="adm-1:1")
    stopped, _, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    assert world.control.stop(stopped)["worker_stop_verified"]
    with refused("closed"):
        typed.redirect(admission, stopped, key=KEY, text="Hi", turn=turn)
    done, _ = result_in_chat(world)
    assert world.control.accept(done)
    with refused("closed"):
        typed.redirect(admission, done, key=OTHER, text="Hi", turn=turn)
    assert world.chats.redirects == [] and world.chats.said == []


@pytest.mark.parametrize(("key", "text"), [
    ("short", "Hi"), ("bad key!", "Hi"), (None, "Hi"), (KEY, "   "), (KEY, "x" * 4001)])
def test_a_malformed_key_or_text_is_refused_before_anything_is_read(admission, key, text):
    with refused("invalid"):
        typed.redirect(admission, "missing", key=key, text=text, turn="adm-1:1")


def test_a_result_handed_back_after_a_redirect_is_held_and_retry_gets_one_that_is_accepted(
        world, admission):
    """Hermes keeps that the person changed the turn (``user_intervened``), but not that the
    agent read the words before it handed back. So the card holds the result as for a steer
    (ADR 004): Accept refuses it saying so, and Retry asks the same chat for one that covers
    them. That one is accepted."""
    task, run_id, chat_id = working(world)
    typed.redirect(admission, task, key=KEY, text="Use red", turn=turn_of(world.chats, chat_id))
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)
    seen = world.control.observe(task)
    assert seen["state"] == "result" and seen["runs"][-1]["metadata"]["steered"] is True
    with pytest.raises(AcceptRefused) as said:
        world.control.accept(task, result=run_id)
    # Said as what the person did: a Redirect, never a Steer.
    assert str(said.value) == REDIRECTED_RESULT != STEERED_RESULT
    assert "redirected" in REDIRECTED_RESULT and "steered" not in REDIRECTED_RESULT
    assert world.control.retry_result(task)
    start(world, task)
    assert world.chats.last(chat_id) == runner.STEERED_RETRY
    assert hand(world, tools.FINISH, chat_id, "Red")["ok"]
    settle(world, task)
    assert world.control.observe(task)["state"] == "result"
    assert world.control.accept(task)


def test_a_redirect_after_the_result_showed_holds_it_for_retry_from_then(world, admission):
    """The result settled while its turn still ran, then the words went into that turn: it may
    not cover them, so the card offers Retry in Accept's place from now (ADR 004)."""
    from reminders_kanban.execution import recovery

    task, run_id, chat_id = working(world)
    turn = turn_of(world.chats, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    seen = world.control.observe(task)
    assert seen["state"] == "result" and recovery.refused_result({}, seen) is None
    assert typed.redirect(admission, task, key=KEY, text="Use red",
                          turn=turn)["status"] == "redirected"
    seen = world.control.observe(task)
    assert seen["runs"][-1]["metadata"]["steered"] is True
    assert recovery.refused_result({}, seen)["reason"] == REDIRECTED_RESULT
    settle(world, task)
    with pytest.raises(AcceptRefused) as said:
        world.control.accept(task, result=run_id)
    assert str(said.value) == REDIRECTED_RESULT


def test_a_redirected_turn_that_did_not_finish_fails_saying_the_redirect_is_why(
        world, admission):
    task, run_id, chat_id = working(world)
    typed.redirect(admission, task, key=KEY, text="Use red", turn=turn_of(world.chats, chat_id))
    hand(world, tools.FINISH, chat_id, "Blue")
    world.chats.interrupt(chat_id)
    wait_for(lambda: world.control.observe(task)["state"] == "failed")
    assert board.get_run(world.conn, run_id).error == runner.REDIRECTED == REDIRECTED_RESULT


def test_a_turn_hermes_says_a_person_stepped_into_is_never_accepted(world, admission):
    """Redirect pressed in Desktop leaves the board no record: Hermes' own mark on the completed
    turn (``user_intervened``) is what refuses Accept."""
    task, run_id, chat_id = working(world)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    with world.chats.lock:
        next(e for e in world.chats.entries(chat_id)
             if e["status"] == "started")["intervened"] = True
    settle(world, task)
    with pytest.raises(AcceptRefused) as said:
        world.control.accept(task, result=run_id)
    assert str(said.value) == STEERED_RESULT
    assert world.control.observe(task)["runs"][-1]["metadata"]["steered"] is True


def test_the_send_route_redirects_only_when_asked_and_only_on_the_resolved_task(
        routes, monkeypatch):
    client, owner, link, calls, home = routes
    base = f"/task-links/{owner}/{link}/chat/messages"

    def redirect(admission, task_id, *, key, text, turn):
        calls.append(("redirect", admission, task_id, key, text, turn))
        return {"status": "redirected", "redirect": {"key": key, "text": text, "turn": turn}}

    monkeypatch.setattr(typed, "redirect", redirect)
    press = {"key": KEY, "text": "Use red", "intent": "redirect", "turn": "adm-2:1"}
    answer = client.post(base, json=press)
    assert answer.json() == {"status": "redirected", "redirect": {
        "key": KEY, "text": "Use red", "turn": "adm-2:1"}}
    assert answer.headers["cache-control"] == "no-store"
    assert calls == [("redirect", ("admission", home), "t", KEY, "Use red", "adm-2:1")]
    # Enter's send is still a queued message.
    assert client.post(base, json={"key": OTHER, "text": "Hi"}).json()["status"] == "sent"
    assert client.post(base, json={"key": OTHER, "text": "Hi", "intent": "queue"}).json()[
        "status"] == "sent"
    assert [call[0] for call in calls] == ["redirect", "send", "send"]
    assert client.post(f"/task-links/other/{link}/chat/messages",
                       json=press).json()["status"] == "wrong_owner"
    for body in ({**press, "intent": "interrupt"}, {**press, "turn": 5},
                 {**press, "session_id": "x"}):
        assert client.post(base, json=body).status_code == 422

    def no(admission, task_id, *, key, text, turn):
        raise typed.Refused("unconfirmed")

    monkeypatch.setattr(typed, "redirect", no)
    assert client.post(base, json=press).json() == {"status": "refused", "reason": "unconfirmed"}
    assert len(calls) == 3

    # Queue under a key a redirect already put into the turn answers that redirect.
    went = {"status": "redirected", "redirect": {"key": KEY, "text": "Use red", "turn": "adm-2:1"}}

    def answered(admission, task_id, *, key, text, attachments, chat):
        assert not attachments
        raise typed.WentIn(went)

    monkeypatch.setattr(typed, "send", answered)
    assert client.post(base, json={"key": KEY, "text": "Use red"}).json() == went


def test_the_blocked_route_reads_only_the_resolved_tasks_running_turn(routes, monkeypatch):
    client, owner, link, calls, home = routes

    def blocked(admission, task_id):
        calls.append(("blocked", admission, task_id))
        return {"turn": "adm-2:1", "blocked": True}

    monkeypatch.setattr(typed, "blocked", blocked)
    answer = client.get(f"/task-links/{owner}/{link}/chat/blocked")
    assert answer.json() == {"status": "resolved", "turn": "adm-2:1", "blocked": True}
    assert answer.headers["cache-control"] == "no-store"
    assert calls == [("blocked", ("admission", home), "t")]
    assert client.get(f"/task-links/other/{link}/chat/blocked").json()["status"] == "wrong_owner"
    assert client.get(f"/task-links/{owner}/{link}/chat/blocked?session_id=x").json()[
        "status"] == "resolved"  # nothing in the request names a chat
    assert calls[-1] == ("blocked", ("admission", home), "t")
