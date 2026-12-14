"""``chat.Chats`` against a scripted gateway and store: what it asks Hermes for, in which order,
and what it treats as proof."""

import json
import sys
import time
import types
from contextlib import contextmanager

import pytest

from reminders_kanban.execution import chat


class Scripted(chat.Chats):
    """The real client with Hermes' socket and store replaced by scripts."""

    def __init__(self, tmp_path):
        super().__init__(tmp_path / "home")
        self.calls, self.events = [], []
        self.answers = {}  # method -> result dict, or an exception to raise
        self.rows = []  # the chat's pending admissions
        self.found = {}  # request id -> admission id
        self.epoch = 3
        self.down = False
        self.slots = {}  # session id -> its deferred slot, as Hermes stores it

    def _slot(self, session_id):
        return self.slots.get(session_id)

    @contextmanager
    def _gateway(self, start=False, deadline=None):
        if self.down:
            raise chat.ChatUnavailable("Hermes did not answer.")

        def call(method, **params):
            if deadline is not None and time.monotonic() >= deadline:
                raise chat.TooLate("the stop ran out of time")  # as the real one: unsent
            self.calls.append((method, params))
            self.events.append(method)
            answer = self.answers.get(method, {})
            if isinstance(answer, Exception):
                raise answer
            if callable(answer):
                return answer(**params)
            return answer

        yield call

    def _store(self):
        raise chat.ChatMissing("not_found")  # new profile, first chat title

    def _check(self):
        if self.down:
            raise chat.ChatUnavailable("restarting")

    def prompts(self, session_id, pending_only=False):
        self._check()
        return [dict(r) for r in self.rows if not pending_only or r["status"] in chat.PENDING]

    def _find(self, session_id, request):
        self._check()
        return self.found.get(request)

    def _epoch(self):
        self._check()
        return self.epoch

    def _admission(self, admission_id):
        self._check()
        row = next((r for r in self.rows if r["admission_id"] == admission_id), None)
        if row is None:
            return "gone", None
        return row["status"], row.get("error")


@pytest.fixture
def hermes(tmp_path, monkeypatch):
    monkeypatch.setattr(chat, "WATCH", 0.01)
    client = Scripted(tmp_path)
    client.answers.update({
        "runtime.describe": {"session_create": {"parameters": ["title", "cwd", "source"]}},
        "session.create": {"stored_session_id": "local-new"},
        "session.resume": {"stored_session_id": "local-old"},
        "prompt.submit": {"admission_id": "adm-1", "status": "queued"},
        "process.stop": {"killed": 0, "delegations": 0},
    })
    return client


def test_a_new_chat_is_made_titled_then_bound_before_its_prompt_is_sent(hermes):
    seen = []
    turn = hermes.begin("Paint the shed", title="[RK] Paint", request="req-1",
                        ready=lambda chat_id, submit: seen.append((chat_id, dict(submit))))
    assert hermes.events == ["runtime.describe", "session.create", "prompt.submit"]
    create = dict(hermes.calls[1][1])
    assert create["source"] == "cli" and create["title"] == "[RK] Paint" and create["cwd"]
    submit = hermes.calls[2][1]
    assert submit == {"session_id": "local-new", "submission_id": "req-1",
                      "text": "Paint the shed", "finite": True}  # never unattended
    # Bound and on record before the submit, with the owner generation it went to.
    assert seen == [("local-new", {"request": "req-1", "epoch": 3, "admission": None})]
    assert (turn.session_id, turn.admission) == ("local-new", "adm-1")


def test_a_later_turn_attaches_to_the_chat_without_creating_one(hermes):
    turn = hermes.begin("Use red", session_id="local-old", request="req-2")
    assert hermes.events == ["session.resume", "prompt.submit"]
    assert hermes.calls[1][1]["session_id"] == "local-old" and turn.admission == "adm-1"


def test_an_error_answer_is_a_refusal(hermes):
    hermes.answers["prompt.submit"] = chat.ChatUnavailable("queue_full")
    sent = []
    with pytest.raises(chat.ChatUnavailable, match="queue_full"):
        hermes.begin("Use red", session_id="local-old", request="req-3",
                     ready=lambda chat_id, submit: sent.append(submit))
    assert sent  # it was on record before; the runner marks it refused


def test_no_answer_is_not_a_refusal(hermes):
    hermes.answers["prompt.submit"] = chat.NoReply("Hermes stopped answering (prompt.submit)")
    turn = hermes.begin("Use red", session_id="local-old", request="req-4")
    assert turn.admission is None
    assert turn.state() == ("unconfirmed", None)  # it may still land
    hermes.found["req-4"] = "adm-9"  # Hermes' store shows it took it
    hermes.rows.append({"admission_id": "adm-9", "status": "started",
                        "target_session_id": "local-old"})
    assert turn.state() == ("started", None) and turn.admission == "adm-9"


def test_a_submit_lost_before_a_restart_is_proven_never_taken(hermes):
    hermes.answers["prompt.submit"] = chat.NoReply("no answer")
    turn = hermes.begin("Use red", session_id="local-old", request="req-5")
    hermes.epoch += 1  # Hermes restarted, and its store has no such prompt
    status, error = turn.state()
    assert status == "never" and "restarted" in error


def test_a_turn_reports_hermes_error_when_it_ends(hermes):
    turn = hermes.begin("Paint", session_id="local-old", request="req-6")
    hermes.rows.append({"admission_id": "adm-1", "status": "terminal",
                        "error": "model said no", "target_session_id": "local-old"})
    assert turn.state() == ("terminal", "model said no")


@pytest.mark.parametrize("answered", ["local-root", "local-tip"])
def test_a_popup_message_is_an_ordinary_prompt_under_the_id_hermes_attaches(hermes, answered):
    """Like a message typed in Desktop: attached as a board turn is (the chat's own id), then
    submitted without ``finite`` (a finite row refuses queued controls) under the id Hermes
    answers, on record before it goes out. After compression that id is the chat's receipt
    owner (or, on other builds, its newest segment): either way it is sent."""
    hermes.lineage = lambda session_id: {"local-root", "local-tip"}  # a compressed chat
    hermes.answers["session.resume"] = {"stored_session_id": answered}
    seen = []
    admission = hermes.say("local-root", "Use red", "typed:key-1", ready=seen.append)
    assert hermes.calls == [
        ("session.resume", {"session_id": "local-root", "omit_messages": True}),
        ("prompt.submit", {"session_id": answered, "submission_id": "typed:key-1",
                           "text": "Use red"})]
    assert seen == [{"request": "typed:key-1", "epoch": 3, "segment": answered}]
    assert admission == "adm-1"


def test_a_popup_message_never_goes_into_another_chat_or_a_retry_into_another_id(hermes):
    seen = []
    hermes.lineage = lambda session_id: {"local-root", "local-tip"}
    hermes.answers["session.resume"] = {"stored_session_id": "fork-1"}  # not this chat
    with pytest.raises(chat.Moved):
        hermes.say("local-root", "Use red", "typed:key-1", ready=seen.append)
    hermes.answers["session.resume"] = {"stored_session_id": "local-tip"}
    with pytest.raises(chat.Moved):  # a retry: its first try went to the owner
        hermes.say("local-root", "Use red", "typed:key-1", segment="local-root",
                   ready=seen.append)
    assert "prompt.submit" not in hermes.events and seen == []


def test_a_popup_message_without_an_answer_may_have_landed_but_a_lost_attach_sent_nothing(
        hermes):
    hermes.lineage = lambda session_id: {"local-root", "local-old"}
    hermes.answers["prompt.submit"] = chat.NoReply("Hermes stopped answering (prompt.submit)")
    assert hermes.say("local-root", "Use red", "typed:key-1") is None
    hermes.answers["prompt.submit"] = chat.ChatUnavailable("queue_full")
    with pytest.raises(chat.ChatUnavailable, match="queue_full"):
        hermes.say("local-root", "Use red", "typed:key-2")
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.say("local-root", "Use red", "typed:key-3")
    assert not isinstance(raised.value, chat.NoReply)


def test_remove_whose_attach_went_unanswered_sent_nothing(hermes):
    """A lost ``session.resume`` answer means no cancel went out: plainly unavailable, not
    ``NoReply`` (which would keep the message marked removed)."""
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.withdraw("local-seg", "adm-4")
    assert not isinstance(raised.value, chat.NoReply)
    assert "prompt.cancel" not in hermes.events


def test_remove_attaches_the_segment_the_message_waits_in_then_cancels_it(hermes):
    hermes.withdraw("local-seg", "adm-4")
    assert hermes.calls == [
        ("session.resume", {"session_id": "local-seg", "omit_messages": True}),
        ("prompt.cancel", {"session_id": "local-seg", "admission_id": "adm-4"})]


