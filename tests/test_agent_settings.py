import copy
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_chat_client import Socket
from test_chat_client import hermes as hermes
from test_chat_client import socket as socket
from test_delegation import setup as setup
from test_execution import hand, running, settle, start
from test_execution import world as world

from reminders_kanban import agent_settings
from reminders_kanban.api import agent_settings as route
from reminders_kanban.api.preview import profile_home
from reminders_kanban.execution import board, chat, tools
from reminders_kanban.execution.runner import PendingChat

SHARED = json.loads(
    (Path(__file__).parent.parent / "ui/test/fixtures/model-availability.json").read_text())


def test_defaults_then_each_change_merges_into_this_macs_plugin_state(tmp_path):
    assert agent_settings.read(tmp_path) == agent_settings.DEFAULTS
    agent_settings.save(tmp_path, {"pickup_lists": ["a", "a", "b"]})
    saved = agent_settings.save(tmp_path, {"model": {"model": " m ", "provider": "p"}})
    assert saved == {"pickup_lists": ["a", "b"], "model": {"model": "m", "provider": "p"},
                     "reasoning": None}
    assert agent_settings.save(tmp_path, {"model": None, "reasoning": "high"})["model"] is None
    assert json.loads((tmp_path / agent_settings.FILE).read_text())["reasoning"] == "high"
    assert not (tmp_path / "config.yaml").exists()


@pytest.mark.parametrize("patch", [
    {"pickup_lists": "a"}, {"pickup_lists": [""]}, {"model": {"model": ""}},
    {"model": {"model": "m", "extra": 1}}, {"reasoning": "huge"}, {"colour": "red"},
])
def test_a_setting_the_plugin_does_not_save_is_refused_and_nothing_changes(tmp_path, patch):
    agent_settings.save(tmp_path, {"reasoning": "low"})
    with pytest.raises(agent_settings.Invalid):
        agent_settings.save(tmp_path, patch)
    assert agent_settings.read(tmp_path)["reasoning"] == "low"


def test_an_unreadable_file_is_the_defaults_only_where_that_widens_nothing(tmp_path):
    (tmp_path / "reminders-kanban").mkdir()
    (tmp_path / agent_settings.FILE).write_text("{not json")
    assert agent_settings.read(tmp_path) == agent_settings.DEFAULTS
    with pytest.raises(agent_settings.Unreadable):
        agent_settings.read(tmp_path, strict=True)
    with pytest.raises(agent_settings.Unreadable):
        agent_settings.save(tmp_path, {"reasoning": "low"})


def client(home):
    app = FastAPI()
    app.include_router(route.router)
    app.dependency_overrides[profile_home] = lambda: home
    return TestClient(app)


def test_the_route_saves_and_a_failed_save_says_so_without_changing_anything(tmp_path):
    http = client(tmp_path)
    assert http.get("/agent-settings").json() == {"status": "ok", **agent_settings.DEFAULTS}
    answer = http.post("/agent-settings", json={"pickup_lists": []}).json()
    assert answer["status"] == "ok" and answer["pickup_lists"] == []
    assert http.post("/agent-settings", json={"reasoning": 3}).json()["status"] == "attention"
    folder = tmp_path / "reminders-kanban"
    folder.chmod(0o500)
    try:
        answer = http.post("/agent-settings", json={"pickup_lists": None}).json()
    finally:
        folder.chmod(0o700)
    assert answer == {"status": "failed", "reason": "persistence_failed"}
    assert http.get("/agent-settings").json()["pickup_lists"] == []
    assert client(None).get("/agent-settings").json()["status"] == "setup_required"


