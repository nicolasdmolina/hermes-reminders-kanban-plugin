import pytest
from fake_chat import FakeChat, FakeCron
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_pickup_handoff import finish, request, rpc, switch
from test_pickup_handoff import macs as macs
from test_two_macs import reminder
from test_two_macs import world as world

from reminders_kanban import agent_settings
from reminders_kanban.api import agent_settings as settings_api
from reminders_kanban.api import delegation, preview
from reminders_kanban.api import pickup as pickup_api
from reminders_kanban.execution import TaskControl, UnsupportedControl
from reminders_kanban.execution.admission import Admission
from reminders_kanban.reminders.helper import HelperError


def test_delayed_standalone_writes_cannot_replace_paired_settings(macs):
    book, mini = macs
    book.admission = Admission(book.home, chats=FakeChat(), cron=FakeCron())
    book.restart(control_factory=TaskControl)
    app = FastAPI()
    app.include_router(settings_api.router)
    app.include_router(delegation.router)
    app.dependency_overrides[preview.profile_home] = lambda: book.home
    app.dependency_overrides[delegation.service] = lambda: book.d
    http = TestClient(app)
    status = rpc(book, "status")
    stamp = {"install": book.owner, "revision": status["revision"]}
    for path, patch in (("/agent-settings", {"reasoning": "low"}),
                        ("/delegation/actions", {"action": "maximum", "maximum": 2})):
        assert http.post(path, json={**patch, "ownership": stamp}).json()["status"] == "ok"
        for wrong, reason in ((dict(stamp, install=mini.owner), "wrong_install"),
                              (dict(stamp, revision=stamp["revision"] + 1), "stale_revision")):
            assert http.post(path, json={**patch, "ownership": wrong}).json()["reason"] == reason
    switch(book, mini, mini)
    switch(book, mini, book)
    target = {"at": book.owner, "revision": rpc(book, "status")["revision"]}
    assert rpc(book, "save_settings", **target, patch={"reasoning": "high"})["status"] == "ok"
    assert rpc(book, "maximum", **target, maximum=5)["status"] == "ok"
    for source in ({}, {"ownership": stamp}):
        for path, patch in (("/agent-settings", {"reasoning": "low"}),
                            ("/delegation/actions", {"action": "maximum", "maximum": 2})):
            answer = http.post(path, json={**patch, **source}).json()
            assert answer["reason"] == "paired_settings_required"
    settings = rpc(book, "settings", at=book.owner)
    assert settings["settings"]["reasoning"] == "high"
    assert settings["limits"]["board_maximum"] == 5


def test_edit_the_selected_macs_own_settings_and_limit(macs, monkeypatch):
    book, mini = macs
    mini.admission = Admission(mini.home, chats=FakeChat(), cron=FakeCron())
    mini.restart(control_factory=TaskControl)
    switch(book, mini, mini)
    agent_settings.save(book.home, {"reasoning": "minimal"})
    selected = {"id": "list2", "title": "Only on the Mini", "writable": True}
    source = reminder("r2", "[Agent · Ready] Test")
    source["calendarId"] = selected["id"]
    with mini.d.setup.locked() as db:
        state = mini.d.setup.read(db)
        state.update(selected_list_ids=["list2"], lists=[selected, dict(selected, id="other")],
                     observed_at="2026-11-30T15:00:00Z", cards=[{"source": source}])
        mini.d.setup.save(db, state)
    monkeypatch.setattr(mini.d, "call", lambda *_a, **_kw: pytest.fail("unexpected helper read"))
    view = rpc(mini, "settings", at=mini.owner)
    assert view["settings"] == agent_settings.DEFAULTS
    assert view["lists"] == [{"id": "list2", "title": "Only on the Mini"}]
    assert view["ready_count"] == 1
    assert view["limits"] == {"board_maximum": 3, "effective_limit": 3, "running": 0}
    target = dict(at=mini.owner, revision=view["revision"])
    patch = {"pickup_lists": [], "model": {"model": "mini-model", "provider": "mini-provider"},
             "reasoning": "high"}
    assert rpc(mini, "save_settings", **target, patch=patch) == {"status": "ok", **patch}
    assert rpc(mini, "maximum", **target, maximum=2)["limits"]["board_maximum"] == 2
    view = rpc(mini, "settings", at=mini.owner)
    assert view["settings"] == patch and view["limits"]["board_maximum"] == 2
    assert view["ready_count"] == 0
    assert agent_settings.read(book.home) == {**agent_settings.DEFAULTS, "reasoning": "minimal"}
    assert rpc(mini, "save_settings", **target, patch={"pickup_lists": ["other"]}) == {
        "status": "attention", "reason": "pickup_lists_changed"}
    assert agent_settings.read(mini.home) == patch
    restored = rpc(mini, "save_settings", **target, patch={"pickup_lists": None})
    assert restored["model"] == patch["model"]
    assert rpc(mini, "settings", at=mini.owner)["ready_count"] == 1