def test_steer_attaches_the_segment_the_message_waits_in_then_hands_it_to_the_turn(hermes):
    """Desktop's own queue steer (``prompt.steer_queued``): only the chat and the message."""
    hermes.steer("local-seg", "adm-4")
    assert hermes.calls == [
        ("session.resume", {"session_id": "local-seg", "omit_messages": True}),
        ("prompt.steer_queued", {"session_id": "local-seg", "admission_id": "adm-4"})]


def test_steer_asks_once_more_whether_its_turn_still_runs_right_before_it_is_sent(hermes):
    """Sol round 3, T14. Hermes steers into whichever turn runs when the call arrives, and
    attaching takes time. ``still`` is asked after the attach, right before the steer: once the
    turn it was meant for is over, nothing is sent."""
    asked = []
    runs = {"still": True}

    def still():
        asked.append([name for name, _ in hermes.calls])
        return runs["still"]

    hermes.steer("local-seg", "adm-4", still=still)
    # After the attach, then once more after Hermes' live read (nothing waits on the person),
    # right before the steer.
    assert asked == [["session.resume"], ["session.resume", "session.active_list"]]
    assert [name for name, _ in hermes.calls] == ["session.resume", "session.active_list",
                                                  "prompt.steer_queued"]
    hermes.calls.clear()
    runs["still"] = False
    with pytest.raises(chat.TurnChanged) as raised:
        hermes.steer("local-seg", "adm-4", still=still)
    assert not isinstance(raised.value, chat.NoReply)  # nothing was steered
    assert [name for name, _ in hermes.calls] == ["session.resume"]


WAITING_ATTACHES = [
    {"prompts": [{"kind": "approval", "prompt_id": "p-1", "execution_generation": 7}]},
    {"prompts": [{"kind": "clarify", "prompt_id": "p-2", "execution_generation": 7}]},
    {"open_requests": [{"id": "r-1", "method": "sudo", "params": {}}]},
    {"open_requests": [{"id": "r-2", "method": "secret", "params": {}}]},
    {"open_requests": [{"id": "r-3", "method": "vault.unlock_prompt", "params": {}}]},
]


@pytest.mark.parametrize("attached", WAITING_ATTACHES)
def test_a_turn_waiting_on_the_person_takes_no_steer(hermes, attached):
    """``prompt.steer_queued`` never asks whether the turn waits on an approval, a question or
    a viewer request (``gateway/session_queued_controls.py``): Hermes would hand the message to
    a turn held on the person. Desktop queues typed words then (``busy-submit-state.ts``), so
    the steer is refused from the attach, with nothing sent: the message keeps its place."""
    hermes.answers["session.resume"] = {"stored_session_id": "local-seg", **attached}
    with pytest.raises(chat.Waiting) as raised:
        hermes.steer("local-seg", "adm-4", still=lambda: True)
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]
    hermes.calls.clear()
    hermes.answers["session.resume"] = {"stored_session_id": "local-seg", "prompts": [],
                                        "open_requests": []}
    hermes.steer("local-seg", "adm-4")
    assert [name for name, _ in hermes.calls] == ["session.resume", "prompt.steer_queued"]


@pytest.mark.parametrize("send", ["steer", "redirect"])
def test_a_question_that_opens_during_the_last_look_still_sends_nothing(hermes, send):
    """The last look at the turn (``still``) reads Hermes' store and the board, which takes
    time, and a prompt can open meanwhile. So Hermes' own live read (``session.active_list``)
    is asked once more after it, right before the call: a turn that now waits on the person
    takes nothing."""
    hermes.answers["session.redirect"] = {"status": "redirected"}

    def go(still):
        if send == "steer":
            return hermes.steer("local-seg", "adm-4", still=still)
        return hermes.redirect("local-seg", 7, "Use red", still=still)

    def still():
        hermes.answers["session.active_list"] = {"sessions": [
            {"id": "other", "status": "working"}, {"id": "local-seg", "status": "waiting"}]}
        return True

    with pytest.raises(chat.Waiting) as raised:
        go(still)
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume", "session.active_list"]
    # Working, or another chat waiting: it goes out.
    hermes.calls.clear()
    hermes.answers["session.active_list"] = {"sessions": [
        {"id": "other", "status": "waiting"}, {"id": "local-seg", "status": "working"}]}
    go(lambda: True)
    assert [name for name, _ in hermes.calls][-1] in ("prompt.steer_queued", "session.redirect")
    # No answer to that read: nothing was sent, so plainly unavailable, never "may have".
    hermes.calls.clear()
    hermes.answers["session.active_list"] = chat.NoReply("Hermes stopped answering")
    with pytest.raises(chat.ChatUnavailable) as raised:
        go(lambda: True)
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume", "session.active_list"]


def test_a_turn_that_starts_during_hermes_live_read_is_never_steered_into(hermes):
    """Turn 7 runs with another message queued ahead of the one steered. Hermes' live read
    (``session.active_list``) comes after the last look at the turn and takes time: turn 7 ends
    and the message ahead starts turn 8 meanwhile. ``prompt.steer_queued`` takes no turn to
    expect, so the turn is looked at once more after that read, and nothing is sent."""
    running = {"turn": 7}

    def live_read():
        running["turn"] = 8  # turn 7 ended and the message ahead started
        return {"sessions": [{"id": "local-seg", "status": "working"}]}

    hermes.answers["session.active_list"] = live_read
    looks = []

    def still():
        looks.append(running["turn"])
        return running["turn"] == 7

    with pytest.raises(chat.TurnChanged) as raised:
        hermes.steer("local-seg", "adm-4", still=still)
    assert not isinstance(raised.value, chat.NoReply)  # nothing was steered
    assert looks == [7, 8]
    assert [name for name, _ in hermes.calls] == ["session.resume", "session.active_list"]


def test_steer_says_what_hermes_refused_and_when_it_may_have_happened(hermes):
    hermes.answers["prompt.steer_queued"] = chat.ChatUnavailable("steer_unavailable")
    with pytest.raises(chat.ChatUnavailable, match="steer_unavailable") as raised:
        hermes.steer("local-seg", "adm-4")
    assert not isinstance(raised.value, chat.NoReply)
    # No answer to the steer itself: Hermes may have done it.
    hermes.answers["prompt.steer_queued"] = chat.NoReply("Hermes stopped answering")
    with pytest.raises(chat.NoReply):
        hermes.steer("local-seg", "adm-4")
    # An error Hermes does not name as a refusal may follow the commit (it answers
    # ``storage_unavailable`` for a storage failure after one): it may have done it too.
    for said in ("storage_unavailable", "internal_error"):
        hermes.answers["prompt.steer_queued"] = chat.ChatUnavailable(said)
        with pytest.raises(chat.NoReply, match=said):
            hermes.steer("local-seg", "adm-4")
    # Each refusal Hermes names came before it touched the message, and a deleted chat has none.
    for said in chat.STEER_REFUSED:
        hermes.answers["prompt.steer_queued"] = chat.ChatUnavailable(f"{said} field=admission_id")
        with pytest.raises(chat.ChatUnavailable, match=said) as raised:
            hermes.steer("local-seg", "adm-4")
        assert not isinstance(raised.value, chat.NoReply)
    hermes.answers["prompt.steer_queued"] = chat.ChatMissing("not_found")
    with pytest.raises(chat.ChatMissing):
        hermes.steer("local-seg", "adm-4")
    # No answer to the attach: nothing was steered, so plainly unavailable.
    hermes.calls.clear()
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.steer("local-seg", "adm-4")
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]
    # Out of time before the steer itself was sent: nothing went out either.
    hermes.calls.clear()
    hermes.answers["session.resume"] = lambda **params: time.sleep(0.05) or {}
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.steer("local-seg", "adm-4", deadline=time.monotonic() + 0.02)
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]


# -- Redirect (ticket 09) ----------------------------------------------------------------------


def test_redirect_attaches_the_segment_then_corrects_that_exact_turn(hermes):
    """Desktop's Redirect (``session.redirect``): the words, fenced on the running turn's
    generation, in the segment it runs in. Hermes' own answer says whether the turn took them."""
    hermes.answers["session.redirect"] = {"status": "redirected", "execution_generation": 7}
    assert hermes.redirect("local-seg", 7, "Use red") is True
    assert hermes.calls == [
        ("session.resume", {"session_id": "local-seg", "omit_messages": True}),
        ("session.redirect", {"session_id": "local-seg", "text": "Use red",
                              "execution_generation": 7})]
    # Nothing live could take them: Desktop queues them as the next message.
    hermes.answers["session.redirect"] = {"status": "rejected", "delivered": False}
    assert hermes.redirect("local-seg", 7, "Use red") is False