def test_reasoning_levels_come_from_hermes_route_clamp(tmp_path, monkeypatch):
    import sys
    import types

    module = types.ModuleType("agent.reasoning_effort")
    module.route_supported_efforts = lambda provider, model: (
        ("low", "medium", "high") if provider == "openai-codex" else ("none", "low", "max"))
    module.clamp_effort = lambda effort, supported: effort if effort in supported else "high"
    monkeypatch.setitem(sys.modules, "agent", types.ModuleType("agent"))
    monkeypatch.setitem(sys.modules, "agent.reasoning_effort", module)
    answer = client(tmp_path).get("/agent-settings/efforts",
                                  params={"provider": "openai-codex", "model": "gpt"}).json()
    assert answer == {"status": "ok", "efforts": ["low", "medium", "high"]}
    assert agent_settings.clamp("max", "openai-codex", "gpt") == "high"


def test_one_request_answers_the_levels_of_every_model_asked(tmp_path, monkeypatch):
    import sys
    from types import SimpleNamespace

    def supported(provider, model, api_mode=None, base_url=None):
        if model == "broken":
            raise RuntimeError("no such route")
        return ("low", "high") if provider == "lab" else ("none", "max")

    routes = []
    monkeypatch.setattr(agent_settings, "_route_options",
                        lambda home, provider: routes.append(provider) or {})
    monkeypatch.setitem(sys.modules, "agent", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "agent.reasoning_effort", SimpleNamespace(
        route_supported_efforts=supported))
    asked = [{"provider": "lab", "model": "a"}, {"provider": "lab", "model": "broken"},
             {"provider": "other", "model": "b"}, {"provider": "lab", "model": "c"}]
    answer = client(tmp_path).post("/agent-settings/efforts", json={"models": asked}).json()
    assert answer == {"status": "ok", "efforts": [
        ["low", "high"], None, ["none", "max"], ["low", "high"]]}
    assert routes == ["lab", "other"]


@pytest.mark.parametrize("asked", [
    {}, {"models": "lab/a"}, {"models": ["lab/a"]}, {"models": [{"provider": "lab"}]},
    {"models": [{"provider": 1, "model": "a"}]},
])
def test_a_malformed_ask_for_many_levels_is_refused(tmp_path, asked):
    answer = client(tmp_path).post("/agent-settings/efforts", json=asked).json()
    assert answer == {"status": "attention", "reason": "invalid_request"}
    unset = client(None).post("/agent-settings/efforts", json=asked).json()
    assert unset["status"] == "setup_required"


@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda c: json.dumps(c["model"]))
def test_one_availability_rule_shared_with_the_ui(case):
    assert agent_settings.available(SHARED["catalog"], case["model"]) is case["available"]


@pytest.mark.parametrize("providers", [
    None, 1, [{"slug": "anthropic", "models": True}],
    [{"slug": "anthropic", "models": ["m"], "unavailable_models": 1}],
])
def test_unreadable_catalog_shapes_start_the_task_on_the_default(hermes, providers):
    accepts(hermes, catalog={"providers": providers})
    hermes.begin("Paint", title="Paint", launch={
        "model": "m", "provider": "anthropic", "reasoning": "max"})
    (created,) = creates(hermes)
    assert not {"model", "provider", "reasoning"} & set(created)


def test_effort_lookup_and_new_chat_use_the_same_profile_route(tmp_path, monkeypatch):
    import sys
    from types import SimpleNamespace

    def supported(provider, model, api_mode=None, base_url=None):
        assert (provider, model, base_url) == ("openai-codex", "gpt-6-astra", None)
        return ("max", "ultra") if api_mode == "codex_app_server" else ("max",)

    monkeypatch.setattr(agent_settings, "_route_options", lambda home, provider: {
        "api_mode": "codex_app_server" if home == tmp_path else None, "base_url": None})
    monkeypatch.setitem(sys.modules, "agent", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "agent.reasoning_effort", SimpleNamespace(
        route_supported_efforts=supported,
        clamp_effort=lambda effort, levels: effort if effort in levels else levels[-1]))
    assert client(tmp_path).get("/agent-settings/efforts", params={
        "provider": "openai-codex", "model": "gpt-6-astra"}).json()["efforts"] == ["max", "ultra"]
    assert agent_settings.clamp("ultra", "openai-codex", "gpt-6-astra", home=tmp_path) == "ultra"
    assert agent_settings.clamp("ultra", "openai-codex", "gpt-6-astra",
                                home=tmp_path / "other") == "max"