def test_settings_respect_the_profile_install_owner_and_ownership_revision(macs, monkeypatch):
    book, mini = macs
    assert rpc(mini, "settings", at=mini.owner)["reason"] == "not_paired"
    begin = request(book, mini, mini)
    hop = rpc(book, "switch", **begin)
    assert rpc(book, "settings", at=book.owner)["reason"] == "switch_pending"
    finish(book, mini, hop)
    before = rpc(mini, "status")["revision"]
    assert rpc(mini, "settings", at=book.owner)["reason"] == "wrong_install"
    assert rpc(mini, "settings", at=mini.owner, profile="other")["reason"] == "wrong_profile"
    assert rpc(book, "settings", at=book.owner)["reason"] == "pickup_on_other_mac"
    monkeypatch.setattr(pickup_api, "service", lambda home: mini.d)
    assert pickup_api.rpc(mini.home, "settings", {"at": mini.owner},
                          session_id="chat")["reason"] == "sessionless_required"
    changes = {"save_settings": {"patch": {"reasoning": "high"}}, "maximum": {"maximum": 6}}
    for method, fields in changes.items():
        for revision in (None, True, "1"):
            denied = rpc(mini, method, at=mini.owner, revision=revision, **fields)
            assert denied["reason"] == "invalid_revision"
        assert rpc(mini, method, at=mini.owner, **fields)["reason"] == "invalid_request"
    switch(book, mini, book)
    for method, fields in changes.items():
        denied = rpc(mini, method, at=mini.owner, revision=before, **fields)
        assert denied["reason"] == "pickup_on_other_mac"
    switch(book, mini, mini)
    for method, fields in changes.items():
        denied = rpc(mini, method, at=mini.owner, revision=before, **fields)
        assert denied["reason"] == "stale_revision"
    assert agent_settings.read(mini.home) == agent_settings.DEFAULTS


def test_pending_handoff_refuses_remote_changes_to_the_previous_owner(macs):
    book, mini = macs
    switch(book, mini, book)
    version = rpc(book, "settings", at=book.owner)["revision"]
    pending = rpc(book, "switch", **request(book, mini, mini))
    assert pending["status"] == "ok"
    target = dict(at=book.owner, revision=version)
    for method, fields in (("save_settings", {"patch": {"reasoning": "high"}}),
                           ("maximum", {"maximum": 2})):
        assert rpc(book, method, **target, **fields)["reason"] == "switch_pending"
    finish(book, mini, pending)
    assert agent_settings.read(book.home) == agent_settings.DEFAULTS


def test_remote_efforts_and_unavailable_resources_are_independent(macs, monkeypatch):
    book, mini = macs
    switch(book, mini, mini)

    def missing(*args, **kwargs):
        raise HelperError("source_unavailable", "unavailable")

    def unsupported():
        raise UnsupportedControl("limits unavailable")

    monkeypatch.setattr(mini.d, "call", missing)
    monkeypatch.setattr(mini.admission, "observe", unsupported)
    seen = []

    def efforts(provider, model, *, home):
        seen.append((home, provider, model))
        return ["low", "high"]

    monkeypatch.setattr(agent_settings, "supported_efforts", efforts)
    view = rpc(mini, "settings", at=mini.owner)
    assert view["status"] == "ok" and view["settings"] == agent_settings.DEFAULTS
    assert view["lists"] is None and view["ready_count"] is None and view["limits"] is None
    read = rpc(mini, "efforts", at=mini.owner, provider="mini-lab", model="custom")
    assert read["efforts"] == ["low", "high"] and seen == [(mini.home, "mini-lab", "custom")]
    target = dict(at=mini.owner, revision=view["revision"])
    assert rpc(mini, "save_settings", **target, patch={"reasoning": "low"})["reasoning"] == "low"
    for maximum in (0, -1, True, "2", 1.5, 2**63):
        assert rpc(mini, "maximum", **target, maximum=maximum)["reason"] == "invalid_maximum"
    path = mini.home / agent_settings.FILE
    path.write_text("unreadable test file")
    assert rpc(mini, "settings", at=mini.owner) == {"status": "failed", "reason": "unreadable"}
    assert rpc(mini, "save_settings", **target, patch={"model": None})["reason"] == "unreadable"
    assert path.read_text() == "unreadable test file"


def test_late_settings_read_cannot_describe_a_mac_that_gave_up_pickup(macs, monkeypatch):
    book, mini = macs
    switch(book, mini, mini)
    original = mini.d.call

    def move_while_reading(op, **kwargs):
        assert op == "lists"
        monkeypatch.setattr(mini.d, "call", original)
        switch(book, mini, book)
        return original(op, **kwargs)

    monkeypatch.setattr(mini.d, "call", move_while_reading)
    assert rpc(mini, "settings", at=mini.owner) == {"status": "conflict",
                                                      "reason": "pickup_on_other_mac"}