@pytest.mark.parametrize("answer", [
    {"status": "rejected"},  # a live agent's refusal, which can follow delivery
    {"status": "rejected", "delivered": None},
    {"status": "rejected", "delivered": True},
    {},  # no status at all
    {"status": "queued"},
    {"voice_stopped": True},
    {"status": "corrected"},
])
def test_only_an_explicit_undelivered_rejection_says_the_words_did_not_go_in(hermes, answer):
    """``gateway/session_busy_controls.py`` (``correct``): ``delivered: False`` is the one
    confirmation a client may queue the words on. A live agent's ``rejected`` can follow a Codex
    delivery whose reply timed out, so that, a missing status or one Hermes may add later says
    only that Hermes may have taken them."""
    hermes.answers["session.redirect"] = answer
    with pytest.raises(chat.NoReply):
        hermes.redirect("local-seg", 7, "Use red")


@pytest.mark.parametrize("attached", WAITING_ATTACHES)
def test_a_turn_waiting_on_the_person_takes_no_redirect(hermes, attached):
    """Hermes would hand the words to the agent only after the prompt is answered (Desktop
    queues them instead: ``busy-submit-state.ts``). Read from the attach, right before the
    redirect would go out: nothing is sent, and the words are free to wait as the next
    message."""
    hermes.answers["session.resume"] = {"stored_session_id": "local-seg", **attached}
    hermes.answers["session.redirect"] = {"status": "redirected"}
    with pytest.raises(chat.Waiting) as raised:
        hermes.redirect("local-seg", 7, "Use red")
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]
    # Nothing open: it goes in.
    hermes.answers["session.resume"] = {"stored_session_id": "local-seg", "prompts": [],
                                        "open_requests": []}
    assert hermes.redirect("local-seg", 7, "Use red") is True


def test_whether_a_turn_waits_on_the_person_is_hermes_own_live_status(hermes):
    """``session.active_list``: Hermes' read of its live turns (Desktop's sidebar poll), which
    calls a running turn ``waiting`` while an approval, a question or a viewer request holds it.
    It never attaches to the chat."""
    hermes.answers["session.active_list"] = {"sessions": [
        {"id": "other", "status": "waiting"}, {"id": "local-seg", "status": "working"}]}
    assert hermes.blocked("local-seg") is False
    assert hermes.calls == [("session.active_list", {})]
    hermes.answers["session.active_list"] = {"sessions": [{"id": "local-seg",
                                                            "status": "waiting"}]}
    assert hermes.blocked("local-seg") is True
    hermes.answers["session.active_list"] = {"sessions": []}
    assert hermes.blocked("local-seg") is False


def test_redirect_asks_once_more_whether_its_turn_still_runs_right_before_it_is_sent(hermes):
    asked = []

    def still():
        asked.append([name for name, _ in hermes.calls])
        return False

    with pytest.raises(chat.TurnChanged) as raised:
        hermes.redirect("local-seg", 7, "Use red", still=still)
    assert not isinstance(raised.value, chat.NoReply)  # nothing was sent
    assert asked == [["session.resume"]]
    assert [name for name, _ in hermes.calls] == ["session.resume"]


def test_redirect_says_what_hermes_refused_and_when_it_may_have_happened(hermes):
    for said in chat.REDIRECT_REFUSED:
        hermes.answers["session.redirect"] = chat.ChatUnavailable(said)
        with pytest.raises(chat.ChatUnavailable, match=said) as raised:
            hermes.redirect("local-seg", 7, "Use red")
        assert not isinstance(raised.value, chat.NoReply)
    # No answer, or an error Hermes does not name before acting: it may be in the turn.
    for answer in (chat.NoReply("Hermes stopped answering"), chat.ChatUnavailable("internal")):
        hermes.answers["session.redirect"] = answer
        with pytest.raises(chat.NoReply):
            hermes.redirect("local-seg", 7, "Use red")
    hermes.answers["session.redirect"] = chat.ChatMissing("not_found")
    with pytest.raises(chat.ChatMissing):
        hermes.redirect("local-seg", 7, "Use red")
    # No answer to the attach: nothing was sent.
    hermes.calls.clear()
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.redirect("local-seg", 7, "Use red")
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]


# -- Speed (ticket 09) -------------------------------------------------------------------------


def test_speed_is_the_sessions_own_fast_setting_and_nothing_else(hermes):
    """Desktop's Fast switch: ``config.set`` with key ``fast`` on the session the chat attaches
    as. Hermes keeps it on that session only, never in its settings; no other key is sent."""
    hermes.answers["session.resume"] = {"session_id": "local-seg", "stored_session_id": "local-seg"}
    for tier in ("fast", "ultrafast", "normal"):
        hermes.calls.clear()
        hermes.speed("local-1", tier)
        assert hermes.calls == [
            ("session.resume", {"session_id": "local-1", "omit_messages": True}),
            ("config.set", {"session_id": "local-seg", "key": "fast", "value": tier})]
    for word in ("toggle", "status", "", "priority", None):
        with pytest.raises(ValueError):
            hermes.speed("local-1", word)


def test_speed_says_what_hermes_refused_and_when_it_may_have_happened(hermes):
    asked = []
    hermes.speed("local-1", "fast", still=lambda: asked.append("still"))
    assert asked == ["still"]
    hermes.answers["config.set"] = chat.ChatUnavailable("fast_unavailable")
    with pytest.raises(chat.Declined, match="fast_unavailable"):
        hermes.speed("local-1", "fast")
    hermes.answers["config.set"] = chat.NoReply("Hermes stopped answering")
    with pytest.raises(chat.NoReply):
        hermes.speed("local-1", "fast")
    hermes.calls.clear()
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.speed("local-1", "fast")
    assert not isinstance(raised.value, chat.NoReply)
    assert [name for name, _ in hermes.calls] == ["session.resume"]


# -- The chat's model and effort (ticket 06) -----------------------------------------------------


def test_the_chats_model_and_effort_are_what_hermes_reports_for_it(hermes):
    hermes.answers["session.info"] = {
        "session_id": "local-seg", "model": "claude-sonnet-5-5", "provider": "anthropic",
        "reasoning_effort": "high", "reasoning_effort_wire": "high"}
    assert hermes.settings("local-seg") == {
        "model": "claude-sonnet-5-5", "provider": "anthropic", "reasoning": "high",
        "wire": "high", "fast": False, "tier": None, "pending": None}
    # A chat Hermes has built no agent for names no level.
    hermes.answers["session.info"] = {"session_id": "local-seg", "model": "m"}
    assert hermes.settings("local-seg") == {"model": "m", "provider": None, "reasoning": None,
                                            "wire": None, "fast": False, "tier": None,
                                            "pending": None}
    # Its speed (ticket 09): the tier Hermes keeps on the session, and whether it is a fast one
    # the route supports (``effort_fields``). Only a real True is fast.
    hermes.answers["session.info"] = {"model": "m", "service_tier": "priority", "fast": True}
    assert hermes.settings("local-seg")["fast"] is True
    assert hermes.settings("local-seg")["tier"] == "priority"
    hermes.answers["session.info"] = {"model": "m", "service_tier": "", "fast": "yes"}
    assert {k: hermes.settings("local-seg")[k] for k in ("fast", "tier")} == {
        "fast": False, "tier": None}


def test_a_pick_waiting_for_the_next_turn_is_read_from_hermes_slot_never_as_applied(hermes):
    """Hermes reports the applied model; the pick it keeps for the next turn sits in the chat's
    deferred slot (``gateway/session_deferred_pick.py``), and may still be refused or asked
    about there."""
    hermes.answers["session.info"] = {"model": "old", "provider": "nous",
                                      "reasoning_effort": "medium"}
    hermes.slots["local-seg"] = {
        "principal_id": "p", "request_id": "r", "application_id": "a",
        "payload": {"model": "claude-sonnet-5-5", "provider": "anthropic", "reasoning": "low"}}
    now = hermes.settings("local-seg")
    assert (now["model"], now["reasoning"]) == ("old", "medium")
    assert now["pending"] == {"model": "claude-sonnet-5-5", "provider": "anthropic",
                              "reasoning": "low", "confirm": None}
    # Asked at the boundary: the token of Hermes' question rides along.
    hermes.slots["local-seg"] = {**hermes.slots["local-seg"], "awaiting_confirm": "tok-2"}
    assert hermes.settings("local-seg")["pending"]["confirm"] == "tok-2"
    # A level alone, and a reset that shows the default it adopts.
    hermes.slots["local-seg"] = {"reasoning": {"principal_id": "p", "request_id": "r",
                                               "payload": {"effort": "high"},
                                               "application_id": "b"}}
    assert hermes.settings("local-seg")["pending"] == {
        "model": None, "provider": None, "reasoning": "high", "confirm": None}
    hermes.slots["local-seg"] = {"payload": {"model": "default"}, "shown": "hermes-default",
                                 "application_id": "c"}
    assert hermes.settings("local-seg")["pending"]["model"] == "hermes-default"
    hermes.slots.clear()
    assert hermes.settings("local-seg")["pending"] is None
    assert {name for name, _ in hermes.calls} == {"session.info"}