@pytest.mark.parametrize("written, level", [
    ("high", "high"), (" Ultra ", "ultra"), ("none", "none"), (False, "none"), ("false", "none"),
    ("disabled", "none"), ("", None), (None, None), ("turbo", None), (3, None)])
def test_hermes_own_level_is_its_config_read_the_way_desktop_reads_it(tmp_path, monkeypatch,
                                                                      written, level):
    import sys
    from types import SimpleNamespace

    homes = []
    monkeypatch.setitem(sys.modules, "hermes_constants", SimpleNamespace(
        set_hermes_home_override=lambda home: homes.append(home) or "token",
        reset_hermes_home_override=lambda token: homes.append(token)))
    monkeypatch.setitem(sys.modules, "hermes_cli", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "hermes_cli.config", SimpleNamespace(
        load_config_readonly=lambda: {"agent": {"reasoning_effort": written}}))
    assert agent_settings.default_level(tmp_path) == level
    assert homes == [tmp_path, "token"]  # read from this profile, and the override undone


def test_without_hermes_there_is_no_own_level(tmp_path, monkeypatch):
    import sys

    monkeypatch.setitem(sys.modules, "hermes_cli.config", None)  # import fails
    assert agent_settings.default_level(tmp_path) is None


CATALOG = SHARED["catalog"]
SONNET = {"model": "claude-sonnet-5-5", "provider": "anthropic"}
ALL = ["title", "cwd", "source", "model", "provider", "reasoning"]


def accepts(hermes, parameters=ALL, catalog=CATALOG):
    hermes.answers["runtime.describe"] = {"session_create": {"parameters": parameters}}
    hermes.answers["model.options"] = catalog


def creates(hermes):
    return [params for method, params in hermes.calls if method == "session.create"]


def test_a_new_chat_starts_on_the_chosen_model_and_reasoning(hermes):
    accepts(hermes)
    hermes.begin("Paint", title="Paint", launch={**SONNET, "reasoning": "high"})
    (create,) = creates(hermes)
    assert (create["model"], create["provider"], create["reasoning"]) == (
        "claude-sonnet-5-5", "anthropic", "high")
    assert ("model.options", {"_limit": chat.CATALOG_LIMIT, "explicit_only": True}) in hermes.calls


def test_a_turn_in_an_existing_chat_never_sends_them(hermes):
    accepts(hermes)
    hermes.begin("Use red", session_id="local-old", launch={**SONNET, "reasoning": "high"})
    assert [m for m, _ in hermes.calls] == ["session.resume", "prompt.submit"]
    assert all("model" not in p and "reasoning" not in p for _, p in hermes.calls)


@pytest.mark.parametrize("why", ["gone", "unreadable", "not_listed_in_catalog"])
def test_a_model_hermes_no_longer_lists_starts_on_the_default(hermes, why):
    accepts(hermes)
    launch = {**SONNET, "reasoning": "high"}
    if why == "gone":
        launch = {"model": "claude-opus-5-5", "provider": "anthropic", "reasoning": "high"}
    elif why == "unreadable":
        hermes.answers["model.options"] = chat.ChatUnavailable("invalid_params")
    else:
        hermes.answers["model.options"] = {"providers": []}
    hermes.begin("Paint", title="Paint", launch=launch)
    (create,) = creates(hermes)
    assert not {"model", "provider", "reasoning"} & set(create)


def test_reasoning_alone_applies_to_the_hermes_default(hermes):
    accepts(hermes)
    hermes.begin("Paint", title="Paint", launch={"reasoning": "low"})
    (create,) = creates(hermes)
    assert create["reasoning"] == "low" and "model" not in create
    assert "model.options" not in [m for m, _ in hermes.calls]


