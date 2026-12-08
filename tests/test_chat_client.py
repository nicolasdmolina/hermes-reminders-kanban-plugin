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

    @contextmanager
    def _gateway(self, start=False, deadline=None):
        if self.down:
            raise chat.ChatUnavailable("Hermes did not answer.")

        def call(method, **params):
            if deadline is not None and time.monotonic() >= deadline:
                raise chat.ChatUnavailable("the stop ran out of time")  # as the real one: unsent
            self.calls.append((method, params))
            self.events.append(method)
            answer = self.answers.get(method, {})
            if isinstance(answer, Exception):
                raise answer
            if callable(answer):
                return answer(**params)
            return answer

        yield call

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


def test_on_hermes_0_23_1_approvals_are_read_as_its_gateway_binds_a_turn(tmp_path, monkeypatch):
    work = tmp_path / "work"
    bound, hydrated = {}, []

    def setter(key):
        def bind(value, **stamp):
            bound[key] = (value, stamp)
            return key
        return bind

    secrets = types.ModuleType("agent.secret_scope")
    secrets.set_secret_scope, secrets.reset_secret_scope = setter("secrets"), bound.pop
    constants = types.ModuleType("hermes_constants")
    constants.set_hermes_home_override = setter("home")
    constants.reset_hermes_home_override = bound.pop
    loader = types.ModuleType("hermes_cli.env_loader")
    loader.hydrate_profile_secret_sources = lambda home: hydrated.append((home, dict(bound)))
    launch = types.ModuleType("tui_gateway.launch_profile_policy")
    launch.owner_secret_scope = lambda home: {"from": home}
    profile = {"home": (str(work), {}), "secrets": ({"from": work}, {"profile_home": str(work)})}
    approvals = types.ModuleType("tools.approval_context")
    approvals._get_approval_mode = lambda: "manual"
    approvals._get_cron_approval_mode = lambda: "deny"
    approvals._get_single_query_approval_mode = lambda: "approve" if bound == profile else "deny"
    tools = types.ModuleType("tools")
    tools.approval_context = approvals
    for name, module in {"agent": types.ModuleType("agent"), "agent.runtime_scope": None,
                         "agent.secret_scope": secrets, "hermes_constants": constants,
                         "hermes_cli": types.ModuleType("hermes_cli"),
                         "hermes_cli.env_loader": loader,
                         "tui_gateway": types.ModuleType("tui_gateway"),
                         "tui_gateway.launch_profile_policy": launch,
                         "tools": tools, "tools.approval_context": approvals}.items():
        monkeypatch.setitem(sys.modules, name, module)
    assert chat.Chats(work).approval_gap()
    assert hydrated == [(work, {"home": (str(work), {})})]  # external secrets under its home
    assert bound == {}  # both undone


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