def answers(*replies):
    """A scripted method that answers each call with the next reply (an exception is raised)."""
    left = iter(replies)

    def answer(**params):
        reply = next(left)
        if isinstance(reply, Exception):
            raise reply
        return reply
    return answer


def mutations(hermes):
    return [params for name, params in hermes.calls if name == "session.mutate"]


ATTACHED = {"session_id": "sid-9", "revision": 7, "execution_generation": 3,
            "info": {"model": "old"}}


def test_a_pick_is_hermes_session_mutate_fenced_on_the_attach(hermes):
    """What Desktop's composer pick travels as (``canonical-protocol.ts``): ``session.mutate`` on
    the live session id the attach answered, at the revision and execution generation it
    reported, never a config write (Hermes refuses ``config.set model``)."""
    hermes.answers["session.resume"] = ATTACHED
    hermes.answers["session.mutate"] = {"session_id": "sid-9", "operation": "model",
                                        "status": "deferred", "model": "claude-sonnet-5-5"}
    answer = hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic")
    assert answer["deferred"] is True
    assert hermes.calls[0] == ("session.resume", {"session_id": "local-seg",
                                                  "omit_messages": True})
    [sent] = mutations(hermes)
    assert {k: v for k, v in sent.items() if k != "request_id"} == {
        "session_id": "sid-9", "expected_revision": 7, "expected_generation": 3,
        "operation": "model", "payload": {"model": "claude-sonnet-5-5", "provider": "anthropic"}}
    # A level picked with the model rides in the same mutation.
    hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic",
                     reasoning="low")
    assert mutations(hermes)[-1]["payload"] == {
        "model": "claude-sonnet-5-5", "provider": "anthropic", "reasoning": "low"}
    # A level alone is the session's own level.
    hermes.answers["session.mutate"] = {"session_id": "sid-9", "operation": "reasoning",
                                        "effort": "high"}
    answer = hermes.configure("local-seg", reasoning="high")
    assert mutations(hermes)[-1]["operation"] == "reasoning"
    assert mutations(hermes)[-1]["payload"] == {"effort": "high"}
    assert answer["deferred"] is False and answer["confirm_required"] is False
    # Every pick is a request of its own: Hermes would answer a reused id with its old receipt.
    assert len({m["request_id"] for m in mutations(hermes)}) == 3
    assert not [name for name, _ in hermes.calls if name == "config.set"]


def test_a_turn_moving_the_fences_meanwhile_is_read_again_once(hermes):
    """A turn that starts or settles between the attach and the pick moves the revision Hermes
    fences on: its refusal changed nothing, so the chat is read again and the pick sent once
    more, as Desktop retries a value pick."""
    hermes.answers["session.resume"] = answers(
        ATTACHED, {**ATTACHED, "revision": 9, "execution_generation": 4})
    hermes.answers["session.mutate"] = answers(
        chat.ChatUnavailable("revision_conflict"),
        {"session_id": "sid-9", "operation": "model"})
    answer = hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic")
    assert answer["deferred"] is False
    first, second = mutations(hermes)
    assert (second["expected_revision"], second["expected_generation"]) == (9, 4)
    assert first["request_id"] != second["request_id"]
    # Only once: a second fence refusal is Hermes refusing the pick.
    hermes.calls.clear()
    hermes.answers["session.resume"] = ATTACHED
    hermes.answers["session.mutate"] = chat.ChatUnavailable("stale_generation")
    with pytest.raises(chat.Declined, match="stale_generation"):
        hermes.configure("local-seg", reasoning="low")
    assert len(mutations(hermes)) == 2


def test_a_guarded_model_goes_back_only_with_the_token_of_the_warning_the_person_saw(hermes):
    """Hermes answers a guarded model (cost, data policy, a large context) with a token bound to
    the target, the model it replaces and the chat's revision, and writes nothing. The pick says
    so with Hermes' words and that token, and is never sent again on its own: only a yes the
    person gave carries a token back, and Hermes applies the model only while it still binds."""
    asked = {"session_id": "sid-9", "operation": "model", "status": "confirmation_required",
             "confirm_required": True, "confirm": "tok-1", "confirm_message": "Costs more."}
    hermes.answers["session.resume"] = ATTACHED
    hermes.answers["session.mutate"] = asked
    answer = hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic")
    assert answer == {"deferred": False, "confirm_required": True,
                      "confirm_message": "Costs more.", "confirm_token": "tok-1"}
    [sent] = mutations(hermes)
    assert "confirm" not in sent["payload"]
    # The yes: the token the person saw goes back with the same target, once.
    hermes.calls.clear()
    hermes.answers["session.mutate"] = {"session_id": "sid-9", "operation": "model",
                                        "status": "deferred"}
    answer = hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic",
                              reasoning="high", confirm="tok-1")
    assert answer["deferred"] is True
    [sent] = mutations(hermes)
    assert sent["payload"] == {"model": "claude-sonnet-5-5", "provider": "anthropic",
                               "reasoning": "high", "confirm": "tok-1"}
    # The chat changed since the warning: Hermes asks again with a fresh token, which is
    # returned for the person to answer, never sent back on its own.
    hermes.calls.clear()
    hermes.answers["session.mutate"] = {**asked, "confirm": "tok-2",
                                        "confirm_message": "Costs even more."}
    answer = hermes.configure("local-seg", model="claude-sonnet-5-5", provider="anthropic",
                              confirm="tok-1")
    assert answer["confirm_token"] == "tok-2" and answer["confirm_message"] == "Costs even more."
    assert len(mutations(hermes)) == 1
    # A level carries no token.
    hermes.calls.clear()
    hermes.answers["session.mutate"] = {"session_id": "sid-9", "operation": "reasoning"}
    hermes.configure("local-seg", reasoning="low", confirm="tok-1")
    assert mutations(hermes)[-1]["payload"] == {"effort": "low"}