def test_an_older_gateway_gets_none_of_them_and_the_task_still_starts(hermes):
    accepts(hermes, parameters=["title", "cwd", "source"])
    turn = hermes.begin("Paint", title="Paint", launch={**SONNET, "reasoning": "high"})
    (create,) = creates(hermes)
    assert not {"model", "provider", "reasoning"} & set(create)
    assert turn.admission == "adm-1"


def test_a_refused_model_retries_once_on_the_default(hermes):
    accepts(hermes)
    answers = iter([chat.ChatUnavailable("invalid_params field=model"),
                    {"stored_session_id": "local-new"}])

    def create(**params):
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    hermes.answers["session.create"] = create
    turn = hermes.begin("Paint", title="Paint", launch=SONNET)
    first, second = creates(hermes)
    assert first["model"] == "claude-sonnet-5-5" and "model" not in second
    assert turn.session_id == "local-new"


def test_any_other_create_refusal_is_not_retried(hermes):
    accepts(hermes)
    hermes.answers["session.create"] = chat.ChatUnavailable("invalid_params field=cwd")
    with pytest.raises(chat.ChatUnavailable):
        hermes.begin("Paint", title="Paint", launch=SONNET)
    assert len(creates(hermes)) == 1


@pytest.mark.parametrize("fallback", [False, True])
def test_pickup_replays_the_exact_creation_after_a_lost_answer(hermes, tmp_path, fallback):
    accepts(hermes)
    answers = [chat.ChatUnavailable("invalid_params field=model")] if fallback else []
    answers.append(chat.NoReply("lost session.create reply"))

    def lost(**_):
        raise answers.pop(0)

    hermes.answers["session.create"] = lost
    path = board.path_for(tmp_path)
    with board.connect_closing(path) as conn:
        with pytest.raises(chat.NoReply):
            hermes.begin("First task", title="Ready", launch=SONNET,
                         creation=PendingChat(conn, "task", None))
    frozen = creates(hermes)[-1]
    assert ("model" in frozen) is not fallback
    hermes.answers["session.create"] = {"stored_session_id": "original-chat"}
    with board.connect_closing(path) as conn:
        saved, = conn.execute("SELECT request FROM rk_pending_chat WHERE task_id='task'").fetchone()
        turn = hermes.begin("First task", title="Changed", launch={"reasoning": "low"},
                            creation=PendingChat(conn, "task", json.loads(saved)))
    assert creates(hermes)[-1] == frozen and turn.session_id == "original-chat"
    assert hermes.events.count("prompt.submit") == 1


def test_the_socket_names_the_field_hermes_refused(tmp_path, socket):
    socket.append(Socket([lambda sent: {"id": sent["id"], "error": {
        "code": 4001, "message": "invalid_params",
        "data": {"reason": "invalid_params", "field": "model", "detail": "x"}}}]))
    with chat.Chats(tmp_path)._gateway() as call, pytest.raises(chat.ChatUnavailable) as refused:
        call("session.create", model="x")
    assert str(refused.value) == "invalid_params field=model"


def test_the_runner_sends_this_macs_choice_only_when_it_creates_the_chat(world):
    agent_settings.save(world.home, {"model": SONNET, "reasoning": "high"})
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert world.chats.launches == [(None, {**SONNET, "reasoning": "high"})]
    assert hand(world, tools.ASK, chat_id, "Which blue?")["ok"]
    world.control.comment(task, "answer", "Navy")
    settle(world, task)
    agent_settings.save(world.home, {"model": None, "reasoning": "low"})
    assert world.control.resume(task)
    start(world, task)
    assert world.chats.launches[1] == (chat_id, None)


def test_a_settings_problem_never_stops_a_task_starting(world, monkeypatch):
    monkeypatch.setattr(agent_settings, "launch", lambda home: 1 / 0)
    task = world.control.create("op", "title", "Paint it", assignee="default")
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert world.chats.launches == [(None, None)]


