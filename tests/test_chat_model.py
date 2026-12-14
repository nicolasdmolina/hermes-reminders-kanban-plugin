"""The model and effort of a task's Hermes chat, read and picked from its popup (task chat parity,
ticket 06): the regular chat's model and effort pills, against the stand-in Hermes.

A pick is the composer's own ``session.mutate`` on the task's chat, which changes that chat's own
settings. One made while Hermes works waits for the next turn (``deferred``), where Hermes may
still refuse it or ask to confirm it; one Hermes wants confirmed changes nothing until the token
of the warning the person saw comes back, from the chat that gave it. Hermes' chat is the only
truth, and a pick changes that chat only, as a pick in the regular chat does: the task keeps the
model it was delegated with (the one a chat made again starts on, and the card names)."""

import json
import threading
import time

import pytest
import test_execution
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import result_in_chat, start, wait_for
from test_typed import KEY, admission, observed, refused, working

from reminders_kanban import agent_settings
from reminders_kanban.api import chat_messages
from reminders_kanban.api import chat_model as route
from reminders_kanban.execution import board, chat_model, typed
from reminders_kanban.links import Links
from reminders_kanban.store import CompletionStore

world = test_execution.world
admission = admission  # the fixture, used by name

SONNET = {"model": "claude-sonnet-5-5", "provider": "anthropic"}
CODEX = {"model": "gpt-5.5", "provider": "openai-codex"}


@pytest.fixture(autouse=True)
def hermes_defaults(monkeypatch):
    """The profile's own level, as the stand-in Hermes starts a chat on it."""
    monkeypatch.setattr(agent_settings, "default_level", lambda home: "medium")


def own(world, task):
    """The task's own model on record (``tasks.launch``)."""
    launch = board.get_task(world.conn, task).launch
    return json.loads(launch) if launch else None


def held(admission, task):
    """The chat the task holds now: the one the pills' read names (``chat``)."""
    with admission.reading() as conn:
        found = board.get_task(conn, task)
    return found.session_id if found else None


def picked(admission, task, **fields):
    """A pick from the popup, which names the chat its read showed (here: the one held now)."""
    return chat_model.pick(admission, task, **{"chat": held(admission, task), **fields})


def pick_sonnet(admission, task, **extra):
    return picked(admission, task, model=SONNET["model"], provider=SONNET["provider"], **extra)


def turn_ends(world, chat_id):
    """The running turn ends; Hermes resolves a waiting pick at that boundary."""
    world.chats.finish(chat_id)
    wait_for(lambda: "started" not in world.chats.statuses(chat_id))
    time.sleep(0.05)


# -- Read --------------------------------------------------------------------------------------


def test_the_read_is_what_hermes_reports_for_the_chat(world, admission):
    task, _, chat_id = working(world)
    assert chat_model.read(admission, task) == {
        "model": "hermes-default", "provider": "nous", "reasoning": "medium", "wire": None,
        "fast": False, "tier": None, "pending": None, "default": "medium", "closed": False,
        "chat": chat_id}
    world.chats.chats[chat_id]["runtime"]["reasoning"] = None  # a chat Hermes built no agent for
    assert chat_model.read(admission, task)["reasoning"] is None  # and the task names none
    assert own(world, task) is None  # nobody picked: the task keeps following the Mac's choice


def test_where_hermes_names_no_level_the_tasks_own_stands_in(world, admission):
    task = world.control.create("op", "title", "Paint it", assignee="default",
                                launch={**SONNET, "reasoning": "high"})
    _, chat_id = start(world, task)
    world.chats.chats[chat_id]["runtime"]["reasoning"] = None
    assert chat_model.read(admission, task)["reasoning"] == "high"
    assert own(world, task) == {**SONNET, "reasoning": "high"}


def test_the_read_says_hermes_own_level_for_a_chat_that_names_none(world, admission, monkeypatch):
    # The pills show it, as Desktop's do, where neither the chat nor the task names a level.
    task, _, _ = working(world)
    monkeypatch.setattr(agent_settings, "default_level",
                        lambda home: "high" if home == admission.home else None)
    assert chat_model.read(admission, task)["default"] == "high"