def test_a_pick_says_whether_hermes_refused_it_or_may_have_made_it(hermes):
    pick = dict(model="claude-sonnet-5-5", provider="anthropic")
    hermes.answers["session.resume"] = ATTACHED
    hermes.answers["session.mutate"] = chat.ChatUnavailable("model_resolution_failed")
    with pytest.raises(chat.Declined, match="model_resolution_failed"):
        hermes.configure("local-seg", **pick)
    hermes.answers["session.mutate"] = chat.NoReply("Hermes stopped answering (session.mutate)")
    with pytest.raises(chat.NoReply) as raised:
        hermes.configure("local-seg", **pick)
    assert not isinstance(raised.value, chat.Declined)
    hermes.answers["session.mutate"] = chat.ChatMissing("not_found")
    with pytest.raises(chat.ChatMissing):
        hermes.configure("local-seg", **pick)
    # No answer to the attach, or a check that fails right before the pick: nothing was sent.
    hermes.calls.clear()
    hermes.answers["session.resume"] = chat.NoReply("Hermes stopped answering (session.resume)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.configure("local-seg", **pick)
    assert not isinstance(raised.value, (chat.NoReply, chat.Declined))
    assert [name for name, _ in hermes.calls] == ["session.resume"]
    hermes.answers["session.resume"] = ATTACHED
    hermes.calls.clear()

    def checked_off():
        raise LookupError("closed")

    with pytest.raises(LookupError):
        hermes.configure("local-seg", reasoning="low", still=checked_off)
    assert [name for name, _ in hermes.calls] == ["session.resume"]
    # The check runs again before a pick sent once more after the fences moved.
    hermes.calls.clear()
    checks = []

    def once():
        checks.append(1)
        if len(checks) > 1:
            raise LookupError("closed")

    hermes.answers["session.mutate"] = chat.ChatUnavailable("revision_conflict")
    with pytest.raises(LookupError):
        hermes.configure("local-seg", reasoning="low", still=once)
    assert len(mutations(hermes)) == 1 and len(checks) == 2
    hermes.answers.pop("session.mutate")
    # An attach that names no fences cannot be picked on: nothing is sent.
    hermes.calls.clear()
    hermes.answers["session.resume"] = {"session_id": "sid-9", "info": {}}
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.configure("local-seg", reasoning="low")
    assert not isinstance(raised.value, (chat.NoReply, chat.Declined))
    assert mutations(hermes) == []


CATALOG = {"pairs": [["/status", "Show session info"]], "canon": {"/status": "/status"}}


def stored(hermes, revisions, chain):
    """Hermes' store as a command reads it: each session's row (its ``runtime_revision``) and the
    chat's compression chain."""
    store = types.SimpleNamespace(
        sessions=types.SimpleNamespace(get=lambda session_id: types.SimpleNamespace(
            runtime_revision=revisions[session_id]) if session_id in revisions else None),
        lineage=types.SimpleNamespace(chain=lambda session_id: chain))
    hermes._read = lambda read: read(store)


def test_a_popup_command_reads_hermes_list_for_the_newest_segment_without_attaching_it(hermes):
    """Hermes' command list for the chat's newest segment (``commands.catalog``, which reads a
    session without resuming it: no on_session_open hook runs), then at most one call, on the
    same session. Never ``session.resume``."""
    stored(hermes, {"local-root": 3, "local-tip": 4}, ["local-root", "local-tip"])
    hermes.answers["commands.catalog"] = CATALOG
    hermes.answers["slash.exec"] = {"output": "Model: x"}
    seen = []
    assert hermes.command("local-root", lambda catalog: seen.append(catalog) or (
        "slash.exec", {"command": "/status", "session_id": "elsewhere"})) == (
        CATALOG, {"output": "Model: x"})
    assert seen == [CATALOG]
    assert hermes.calls == [
        ("commands.catalog", {"session_id": "local-tip"}),
        ("slash.exec", {"command": "/status", "session_id": "local-tip"})]  # never another chat
    hermes.calls.clear()
    assert hermes.command("local-root", lambda catalog: None) == (CATALOG, None)
    assert [name for name, _ in hermes.calls] == ["commands.catalog"]


def test_a_popup_command_runs_nothing_on_a_deleted_chat_or_outside_its_two_calls(hermes):
    stored(hermes, {}, [])
    with pytest.raises(chat.ChatMissing):
        hermes.command("local-root", lambda catalog: ("slash.exec", {"command": "/status"}))
    assert hermes.calls == []
    stored(hermes, {"local-root": 3}, ["local-root"])
    for method, params in (("command.dispatch", {"name": "plan", "arg": ""}),
                           ("command.exec", {}), ("session.branch", {}), ("config.set", {}),
                           ("prompt.submit", {}), ("session.title", {"title": "x"}),
                           ("session.mutate", {"operation": "branch", "payload": {}}),
                           ("session.mutate", {"operation": "delete", "payload": {}})):
        with pytest.raises(ValueError):
            hermes.command("local-root", lambda catalog, m=method, p=params: (m, p))
    assert {name for name, _ in hermes.calls} == {"commands.catalog"}


def rename(catalog):
    return "session.mutate", {"operation": "rename", "payload": {"title": "Blue"}}


def test_a_popup_rename_is_desktops_title_fenced_on_the_newest_segments_revision(hermes):
    """``/title words`` is the ``session.mutate`` rename Desktop's ``/title`` becomes, fenced on
    the revision Hermes' store holds for the segment, under a request id of its own. The fence
    goes to ``ready`` right before the call, and a fence refusal is Hermes refusing it: never
    attached again and sent once more, which could put these words over a newer title."""
    stored(hermes, {"local-root": 3, "local-tip": 4}, ["local-root", "local-tip"])
    hermes.answers["session.mutate"] = {"session_id": "local-tip", "operation": "rename",
                                        "revision": 5, "title": "Blue"}
    fences = []
    assert hermes.command("local-root", rename, ready=fences.append)[1]["title"] == "Blue"
    [fence] = fences
    assert fence == {"request": fence["request"], "revision": 4, "session": "local-tip"}
    assert mutations(hermes) == [{"operation": "rename", "payload": {"title": "Blue"},
                                  "session_id": "local-tip", "request_id": fence["request"],
                                  "expected_revision": 4}]
    hermes.calls.clear()
    hermes.answers["session.mutate"] = chat.ChatUnavailable("revision_conflict")
    with pytest.raises(chat.Declined, match="revision_conflict"):
        hermes.command("local-root", rename)
    assert len(mutations(hermes)) == 1
    assert "session.resume" not in {name for name, _ in hermes.calls}


def test_a_popup_rename_asked_again_goes_under_the_first_tries_fence(hermes):
    """The same request, revision and session: Hermes answers its receipt for a rename that
    landed, and refuses one a newer change overtook."""
    stored(hermes, {"local-root": 9, "local-tip": 9}, ["local-root", "local-tip"])
    fence = {"request": "req-1", "revision": 2, "session": "local-root"}
    ready = []
    hermes.command("local-root", rename, fence=fence, ready=ready.append)
    assert ready == [fence]
    assert mutations(hermes) == [{"operation": "rename", "payload": {"title": "Blue"},
                                  "session_id": "local-root", "request_id": "req-1",
                                  "expected_revision": 2}]


def test_a_popup_rename_without_a_revision_on_record_renames_nothing(hermes):
    stored(hermes, {"local-root": None}, ["local-root"])
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.command("local-root", rename, ready=lambda fence: pytest.fail("no fence"))
    assert not isinstance(raised.value, (chat.NoReply, chat.Declined))
    assert mutations(hermes) == []


def test_a_popup_command_says_whether_hermes_refused_it_or_may_have_run_it(hermes):
    stored(hermes, {"local-root": 4}, ["local-root"])
    hermes.answers["session.mutate"] = chat.ChatUnavailable(
        "Title 'Blue' is already in use by session local-other")
    with pytest.raises(chat.Declined, match="already in use"):
        hermes.command("local-root", rename)
    hermes.answers["session.mutate"] = chat.NoReply("Hermes stopped answering (session.mutate)")
    with pytest.raises(chat.NoReply):
        hermes.command("local-root", rename)
    hermes.answers["session.mutate"] = chat.ChatMissing("session not found")
    with pytest.raises(chat.ChatMissing):
        hermes.command("local-root", rename)
    # No answer to the list: nothing ran.
    hermes.calls.clear()
    hermes.answers["commands.catalog"] = chat.NoReply("Hermes stopped answering (catalog)")
    with pytest.raises(chat.ChatUnavailable) as raised:
        hermes.command("local-root", rename)
    assert not isinstance(raised.value, (chat.NoReply, chat.Declined))
    assert mutations(hermes) == []


def test_clear_withdraws_the_queue_before_it_ends_the_running_or_lost_prompt(hermes):
    """Hermes starts the next queued prompt as soon as the head ends or is resolved, so the
    queue is withdrawn first: nothing queued gets to run."""
    hermes.rows = [
        {"admission_id": "typed", "status": "started", "target_session_id": "local-old"},
        {"admission_id": "board", "status": "queued", "target_session_id": "local-tip"},
        {"admission_id": "lost", "status": "unknown", "generation": 7,
         "target_session_id": "local-old"},
        {"admission_id": "later", "status": "queued", "target_session_id": "local-old"},
        {"admission_id": "done", "status": "terminal", "target_session_id": "local-old"},
    ]
    ran = []

    def end(session_id, admission_id, **_):
        row = next(r for r in hermes.rows if r["admission_id"] == admission_id)
        head = row["status"] in ("started", "unknown")
        row["status"] = "terminal"
        if head:  # like Hermes: the next queued prompt starts
            following = next((r for r in hermes.rows if r["status"] == "queued"), None)
            if following is not None:
                following["status"] = "started"
                ran.append(following["admission_id"])
        return {}

    hermes.answers["prompt.cancel"] = end
    hermes.answers["prompt.resolve_unknown"] = end
    assert hermes.clear("local-old") == []
    assert ran == []
    acted = [(m, p.get("admission_id"), p.get("execution_generation")) for m, p in hermes.calls
             if m.startswith(("prompt.", "process."))]
    # Desktop's own calls: queue remove (which interrupts a running prompt as Stop does), lost
    # prompt resolve, then /stop's process.stop.
    assert acted == [("prompt.cancel", "board", None), ("prompt.cancel", "later", None),
                     ("prompt.cancel", "typed", None), ("prompt.resolve_unknown", "lost", 7),
                     ("process.stop", None, None)]
    # The chat, then each other segment, is attached once before its prompts are cancelled.
    assert [p["session_id"] for m, p in hermes.calls if m == "session.resume"] == [
        "local-old", "local-tip"]


def test_a_stop_counts_once_hermes_took_its_calls_and_shows_the_chat_quiet(hermes):
    """Parity with Hermes' Stop: the calls acknowledged and nothing queued, running or lost.
    An interrupted turn still winding down keeps it waiting; Hermes down proves nothing."""
    hermes.rows = [{"admission_id": "stuck", "status": "started",
                    "target_session_id": "local-old"}]
    assert hermes.clear("local-old") == []  # Hermes took the calls
    verified, left = hermes.settle("local-old", [], limit=0.3)
    assert not verified and left == ["started prompt stuck"]
    hermes.rows[0]["status"] = "terminal"
    assert hermes.settle("local-old", [], limit=0.3) == (True, [])
    hermes.down = True
    assert hermes.clear("local-old")


@pytest.mark.parametrize("claimed", [True, False])
def test_a_stop_goes_back_at_once_for_a_steer_the_interrupted_turn_never_took(hermes, claimed):
    """Hermes refuses to cancel a steer in transfer (``cancel_session_input``), so the round
    sends no call for it. When the interrupted turn never took it, Hermes queues it again and
    may start it at once (``claimed``): the stop sends its call as soon as it shows, not at the
    round's end, and counts only once Hermes shows that one ended too."""
    hermes.rows = [
        {"admission_id": "head", "status": "started", "outcome": None, "generation": 1,
         "target_session_id": "local-old"},
        {"admission_id": "steer", "status": "terminal", "outcome": "steering", "generation": 1,
         "target_session_id": "local-old"},
    ]

    def cancel(session_id, admission_id):
        head, steer = hermes.rows
        if admission_id == "head":
            head.update(status="terminal", outcome="interrupted")
            steer.update(status="started" if claimed else "queued", outcome=None,
                         generation=2 if claimed else None)
        else:
            steer.update(status="terminal", outcome="interrupted" if claimed else "cancelled")
        return {}

    hermes.answers["prompt.cancel"] = cancel
    seen, withdrawn, began = [], [], time.monotonic()
    assert hermes.settle("local-old", [], limit=30, seen=seen, withdrawn=withdrawn) == (True, [])
    assert time.monotonic() - began < 2  # a round is 10 s
    assert [p["admission_id"] for m, p in hermes.calls if m == "prompt.cancel"] == [
        "head", "steer"]
    assert [(row["admission_id"], chat.fate(row)) for row in seen] == [
        ("head", "started"), ("steer", "steering"),
        ("steer", "started" if claimed else "queued")]
    assert [row["admission_id"] for row in withdrawn] == ([] if claimed else ["steer"])


def test_a_stop_leaves_alone_and_does_not_wait_for_a_prompt_it_spares(hermes):
    """An automatic stop spares what Nicky typed after it was asked for (``spare``): no stop call
    goes out for it, and it does not keep the stop from counting, queued or running."""
    hermes.rows = [
        {"admission_id": "board", "status": "started", "target_session_id": "local-old"},
        {"admission_id": "new", "status": "queued", "target_session_id": "local-old"},
    ]

    def cancel(session_id, admission_id):
        next(r for r in hermes.rows if r["admission_id"] == admission_id)["status"] = "terminal"
        return {}

    hermes.answers["prompt.cancel"] = cancel
    spare = lambda row: row["admission_id"] == "new"  # noqa: E731
    assert hermes.settle("local-old", [], limit=0.3, spare=spare) == (True, [])
    assert [p["admission_id"] for m, p in hermes.calls if m == "prompt.cancel"] == ["board"]
    hermes.rows[1]["status"] = "started"  # it runs now: still his, still not waited for
    assert hermes.settle("local-old", [], limit=0.3, spare=spare) == (True, [])


def test_a_stop_waits_for_a_prompt_that_commits_late_then_cancels_it(hermes, monkeypatch):
    """No answer came to the submit, and the chat looks quiet: that is not proof. Only once the
    prompt shows up (and is cancelled) does the stop count."""
    submit = {"request": "req-7", "epoch": 3, "admission": None}
    looks = []

    def find(session_id, request):
        looks.append(request)
        if len(looks) == 5:  # the gateway commits it now
            hermes.found["req-7"] = "late"
            hermes.rows.append({"admission_id": "late", "status": "queued",
                                "target_session_id": "local-old"})
        return hermes.found.get(request)

    def cancel(session_id, admission_id):
        hermes.rows[-1]["status"] = "terminal"
        return {}

    monkeypatch.setattr(hermes, "_find", find)
    hermes.answers["prompt.cancel"] = cancel
    assert hermes.settle("local-old", [submit], limit=5)[0]
    assert len(looks) >= 5 and hermes.rows[-1]["status"] == "terminal"
    assert ("prompt.cancel", {"session_id": "local-old", "admission_id": "late"}) in hermes.calls


def test_a_stop_with_a_submit_never_accounted_for_is_unverified(hermes):
    submit = {"request": "req-8", "epoch": 3, "admission": None}
    assert not hermes.settle("local-old", [submit], limit=0.3)[0]
    hermes.epoch += 1  # Hermes restarted: the old owner can no longer commit it
    assert hermes.settle("local-old", [submit], limit=1)[0]


def test_a_stop_while_hermes_is_down_is_unverified(hermes):
    hermes.down = True
    assert not hermes.settle("local-old", [], limit=0.3)[0]


def test_a_stop_hermes_did_not_take_is_unproven(hermes):
    """``process.stop`` (Desktop's /stop) refused: Hermes did not acknowledge the stop."""
    hermes.answers["session.resume"] = {"stored_session_id": "local-tip"}
    hermes.answers["process.stop"] = chat.ChatUnavailable("unsupported_projection")
    left = hermes.clear("local-old")
    assert left and "did not take the stop" in left[0]
    assert ("process.stop", {"session_id": "local-tip"}) in hermes.calls  # the live segment
    assert not hermes.settle("local-old", [], limit=0.2)[0]


@pytest.mark.parametrize("failure", [
    chat.ChatUnavailable("not_running"),  # refused
    chat.NoReply("Hermes stopped answering (prompt.cancel)"),  # the answer was lost
])
def test_a_stop_call_hermes_refused_keeps_the_stop_unverified_even_once_the_chat_is_quiet(
        hermes, failure):
    """Review round 8: Hermes refused (or never answered) the cancel of the running prompt,
    which then ended on its own. The chat goes quiet, but Hermes never acknowledged that stop:
    it stays unverified (gave up: Needs you with Stop), never verified by absence."""
    hermes.rows = [{"admission_id": "typed", "status": "started",
                    "target_session_id": "local-old"}]

    def cancel(session_id, admission_id):
        hermes.rows[0]["status"] = "terminal"  # it ended on its own meanwhile
        raise failure

    hermes.answers["prompt.cancel"] = cancel
    verified, left = hermes.settle("local-old", [], limit=0.3)
    assert not verified
    assert any("did not take the stop of prompt typed" in why for why in left)
    assert ("process.stop", {"session_id": "local-old"}) in hermes.calls  # the rest still sent


def test_a_refused_stop_call_does_not_keep_the_stop_from_going_back_for_a_steer(hermes):
    """Sol round 3, T1. Hermes refuses the cancel of the running turn, which ends anyway, and
    starts the steer that turn never took. The stop sends that one's call as soon as it shows,
    not at the round's end, and still reports the refusal: it is never verified."""
    hermes.rows = [
        {"admission_id": "head", "status": "started", "outcome": None, "generation": 1,
         "target_session_id": "local-old"},
        {"admission_id": "steer", "status": "terminal", "outcome": "steering", "generation": 1,
         "target_session_id": "local-old"},
    ]
    sent = {}

    def cancel(session_id, admission_id):
        head, steer = hermes.rows
        sent[admission_id] = time.monotonic()
        if admission_id == "head":
            head.update(status="terminal", outcome="completed")
            steer.update(status="started", outcome=None, generation=2)
            raise chat.ChatUnavailable("not_running")
        steer.update(status="terminal", outcome="interrupted")
        return {}

    hermes.answers["prompt.cancel"] = cancel
    seen = []
    verified, left = hermes.settle("local-old", [], limit=6, seen=seen)  # a round is 2 s
    assert not verified and left == ["Hermes did not take the stop of prompt head: not_running"]
    assert sent["steer"] - sent["head"] < 1
    assert [(row["admission_id"], chat.fate(row)) for row in seen] == [
        ("head", "started"), ("steer", "steering"), ("steer", "started")]


def test_a_stop_is_checked_against_what_hermes_showed_when_it_was_asked(hermes):
    """Sol round 3, T1. ``before`` is what Hermes showed busy at the press. A message that waited
    then and ran to its end before any round read the chat keeps the stop unverified, by name;
    one the turn took, or one a round withdrew, does not."""
    before = [
        {"admission_id": "head", "status": "started", "outcome": None, "generation": 1,
         "target_session_id": "local-old"},
        {"admission_id": "taken", "status": "terminal", "outcome": "steering", "generation": 1,
         "target_session_id": "local-old"},
        {"admission_id": "unread", "status": "terminal", "outcome": "steering", "generation": 1,
         "target_session_id": "local-old"},
    ]
    hermes.rows = [
        {**before[0], "status": "terminal", "outcome": "completed"},
        {**before[1], "outcome": "steered"},
        {**before[2], "outcome": "completed", "generation": 2},
    ]
    assert hermes.settle("local-old", [], limit=0.3) == (True, [])  # nothing to check against
    assert hermes.settle("local-old", [], limit=0.3, before=before) == (False, [
        "Hermes ran prompt unread to its end before the stop could take it back"])


def test_a_round_that_reached_no_stop_call_is_only_tried_again(hermes, monkeypatch):
    """Hermes could not be reached at all in the first round (nothing was refused): a later
    round that Hermes takes, with the chat quiet, still verifies the stop."""
    rounds = []
    gateway = hermes._gateway

    def flaky(start=False, deadline=None):
        rounds.append(deadline)
        if len(rounds) == 1:
            raise chat.ChatUnavailable("Hermes did not answer.")  # attach failed
        return gateway(start=start, deadline=deadline)

    monkeypatch.setattr(hermes, "_gateway", flaky)
    assert hermes.settle("local-old", [], limit=0.3) == (True, [])
    assert len(rounds) == 2 and ("process.stop", {"session_id": "local-old"}) in hermes.calls


def test_no_stop_call_goes_out_after_the_stop_deadline(hermes, monkeypatch):
    """Review round 8: the minute bounds the whole stop. A round that would start after it
    sends nothing, and the stop gives up."""
    hermes.rows = [{"admission_id": "stuck", "status": "started",
                    "target_session_id": "local-old"}]
    clock = [100.0]
    monkeypatch.setattr(chat.time, "monotonic", lambda: clock[0])

    def slow(session_id, admission_id):
        clock[0] += 61  # Hermes took longer than the whole stop may
        return {}

    hermes.answers["prompt.cancel"] = slow
    monkeypatch.setattr(chat.time, "sleep", lambda seconds: None)
    verified, left = hermes.settle("local-old", [], limit=60)
    assert not verified and left
    sent = [m for m, _ in hermes.calls]
    # The cancel overran the deadline: process.stop after it was never sent, nor another round.
    assert sent == ["session.resume", "prompt.cancel"]


def test_each_stop_call_gets_only_what_is_left_of_the_stop(tmp_path, socket, monkeypatch):
    """Review round 8: with a deadline, attaching, connecting and each call's wait are bounded
    by the time left, and nothing is sent once it passed."""
    seen = {}

    def hermes(home, *args, **kwargs):
        seen["attach"], seen["timeout"] = args, kwargs["timeout"]
        return types.SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
            {"url": "ws://127.0.0.1:1/x", "protocols": ["p"]}))

    monkeypatch.setattr(chat, "_hermes", hermes)
    connected = {}
    sys.modules["websockets.sync.client"].connect = (
        lambda url, **kwargs: connected.update(kwargs) or socket[0])
    socket.append(Socket([lambda sent: {"id": sent["id"], "result": {}}]))
    deadline = time.monotonic() + 2
    with chat.Chats(tmp_path)._gateway(deadline=deadline) as call:
        attach = seen["attach"]
        assert seen["timeout"] <= 2 and int(attach[attach.index("--timeout") + 1]) <= 2
        assert connected["open_timeout"] <= 2
        call("prompt.cancel", admission_id="x")
        assert socket[0].waits[0] <= 2
        with pytest.raises(chat.NoReply):
            call("prompt.cancel", admission_id="y")  # sent; no answer within what is left
        monkeypatch.setattr(chat.time, "monotonic", lambda: deadline + 1)
        with pytest.raises(chat.ChatUnavailable, match="ran out of time"):
            call("process.stop", session_id="local-old")
    assert [frame["method"] for frame in socket[0].sent] == ["prompt.cancel", "prompt.cancel"]
    with pytest.raises(chat.ChatUnavailable, match="ran out of time"):
        with chat.Chats(tmp_path)._gateway(deadline=deadline):
            pass  # past the deadline: not even attached