def test_a_model_picked_for_one_task_replaces_this_macs_when_its_chat_is_created(world):
    agent_settings.save(world.home, {"model": {"model": "claude-opus-5-5", "provider": "anthropic"},
                                     "reasoning": "high"})
    task = world.control.create("op", "title", "Paint it", assignee="default", launch=SONNET)
    _, chat_id = start(world, task)
    running(world, chat_id)
    # This Mac's reasoning still applies: the task named a model only.
    assert world.chats.launches == [(None, {**SONNET, "reasoning": "high"})]
    assert world.control.create("op", "title", "Paint it", assignee="default") == task


@pytest.mark.parametrize("picked, sent", [("low", {"reasoning": "low"}), (None, {})])
def test_a_tasks_own_reasoning_replaces_this_macs(world, picked, sent):
    agent_settings.save(world.home, {"reasoning": "high"})
    task = world.control.create("op", "title", "Paint it", assignee="default",
                                launch={**SONNET, "reasoning": picked})
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert world.chats.launches == [(None, {**SONNET, **sent})]


def test_a_tasks_model_still_starts_it_when_this_macs_settings_fail(world, monkeypatch):
    monkeypatch.setattr(agent_settings, "launch", lambda home, task=None: 1 / 0)
    task = world.control.create("op", "title", "Paint it", assignee="default", launch=SONNET)
    _, chat_id = start(world, task)
    running(world, chat_id)
    assert world.chats.launches == [(None, SONNET)]


def test_a_store_made_before_tasks_had_their_own_model_still_opens(tmp_path):
    path = board.path_for(tmp_path)
    with board.connect_closing(path) as conn:
        conn.execute("ALTER TABLE tasks DROP COLUMN launch")
    with board.connect_closing(path) as conn:
        task = board.create_task(conn, title="Paint", body="Blue", assignee="default",
                                 idempotency_key="k", launch=SONNET)
        assert json.loads(board.get_task(conn, task).launch) == SONNET


def delegation_client(service):
    from reminders_kanban.api import delegation

    app = FastAPI()
    app.include_router(delegation.router)
    app.dependency_overrides[delegation.service] = lambda: service
    return TestClient(app)


def test_delegate_carries_the_model_picked_for_that_task(setup):
    service, source, owner, _ = setup
    service.apply("activate")
    body = dict(action="ready", expected=copy.deepcopy(source.rows[0]),
                launch={"model": " claude-sonnet-5-5 ", "provider": "anthropic"})
    answer = delegation_client(service).post("/delegation/actions", json=body).json()
    assert answer["status"] == "ok", answer
    assert answer["tasks"][0]["launch"] == SONNET and owner.created["launch"] == SONNET
    assert service.preview()["tasks"][0]["launch"] == SONNET


def test_delegate_without_a_pick_records_none(setup):
    service, source, owner, _ = setup
    service.apply("activate")
    service.apply("ready", expected=copy.deepcopy(source.rows[0]))
    assert "launch" not in service.preview()["tasks"][0] and "launch" not in owner.created


@pytest.mark.parametrize("body, reason", [
    (dict(action="ready", launch={"provider": "anthropic"}), "launch must be"),
    (dict(action="ready", launch="claude-sonnet-5-5"), "launch must be"),
    (dict(action="ready", launch={"model": "claude-sonnet-5-5"}), "launch must be"),
    (dict(action="ready", launch={**SONNET, "provider": " "}), "launch must be"),
    (dict(action="ready", launch={**SONNET, "reasoning": "huge"}), "reasoning must be"),
    (dict(action="ready", launch={**SONNET, "speed": "fast"}), "launch must be"),
    (dict(action="tick", launch=SONNET), "invalid_request"),
    (dict(action="take_over", launch=SONNET), "invalid_request"),
])
def test_a_model_delegate_cannot_use_is_refused_and_nothing_starts(setup, body, reason):
    service, source, owner, _ = setup
    service.apply("activate")
    if body["action"] != "tick":
        body = dict(body, expected=copy.deepcopy(source.rows[0]))
    answer = delegation_client(service).post("/delegation/actions", json=body).json()
    assert answer["status"] == "attention" and answer["reason"].startswith(reason), answer
    assert not owner.tasks