def test_a_model_switched_in_the_regular_chat_shows_in_the_pills_only(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.chats[chat_id]["runtime"].update(CODEX)  # Desktop's own pills
    assert chat_model.read(admission, task)["model"] == CODEX["model"]
    assert own(world, task) is None


# -- Pick while Hermes works ---------------------------------------------------------------------


def test_a_model_picked_while_hermes_works_waits_for_the_next_turn(world, admission):
    task, _, chat_id = working(world)
    assert pick_sonnet(admission, task) == {"status": "deferred"}
    # Desktop's own pick: the model mutation on this chat.
    assert world.chats.configured == [(chat_id, "model", SONNET, None)]
    # Hermes reports it as waiting, never as the chat's model (it may still refuse it or ask to
    # confirm it then).
    now = chat_model.read(admission, task)
    assert now["model"] == "hermes-default"
    assert now["pending"] == {**SONNET, "reasoning": None, "confirm": None}
    assert own(world, task) is None
    # The running turn keeps its model; the next one starts on the pick.
    typed.send(admission, task, key=KEY, text="Also the totals")
    ran = len(world.chats.ran_on)
    world.chats.finish(chat_id)
    wait_for(lambda: len(world.chats.ran_on) > ran)
    assert world.chats.ran_on[0][1] == "hermes-default"
    assert world.chats.ran_on[-1] == (chat_id, SONNET["model"], SONNET["provider"], "medium")
    now = chat_model.read(admission, task)
    assert (now["model"], now["pending"]) == (SONNET["model"], None)
    assert own(world, task) is None


def test_a_waiting_model_hermes_refuses_at_the_boundary_is_never_the_tasks(world, admission):
    task, _, chat_id = working(world)
    world.chats.boundary_answer = "refuse"
    assert pick_sonnet(admission, task)["status"] == "deferred"
    turn_ends(world, chat_id)
    now = chat_model.read(admission, task)
    assert (now["model"], now["pending"]) == ("hermes-default", None)
    assert own(world, task) is None


def test_a_waiting_model_hermes_asks_to_confirm_is_not_applied_and_picked_again_gets_its_warning(
        world, admission):
    """Hermes asks at the turn boundary (a guarded target) and keeps the pick, unapplied, with the
    token of its question but not its words: the read names the token, so the popup can say the
    switch needs confirming. Picked again with the chat quiet, Hermes answers with its own
    warning, and only a yes to that applies the model."""
    task, _, chat_id = working(world)
    world.chats.configure_answer = "confirm"
    assert pick_sonnet(admission, task)["status"] == "deferred"
    turn_ends(world, chat_id)
    now = chat_model.read(admission, task)
    assert now["model"] == "hermes-default" and now["pending"]["model"] == SONNET["model"]
    assert now["pending"]["confirm"]
    asked = pick_sonnet(admission, task)
    assert asked["status"] == "confirm" and asked["message"] and asked["chat"] == chat_id
    assert pick_sonnet(admission, task, confirm=asked["token"], chat=chat_id) == {
        "status": "applied"}
    now = chat_model.read(admission, task)
    assert (now["model"], now["pending"]) == (SONNET["model"], None)
    assert own(world, task) is None


def test_an_effort_picked_while_hermes_works_waits_for_the_next_turn_too(world, admission):
    task, _, chat_id = working(world)
    assert picked(admission, task, reasoning="high") == {"status": "deferred"}
    assert world.chats.configured == [(chat_id, "reasoning", {"effort": "high"}, None)]
    assert chat_model.read(admission, task)["pending"] == {
        "model": None, "provider": None, "reasoning": "high", "confirm": None}
    assert own(world, task) is None
    ran = len(world.chats.ran_on)
    typed.send(admission, task, key=KEY, text="Also the totals")
    world.chats.finish(chat_id)
    wait_for(lambda: len(world.chats.ran_on) > ran)
    assert world.chats.ran_on[0][3] == "medium"
    assert world.chats.ran_on[-1] == (chat_id, "hermes-default", "nous", "high")
    assert chat_model.read(admission, task)["reasoning"] == "high"
    assert own(world, task) is None


def test_a_model_picked_at_a_level_takes_both_in_one_pick(world, admission):
    """The model menu's options on another model's row: that model at that level, in one model
    mutation (its ``reasoning`` lands in the same commit as the switch)."""
    task, _, chat_id = working(world)
    assert pick_sonnet(admission, task, reasoning="low")["status"] == "deferred"
    assert world.chats.configured == [(chat_id, "model", {**SONNET, "reasoning": "low"}, None)]
    ran = len(world.chats.ran_on)
    typed.send(admission, task, key=KEY, text="Also the totals")
    world.chats.finish(chat_id)
    wait_for(lambda: len(world.chats.ran_on) > ran)
    assert world.chats.ran_on[-1] == (chat_id, SONNET["model"], SONNET["provider"], "low")
    idle, idle_chat = result_in_chat(world)
    assert pick_sonnet(admission, idle, reasoning="xhigh") == {"status": "applied"}
    assert chat_model.read(admission, idle)["reasoning"] == "xhigh"


# -- Pick while idle ---------------------------------------------------------------------------


def test_a_model_picked_on_a_quiet_chat_applies_at_once_and_keeps_its_level(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.chats[chat_id]["runtime"]["reasoning"] = "high"
    assert pick_sonnet(admission, task) == {"status": "applied"}
    now = chat_model.read(admission, task)
    assert (now["model"], now["provider"], now["reasoning"]) == (*SONNET.values(), "high")


def test_an_effort_keeps_the_chats_model(world, admission):
    task = world.control.create("op", "title", "Paint it", assignee="default", launch=SONNET)
    _, chat_id = start(world, task)
    assert picked(admission, task, reasoning="low")["status"] == "deferred"
    turn_ends(world, chat_id)
    now = chat_model.read(admission, task)
    assert (now["model"], now["reasoning"]) == (SONNET["model"], "low")


def test_an_effort_on_a_chat_whose_model_hermes_does_not_name_goes_alone(world, admission):
    task, _, chat_id = working(world)
    world.chats.chats[chat_id]["runtime"].update(model=None, provider=None)
    assert picked(admission, task, reasoning="low") == {"status": "deferred"}
    assert world.chats.configured == [(chat_id, "reasoning", {"effort": "low"}, None)]


# -- Confirm -----------------------------------------------------------------------------------


def test_a_model_hermes_wants_confirmed_changes_nothing_until_its_token_comes_back(
        world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "confirm"
    asked = pick_sonnet(admission, task)
    assert asked == {"status": "confirm", "message": "claude-sonnet-5-5 costs more. Switch anyway?",
                     "token": asked["token"], "chat": chat_id}
    assert asked["token"]
    assert chat_model.read(admission, task)["model"] == "hermes-default"
    assert pick_sonnet(admission, task, confirm=asked["token"], chat=chat_id)["status"] == "applied"
    assert world.chats.configured == [(chat_id, "model", SONNET, None),
                                      (chat_id, "model", SONNET, asked["token"])]
    # An effort carries no token, and a token is one word.
    with refused("invalid"):
        picked(admission, task, reasoning="low", confirm=asked["token"], chat=chat_id)
    with refused("invalid"):
        pick_sonnet(admission, task, confirm="two words", chat=chat_id)
    assert len(world.chats.configured) == 2


def test_a_yes_to_a_warning_the_chat_has_moved_past_applies_nothing_and_asks_again(
        world, admission):
    """The warning was for switching from the model the chat ran on then. Another switch landed
    while the dialog was open: the yes goes back with the old token, Hermes asks again with a
    fresh one for the person to answer, and nothing is applied."""
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "confirm"
    asked = pick_sonnet(admission, task)
    world.chats.chats[chat_id]["runtime"].update(CODEX)  # the regular chat's pills meanwhile
    world.chats.chats[chat_id]["revision"] += 1
    again = pick_sonnet(admission, task, confirm=asked["token"], chat=chat_id)
    assert again["status"] == "confirm" and again["token"] not in (None, asked["token"])
    assert world.chats.chats[chat_id]["runtime"]["model"] == CODEX["model"]
    assert [confirm for *_, confirm in world.chats.configured] == [None, asked["token"]]


def test_a_check_off_after_the_warning_refuses_the_yes(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "confirm"
    asked = pick_sonnet(admission, task)
    world.chats.on_attach = lambda: world.control.checked_off(task)
    with refused("closed"):
        pick_sonnet(admission, task, confirm=asked["token"], chat=chat_id)
    world.chats.on_attach = None
    assert len(world.chats.configured) == 1
    assert world.chats.chats[chat_id]["runtime"]["model"] == "hermes-default"
    assert own(world, task) is None


# -- Refusals ----------------------------------------------------------------------------------


def test_a_checked_off_task_takes_no_pick(world, admission):
    task, chat_id = result_in_chat(world)
    world.control.checked_off(task)
    assert chat_model.read(admission, task)["closed"] is True
    with refused("closed"):
        pick_sonnet(admission, task)
    with refused("closed"):
        picked(admission, task, reasoning="low")
    assert world.chats.configured == [] and own(world, task) is None


def test_a_task_the_check_off_finished_takes_no_pick_either(world, admission):
    """Acceptance takes the check-off's mark back (the task is done): it stays closed."""
    task, chat_id = result_in_chat(world)
    world.control.checked_off(task)
    assert world.control.accept(task, checked_off=True)
    assert board.get_task(world.conn, task).status == "done"
    assert chat_model.read(admission, task)["closed"] is True
    with refused("closed"):
        pick_sonnet(admission, task)
    board.archive_task(world.conn, task)
    with refused("closed"):
        picked(admission, task, reasoning="low")
    assert world.chats.configured == [] and own(world, task) is None


def test_a_check_off_landing_while_the_pick_attaches_sends_nothing(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.on_attach = lambda: world.control.checked_off(task)
    with refused("closed"):
        pick_sonnet(admission, task)
    world.chats.on_attach = None
    assert world.chats.configured == [] and own(world, task) is None


def test_a_chat_made_again_while_the_pick_attaches_takes_nothing(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.on_attach = lambda: board.bind_chat(world.conn, task, "local-other", "conv")
    with refused("gone"):
        pick_sonnet(admission, task)
    world.chats.on_attach = None
    assert world.chats.configured == []


def test_a_task_without_a_chat_has_nothing_to_read_or_pick(world, admission):
    task = world.control.create("op", "title", "Paint it", assignee="default")
    with refused("no_chat"):
        chat_model.read(admission, task)
    with refused("no_chat"):
        pick_sonnet(admission, task, chat="local-1")
    with refused("no_chat"):
        chat_model.read(admission, "no-such-task")


@pytest.mark.parametrize("fields", [
    {},
    {"model": "claude-sonnet-5-5"},
    {"provider": "anthropic"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "reasoning": "turbo"},
    {"model": "claude-sonnet-5-5", "reasoning": "low"},
    {"model": "--global", "provider": "anthropic"},
    {"model": "claude-sonnet-5-5 --global", "provider": "anthropic"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic --global"},
    {"model": "", "provider": "anthropic"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "confirm": "", "chat": "c"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "confirm": True, "chat": "c"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "confirm": "tok", "chat": None},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "chat": None},  # names no chat
    {"reasoning": "low", "chat": None},
    {"reasoning": "low", "chat": ""},
    {"reasoning": "low", "chat": "two words"},
    {"model": "claude-sonnet-5-5", "provider": "anthropic", "confirm": "tok", "chat": ""},
    {"reasoning": "low", "confirm": "tok", "chat": "local-1"},
    {"reasoning": "show"},  # a display word: Hermes would write its global display settings
    {"reasoning": "hide"},
    {"reasoning": "--global"},
    {"reasoning": "turbo"},
])
def test_only_one_model_with_its_provider_or_one_hermes_level_is_a_pick(world, admission, fields):
    """Each names the chat the pills read, unless the case says otherwise."""
    task, chat_id = result_in_chat(world)
    with refused("invalid"):
        chat_model.pick(admission, task, **{"chat": chat_id, **fields})
    assert world.chats.configured == []


@pytest.mark.parametrize("answer, reason", [
    ("refuse", "failed"), ("lost", "unconfirmed")])
def test_what_hermes_answered_is_what_the_pick_says(world, admission, answer, reason):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = answer
    with refused(reason):
        pick_sonnet(admission, task)


def test_a_pick_whose_answer_was_lost_shows_in_the_next_read(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "lost"
    with refused("unconfirmed"):
        pick_sonnet(admission, task)
    world.chats.configure_answer = "ok"
    assert chat_model.read(admission, task)["model"] == SONNET["model"]


def test_hermes_refusal_carries_its_words(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "refuse"
    with pytest.raises(typed.Refused) as raised:
        pick_sonnet(admission, task)
    assert (raised.value.reason, raised.value.message) == ("failed", "model switch failed")


def test_a_deleted_chat_or_hermes_down_says_so(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.down = True
    with refused("unavailable"):
        pick_sonnet(admission, task)
    with refused("unavailable"):
        chat_model.read(admission, task)
    world.chats.down = False
    world.chats.delete(chat_id)
    with refused("gone"):
        pick_sonnet(admission, task)
    with refused("gone"):
        chat_model.read(admission, task)
    assert world.chats.configured == []


def test_every_pick_is_one_of_the_chats_own_settings(world, admission):
    """Never Hermes' default: only the chat's model and reasoning mutations are ever sent, with
    nothing in them but the pick."""
    task, chat_id = result_in_chat(world)
    pick_sonnet(admission, task)
    picked(admission, task, reasoning="minimal")
    picked(admission, task, **CODEX)
    assert [(chat, operation, payload) for chat, operation, payload, _
            in world.chats.configured] == [
        (chat_id, "model", SONNET), (chat_id, "reasoning", {"effort": "minimal"}),
        (chat_id, "model", CODEX)]


def test_a_pick_waits_for_the_boards_lock(world, admission):
    task, chat_id = result_in_chat(world)
    done = []
    with admission.serialized():
        thread = threading.Thread(target=lambda: done.append(pick_sonnet(admission, task)))
        thread.start()
        time.sleep(0.2)
        assert world.chats.configured == []
    thread.join(5)
    assert done and world.chats.configured


# -- Speed (ticket 09) -------------------------------------------------------------------------


def test_a_speed_is_that_chats_own_and_shows_in_the_next_read(world, admission):
    """Desktop's Fast switch: Hermes keeps the tier on the chat's session for its next turns,
    never in its settings, and the read says it back."""
    task, chat_id = result_in_chat(world)
    world.chats.fast_models = {"hermes-default"}
    assert picked(admission, task, speed="fast") == {"status": "applied"}
    read = chat_model.read(admission, task)
    assert (read["fast"], read["tier"]) == (True, "priority")
    assert picked(admission, task, speed="ultrafast") == {"status": "applied"}
    assert chat_model.read(admission, task)["tier"] == "ultrafast"
    assert picked(admission, task, speed="normal") == {"status": "applied"}
    read = chat_model.read(admission, task)
    assert (read["fast"], read["tier"]) == (False, None)
    assert world.chats.speeds == [(chat_id, "fast", "fast"), (chat_id, "fast", "ultrafast"),
                                  (chat_id, "fast", "normal")]
    # Nothing else: no model or effort mutation, and the task keeps what it was delegated with.
    assert world.chats.configured == [] and own(world, task) is None


def test_a_fast_speed_the_chats_route_does_not_support_is_refused_by_hermes(world, admission):
    task, chat_id = result_in_chat(world)
    with pytest.raises(typed.Refused) as raised:
        picked(admission, task, speed="fast")
    assert (raised.value.reason, raised.value.message) == ("failed", "fast_unavailable")
    assert chat_model.read(admission, task)["fast"] is False
    assert picked(admission, task, speed="normal") == {"status": "applied"}


@pytest.mark.parametrize("fields", [
    {"speed": "priority"}, {"speed": "toggle"}, {"speed": "status"}, {"speed": ""},
    {"speed": "fast", "reasoning": "low"}, {"speed": "fast", **SONNET},
    {"speed": "fast", "confirm": "tok"}, {"speed": "fast", "chat": None},
    {"speed": "fast", "chat": "two words"}])
def test_a_speed_is_one_of_hermes_tiers_alone_for_the_chat_the_read_named(
        world, admission, fields):
    task, chat_id = result_in_chat(world)
    with refused("invalid"):
        chat_model.pick(admission, task, **{"chat": chat_id, **fields})
    assert world.chats.speeds == [] and world.chats.configured == []


def test_a_speed_is_refused_where_a_pick_is(world, admission):
    task, chat_id = result_in_chat(world)
    with refused("gone"):
        chat_model.pick(admission, task, chat="local-other", speed="fast")
    world.chats.speed_answer = "lost"
    world.chats.fast_models = {"hermes-default"}
    with refused("unconfirmed"):
        picked(admission, task, speed="fast")
    world.chats.speed_answer = "ok"
    world.chats.on_attach = lambda: world.control.checked_off(task)
    with refused("closed"):
        picked(admission, task, speed="normal")
    world.chats.on_attach = None
    with refused("closed"):
        picked(admission, task, speed="normal")
    assert world.chats.speeds == [(chat_id, "fast", "fast")]


# -- The card's row ----------------------------------------------------------------------------


def delegated(home, name, rows):
    store = CompletionStore(home / "reminders-kanban" / name)
    with store.connection() as db:
        db.execute("CREATE TABLE IF NOT EXISTS delegated (source TEXT PRIMARY KEY, state TEXT)")
        for key, row in rows.items():
            db.execute("INSERT INTO delegated VALUES (?, ?)", (key, json.dumps(row)))
        db.commit()
    return store


def stored(store):
    with store.connection() as db:
        return {k: json.loads(v) for k, v in db.execute("SELECT source, state FROM delegated")}


# -- Routes ------------------------------------------------------------------------------------


@pytest.fixture
def routes(tmp_path, monkeypatch):
    owner, link = Links(tmp_path).bind("r", "o", "b", "t", "default")
    calls = []
    app = FastAPI()
    app.include_router(route.router)
    monkeypatch.setattr(chat_messages, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(chat_messages, "observe",
                        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}))

    class Fake:
        home = tmp_path

    monkeypatch.setattr(chat_messages, "Admission", lambda home: Fake())

    def read(admission, task_id):
        calls.append(("read", task_id))
        return {"model": "m", "provider": "p", "reasoning": "low", "wire": None,
                "pending": None, "closed": False}

    def pick(admission, task_id, **fields):
        calls.append(("pick", task_id, fields))
        return {"status": "applied"}

    monkeypatch.setattr(chat_model, "read", read)
    monkeypatch.setattr(chat_model, "pick", pick)
    return TestClient(app), owner, link, calls


def test_the_routes_act_only_on_the_resolved_task(routes):
    client, owner, link, calls = routes
    base = f"/task-links/{owner}/{link}/chat/model"
    response = client.get(base)
    assert response.json() == {"status": "resolved", "settings": {
        "model": "m", "provider": "p", "reasoning": "low", "wire": None, "pending": None,
        "closed": False}}
    assert response.headers["cache-control"] == "no-store"
    picked = client.post(base, json={**SONNET, "confirm": "tok-1", "chat": "local-1"})
    assert picked.json() == {"status": "applied"}
    assert calls == [("read", "t"), ("pick", "t", {**SONNET, "reasoning": None,
                                                   "confirm": "tok-1", "chat": "local-1",
                                                   "speed": None})]
    assert client.post(base, json={"speed": "fast", "chat": "local-1"}).json() == {
        "status": "applied"}
    assert calls.pop() == ("pick", "t", {"model": None, "provider": None, "reasoning": None,
                                         "confirm": None, "chat": "local-1", "speed": "fast"})
    assert client.post(base, json={"speed": True, "chat": "local-1"}).status_code == 422
    # A yes names the chat that asked only to be refused if the task holds another: nothing in
    # the request picks a chat or a scope, and another owner or link reaches nothing.
    assert client.post(base, json={**SONNET, "session_id": "x"}).status_code == 422
    assert client.post(base, json={**SONNET, "scope": "global"}).status_code == 422
    assert client.post(base, json={"model": 3, "provider": "p"}).status_code == 422
    assert client.post(base, json={**SONNET, "confirm": True}).status_code == 422
    assert client.post(base, json={**SONNET, "confirm": "t", "chat": 3}).status_code == 422
    assert client.get(f"/task-links/other/{link}/chat/model").json()["status"] != "resolved"
    assert client.get(f"/task-links/{owner}/nope/chat/model").json()["status"] != "resolved"
    assert len(calls) == 2


def test_a_refused_pick_says_why(routes, monkeypatch):
    client, owner, link, calls = routes

    def pick(admission, task_id, **fields):
        raise typed.Refused("failed", "model switch failed")

    monkeypatch.setattr(chat_model, "pick", pick)
    answer = client.post(f"/task-links/{owner}/{link}/chat/model", json=SONNET).json()
    assert answer == {"status": "refused", "reason": "failed", "message": "model switch failed"}


# -- The chat that asked, and the task's own model ---------------------------------------------


def delegated_result(world, launch):
    """A task delegated with its own model whose attempt handed back a result, settled."""
    from test_execution import hand, running, settle

    from reminders_kanban.execution import tools

    task = world.control.create("op", "title", "Paint it", assignee="default", launch=launch)
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert hand(world, tools.FINISH, chat_id, "Blue")["ok"]
    settle(world, task)
    return task, chat_id


def popup_route(monkeypatch, admission, task):
    """The popup's route for this task, over the real board."""
    owner, link = Links(admission.home).bind("r", "o", "b", task, "default")
    app = FastAPI()
    app.include_router(route.router)
    monkeypatch.setattr(chat_messages, "profile_home", lambda: admission.home)
    monkeypatch.setattr(chat_messages, "observe",
                        lambda **kw: observed()(**{k: v for k, v in kw.items() if k != "home"}))
    monkeypatch.setattr(chat_messages, "Admission", lambda at: admission)
    return TestClient(app), f"/task-links/{owner}/{link}/chat/model"


def test_a_pick_changes_that_chat_only_and_the_task_keeps_the_model_it_was_delegated_with(
        world, admission, monkeypatch):
    """As a pick in the regular chat: the card and a chat made again for the task keep the model
    it was delegated with."""
    delegated_with = {**CODEX, "reasoning": "high"}
    task, chat_id = delegated_result(world, delegated_with)
    store = delegated(admission.home, "delegation.sqlite3", {
        "rem-1": {"key": "a", "task_id": task, "status": "result", "launch": delegated_with}})
    client, base = popup_route(monkeypatch, admission, task)
    assert client.post(base, json={**SONNET, "chat": chat_id}).json() == {"status": "applied"}
    assert client.post(base, json={"reasoning": "low", "chat": chat_id}).json() == {
        "status": "applied"}
    now = client.get(base).json()["settings"]
    assert (now["model"], now["reasoning"]) == (SONNET["model"], "low")
    assert world.chats.chats[chat_id]["runtime"]["model"] == SONNET["model"]
    assert own(world, task) == delegated_with
    assert stored(store)["rem-1"]["launch"] == delegated_with
    world.chats.delete(chat_id)
    assert world.control.request_changes(task, "changes", "Make it green")
    start(world, task)
    assert world.chats.launches[-1] == (None, delegated_with)


def test_a_yes_goes_only_to_the_chat_whose_warning_it_answers(world, admission):
    """The warning came from the chat the task held then, and the yes names that chat. A chat made
    again for the task since takes nothing from it."""
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "confirm"
    asked = pick_sonnet(admission, task)
    assert asked["chat"] == chat_id
    world.chats.delete(chat_id)
    assert world.control.request_changes(task, "changes", "Make it green")
    _, again = start(world, task)
    assert again != chat_id
    with refused("gone"):
        pick_sonnet(admission, task, confirm=asked["token"], chat=chat_id)
    assert [chat for chat, *_ in world.chats.configured] == [chat_id]
    assert world.chats.chats[again]["runtime"]["model"] == "hermes-default"


def test_a_yes_that_names_no_chat_is_no_pick(world, admission):
    task, chat_id = result_in_chat(world)
    world.chats.configure_answer = "confirm"
    asked = pick_sonnet(admission, task)
    with refused("invalid"):
        pick_sonnet(admission, task, confirm=asked["token"], chat=None)
    with refused("invalid"):
        pick_sonnet(admission, task, confirm=asked["token"], chat="two words")
    assert len(world.chats.configured) == 1
    assert world.chats.chats[chat_id]["runtime"]["model"] == "hermes-default"


def test_every_pick_names_the_chat_its_read_showed_and_a_chat_made_again_takes_nothing(
        world, admission, monkeypatch):
    """The model menu stays open while the task's chat is made again: what it sends names the
    chat the pills read, so the new chat takes nothing from it, a first pick included, and a pick
    that names no chat is no pick."""
    task, chat_id = result_in_chat(world)
    client, base = popup_route(monkeypatch, admission, task)
    shown = client.get(base).json()["settings"]
    assert shown["chat"] == chat_id
    world.chats.delete(chat_id)
    assert world.control.request_changes(task, "changes", "Make it green")
    _, again = start(world, task)
    assert again != chat_id
    for body in (SONNET, {"reasoning": "low"}, {**SONNET, "reasoning": "high"}):
        assert client.post(base, json={**body, "chat": shown["chat"]}).json() == {
            "status": "refused", "reason": "gone"}
        assert client.post(base, json=body).json() == {"status": "refused", "reason": "invalid"}
    assert world.chats.configured == []
    assert client.get(base).json()["settings"]["chat"] == again