def test_closing_the_socket_gets_only_what_is_left_of_the_stop(tmp_path, socket):
    """Review round 9: Hermes never answers the closing handshake. Closing waits only for what
    is left of the stop (websockets' ``close_timeout``), never its own ten seconds."""
    class Hanging(Socket):
        close_timeout = 10

        def close(self):
            time.sleep(min(self.close_timeout, 5))  # as websockets waits for the handshake

    socket.append(Hanging([lambda sent: {"id": sent["id"], "result": {}}]))
    started = time.monotonic()
    with chat.Chats(tmp_path)._gateway(deadline=started + 0.3) as call:
        call("prompt.cancel", admission_id="x")
    assert time.monotonic() - started < 1


@pytest.mark.parametrize("mode, cron, single_query, refused", [
    ("manual", "deny", "approve", True),   # one-off turns looser than jobs were
    ("smart", "deny", "approve", True),
    ("manual", "deny", "deny", False),
    ("manual", "approve", "approve", False),  # the person already trusts unattended work
    ("off", "deny", "approve", False),     # nothing asks for approval anyway
])
def test_board_turns_are_never_looser_than_scheduled_jobs(mode, cron, single_query, refused):
    assert bool(chat.approval_gap(mode, cron, single_query)) is refused


def test_unreadable_approval_settings_refuse_the_turn(tmp_path, monkeypatch):
    monkeypatch.setitem(sys.modules, "agent.runtime_scope", None)  # not importable
    with pytest.raises(chat.ChatUnavailable, match="approval settings"):
        chat.Chats(tmp_path).approval_gap()