READY = "[Agent · Ready] Task"


def two_lists(setup):
    service, source, owner, admission = setup
    source.rows[0]["title"] = READY
    other = copy.deepcopy(source.rows[0])
    other.update(id="b", externalId="ext-b", calendarId="list-2", title=READY + " two")
    source.rows.append(other)
    calls = source.__call__

    def call(op, **fields):
        if op == "lists":
            return [dict(id="list", writable=True), dict(id="list-2", writable=True)]
        return calls(op, **fields)

    def link(expected, notes):
        row = next(r for r in source.rows if r["id"] == expected["id"])
        assert row == expected
        row["notes"] = notes
        return copy.deepcopy(row)

    service.call, service.write_link = call, link
    with service.setup.locked() as db:
        state = service.setup.read(db)
        state.update(selected_list_ids=["list", "list-2"])
        service.setup.save(db, state)
    return service, source


def test_same_as_board_imports_ready_reminders_from_every_board_list(setup):
    service, source = two_lists(setup)
    assert service.pickup_lists() == ["list", "list-2"]
    answer = service.apply("activate")
    assert sorted(t["expected"]["id"] for t in answer["tasks"]) == ["a", "b"]


def test_turning_pickup_on_imports_only_from_the_picked_lists(setup):
    service, source = two_lists(setup)
    agent_settings.save(service.home, {"pickup_lists": ["list-2", "not-on-board"]})
    assert service.pickup_lists() == ["list-2"]
    with service.store.connection() as db:
        assert [s["id"] for s in service._preview(db)["eligible"]] == ["b"]
    answer = service.apply("activate")
    assert [t["expected"]["id"] for t in answer["tasks"]] == ["b"]


def test_no_picked_lists_still_turns_pickup_on_and_starts_nothing(setup):
    service, source = two_lists(setup)
    agent_settings.save(service.home, {"pickup_lists": []})
    answer = service.apply("activate")
    assert answer["status"] == "ok" and answer["pickup_enabled"] is True
    assert answer["tasks"] == []


def test_a_deliberate_delegate_and_its_checks_ignore_pickup_lists(setup):
    service, source, owner, admission = setup
    service.apply("activate")
    agent_settings.save(service.home, {"pickup_lists": []})
    expected = copy.deepcopy(source.rows[0])
    service.apply("ready", expected=expected)
    service.apply("tick")
    assert admission.starts == 1
    owner.tasks["0"] = "result"
    assert service.apply("tick")["tasks"][0]["status"] == "result"
    assert service.apply("accept", expected=expected)["tasks"][0]["status"] == "done"
    assert source.rows[0]["completed"]


@pytest.mark.parametrize("damaged", ['{torn', '{"pickup_lists":"list-2"}', '{"pickup_lists":[2]}'])
def test_unreadable_settings_never_widen_pickup_to_every_list(setup, damaged):
    service, source = two_lists(setup)
    agent_settings.save(service.home, {"pickup_lists": ["list-2"]})
    path = service.home / agent_settings.FILE
    path.write_text(damaged)
    with pytest.raises(agent_settings.Unreadable):
        service.pickup_lists()
    with pytest.raises(agent_settings.Unreadable):
        service.apply("activate")
    preview = service.preview()
    assert not preview["tasks"] and not preview["pickup_enabled"]
    assert client(service.home).get("/agent-settings").json() == {"status": "failed",
                                                                  "reason": "unreadable"}
    assert client(service.home).post("/agent-settings", json={"reasoning": "low"}).json() == {
        "status": "failed", "reason": "unreadable"}
    assert path.read_text() == damaged