def test_approvals_are_read_under_the_profiles_own_scope(tmp_path, monkeypatch):
    bound = []

    @contextmanager
    def bind_profile_scope(home):
        bound.append(home)
        yield

    scope = types.ModuleType("agent.runtime_scope")
    scope.bind_profile_scope = bind_profile_scope
    approvals = types.ModuleType("tools.approval_context")
    approvals._get_approval_mode = lambda: "manual"
    approvals._get_cron_approval_mode = lambda: "deny"
    approvals._get_single_query_approval_mode = lambda: "approve" if bound else "deny"
    tools = types.ModuleType("tools")
    tools.approval_context = approvals
    for name, module in {"agent": types.ModuleType("agent"), "agent.runtime_scope": scope,
                         "tools": tools, "tools.approval_context": approvals}.items():
        monkeypatch.setitem(sys.modules, name, module)
    assert chat.Chats(tmp_path / "work").approval_gap()
    assert bound == [tmp_path / "work"]


class Socket:
    def __init__(self, frames):
        self.frames, self.sent, self.waits = list(frames), [], []

    def send(self, text):
        self.sent.append(json.loads(text))

    def recv(self, timeout=None):
        self.waits.append(timeout)
        if not self.frames or timeout is not None and timeout <= 0:
            raise TimeoutError
        frame = self.frames.pop(0)
        return json.dumps(frame(self.sent[-1]) if callable(frame) else frame)

    def close(self):
        pass


@pytest.fixture
def socket(tmp_path, monkeypatch):
    sockets = []
    attach = types.SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
        {"url": "ws://127.0.0.1:1/x", "protocols": ["p"]}))
    monkeypatch.setattr(chat, "_hermes", lambda home, *args, **kwargs: attach)
    client = types.ModuleType("websockets.sync.client")
    client.connect = lambda url, **kwargs: sockets[0]
    for name in ("websockets", "websockets.sync"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "websockets.sync.client", client)
    return sockets


def test_the_socket_tells_an_error_answer_from_no_answer(tmp_path, socket):
    socket.append(Socket([
        lambda sent: {"id": sent["id"], "error": {"message": "queue_full"}},
        lambda sent: {"id": sent["id"], "error": {"message": "not_found"}},
        {"method": "event", "params": {}},  # events in between are skipped
        lambda sent: {"id": sent["id"], "result": {"ok": True}},
    ]))
    with chat.Chats(tmp_path)._gateway() as call:
        with pytest.raises(chat.ChatUnavailable) as refused:
            call("prompt.submit", text="x")
        assert not isinstance(refused.value, chat.NoReply)
        with pytest.raises(chat.ChatMissing):
            call("session.resume", session_id="gone")
        assert call("session.active_list") == {"ok": True}
        with pytest.raises(chat.NoReply):
            call("prompt.submit", text="y")  # sent, never answered


def test_one_call_waits_for_its_answer_within_one_deadline(tmp_path, socket, monkeypatch):
    """Events keep arriving but the answer never does: the call gives up when its own deadline
    passes, not 60 seconds after the latest event."""
    monkeypatch.setattr(chat, "CALL_LIMIT", 0.3, raising=False)

    def chatter(sent):
        time.sleep(0.02)
        return {"method": "event", "params": {}}

    socket.append(Socket([chatter] * 200))
    started = time.monotonic()
    with chat.Chats(tmp_path)._gateway() as call, pytest.raises(chat.NoReply):
        call("prompt.cancel", admission_id="x")
    assert time.monotonic() - started < 2
    waits = socket[0].waits
    assert all(a > b for a, b in zip(waits, waits[1:], strict=False))  # time left only shrinks


def test_references_are_listed_only_where_the_chats_folder_allows(hermes):
    """``complete.path`` lists the folder Hermes roots the chat in (its policy cwd), which
    ``session.info`` names on the same connection: the caller judges that folder before
    anything is listed, and hears it with the rows."""
    hermes.answers["session.info"] = {"model": "m", "cwd": "/work/chat folder"}
    hermes.answers["complete.path"] = {"items": [{"text": "@file:a.md"}]}
    judged = []
    assert hermes.complete("local-seg", "@a", listable=lambda folder: judged.append(folder) or True
                           ) == ("/work/chat folder", [{"text": "@file:a.md"}])
    assert hermes.calls == [("session.info", {"session_id": "local-seg"}),
                            ("complete.path", {"session_id": "local-seg", "word": "@a"})]
    hermes.calls.clear()
    assert hermes.complete("local-seg", "@a", listable=lambda folder: False) == (
        "/work/chat folder", [])
    assert hermes.calls == [("session.info", {"session_id": "local-seg"})]
    for named in ({"model": "m"}, {"cwd": ""}, {"cwd": 3}, "junk"):
        hermes.answers["session.info"] = named
        hermes.complete("local-seg", "@a", listable=judged.append)
    assert judged == ["/work/chat folder", None, None, None, None]


def test_reading_the_chats_settings_never_opens_the_chat(hermes):
    """``session.resume`` opens the chat: Hermes runs its on_session_open hook, which the chat's
    next turn waits on, and asks again about a pick it asked about at a turn boundary. The pills'
    read is ``session.info``, which only reads, and the deferred slot of the chat the task holds
    (Hermes keys it by the chat's own id)."""
    hermes.answers["session.info"] = {
        "session_id": "local-seg", "model": "claude-sonnet-5-5", "provider": "anthropic",
        "reasoning_effort": "high", "reasoning_effort_wire": "max"}
    hermes.slots["local-seg"] = {"payload": {"model": "gpt-5.5", "provider": "openai-codex"},
                                 "application_id": "a"}
    assert hermes.settings("local-seg") == {
        "model": "claude-sonnet-5-5", "provider": "anthropic", "reasoning": "high",
        "wire": "max", "fast": False, "tier": None,
        "pending": {"model": "gpt-5.5", "provider": "openai-codex", "reasoning": None,
                    "confirm": None}}
    assert hermes.calls == [("session.info", {"session_id": "local-seg"})]


# -- Files and pictures with a popup message (ticket 07) -------------------------------------

PICTURE = {"kind": "image", "name": "shot.png", "filename": "shot.jpg",
           "data": "data:image/png;base64,/9j/4AAQ"}
NOTE = {"kind": "file", "name": "plan.md", "data": "data:text/markdown;base64,IyBQbGFu"}


def staging(hermes):
    hermes.lineage = lambda session_id: {"local-root", "local-old"}
    hermes.answers["image.attach_bytes"] = {
        "attached": True, "path": "/home/cache/images/upload_1.jpg", "mime": "image/jpeg",
        "name": "upload_1.jpg", "count": 1}
    hermes.answers["file.attach"] = {
        "attached": True, "name": "plan.md", "ref_text": "@file:attachments/plan.md",
        "path": "/home/attachments/plan.md", "uploaded": True}


def test_a_popup_message_stages_its_files_and_pictures_from_their_bytes_then_submits(hermes):
    """As Desktop's composer: attached first, each staged on that connection from its bytes and
    name (never a path Hermes would read), then one submit naming them: the picture as an
    explicit attachment, the file as its reference ahead of the words."""
    staging(hermes)
    seen = []
    admission = hermes.say("local-root", "Read this", "typed:key-1", ready=seen.append,
                           attachments=[NOTE, PICTURE])
    assert hermes.calls == [
        ("session.resume", {"session_id": "local-root", "omit_messages": True}),
        ("image.attach_bytes", {"session_id": "local-old", "content_base64": "/9j/4AAQ",
                                "filename": "shot.jpg"}),
        ("file.attach", {"session_id": "local-old", "name": "plan.md",
                         "data_url": NOTE["data"]}),
        ("prompt.submit", {"session_id": "local-old", "submission_id": "typed:key-1",
                           "text": "@file:attachments/plan.md\n\nRead this",
                           "attachments": [{"path": "/home/cache/images/upload_1.jpg",
                                            "mime": "image/jpeg"}]})]
    assert all("path" not in params for method, params in hermes.calls
               if method in ("image.attach_bytes", "file.attach"))
    assert seen == [{"request": "typed:key-1", "epoch": 3, "segment": "local-old",
                     "refs": ["@file:attachments/plan.md"]}]
    assert admission == "adm-1"


def test_a_picture_goes_to_hermes_as_its_bare_bytes_whatever_type_the_page_gave_it(hermes):
    """A picture is one by its bytes (``typed.checked``), but the page may know no type for it
    (an extensionless pick): its ``data:`` URL then says application/octet-stream, which Hermes
    refuses for a picture. It goes as its bare base64 bytes, named by their extension."""
    staging(hermes)
    raw = "iVBORw0KGgoAAAAAAAAAAA=="
    hermes.say("local-root", "", "typed:key-1", attachments=[
        {"kind": "image", "name": "scan", "filename": "scan.png",
         "data": f"data:application/octet-stream;base64,{raw}"}])
    assert hermes.calls[1] == ("image.attach_bytes", {
        "session_id": "local-old", "content_base64": raw, "filename": "scan.png"})


def test_a_retry_sends_the_references_its_first_try_staged(hermes):
    """Hermes names a file staged again under another name (``plan-2.md``): a retry sends the
    first try's references, so its text is the same message's. A picture's bytes are its own
    identity, so it is staged again."""
    staging(hermes)
    seen = []
    hermes.say("local-root", "", "typed:key-1", segment="local-old", ready=seen.append,
               attachments=[NOTE, PICTURE], refs=["@file:attachments/plan.md"])
    assert [method for method, _ in hermes.calls] == [
        "session.resume", "image.attach_bytes", "prompt.submit"]
    assert hermes.calls[-1][1]["text"] == "@file:attachments/plan.md"
    assert seen[0]["refs"] == ["@file:attachments/plan.md"]


def test_a_picture_alone_asks_what_it_shows_as_desktop_does(hermes):
    staging(hermes)
    hermes.say("local-root", "  ", "typed:key-1", attachments=[PICTURE])
    assert hermes.calls[-1][1]["text"] == chat.IMAGE_ONLY


def test_a_file_hermes_will_not_stage_sends_nothing(hermes):
    staging(hermes)
    seen = []
    hermes.answers["file.attach"] = chat.ChatUnavailable("invalid_params field=name")
    with pytest.raises(chat.NotAttached):
        hermes.say("local-root", "Hi", "typed:key-1", ready=seen.append, attachments=[NOTE])
    hermes.answers["image.attach_bytes"] = chat.NoReply("Hermes stopped answering")
    with pytest.raises(chat.ChatUnavailable) as raised:  # nothing was submitted
        hermes.say("local-root", "Hi", "typed:key-2", ready=seen.append, attachments=[PICTURE])
    assert not isinstance(raised.value, chat.NoReply)
    hermes.answers["image.attach_bytes"] = {"attached": False}
    with pytest.raises(chat.NotAttached):
        hermes.say("local-root", "Hi", "typed:key-3", ready=seen.append, attachments=[PICTURE])
    assert "prompt.submit" not in hermes.events and seen == []


def test_what_a_message_carries_reads_from_its_own_record():
    """Files are the references its text starts with, pictures what Hermes committed with it.
    Words that only mention a reference carry nothing."""
    prompt = {"payload": {"text": "@file:attachments/plan.md\n@file:`a b.txt`\n\nRead them",
                          "attachments_v1": {"media": [{"path": "/n/1.png", "size": 3}]}}}
    assert chat.attachments(prompt) == [{"kind": "file", "name": "plan.md"},
                                        {"kind": "file", "name": "a b.txt"}, {"kind": "image"}]
    assert chat.references(prompt["payload"]["text"]) == (
        ["@file:attachments/plan.md", "@file:`a b.txt`"], "Read them")
    assert chat.references("@file:attachments/plan.md") == (["@file:attachments/plan.md"], "")
    for words in ("See @file:x.md", "@file:x.md is broken", "Use red"):
        assert chat.attachments({"payload": {"text": words}}) == []
    assert chat.composed("Use red") == "Use red"
    assert chat.composed(" Hi ", ["@file:a.md"]) == "@file:a.md\n\nHi"
