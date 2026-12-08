import copy
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fake_chat import FakeChat, FakeCron, handback
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_execution import wait_for
from test_two_macs import HIGH, LOW, ONE, reminder
from test_two_macs import world as world

from reminders_kanban import agent_settings
from reminders_kanban.api import attention, delegation, preview
from reminders_kanban.api.delegation import service
from reminders_kanban.claims import local_line
from reminders_kanban.execution import TaskControl, board
from reminders_kanban.execution.admission import Admission
from reminders_kanban.workflow import pickup
from reminders_kanban.workflow.handoff import DONE, Handoff


def rpc(mac, method, **params):
    return Handoff(mac.d).call(method, params)


def request(a, b, choose):
    first = rpc(a, "status", preflight=True)
    other = rpc(b, "status", preflight=True)
    return dict(step="begin", at=first["me"]["install"], id=str(uuid4()), peer=other["me"],
                to=choose.owner, revision=first["revision"], peer_revision=other["revision"],
                enabled=first["enabled"] or other["enabled"], peer_proof=other["proof"])


def relay(a, b, reply):
    assert reply["status"] == "ok", reply
    step = reply["next"]
    assert step["params"]["at"] == step["install"] in (a.owner, b.owner)
    return rpc(a if step["install"] == a.owner else b, "switch", **step["params"])


def finish(a, b, reply):
    for _ in range(5):
        if reply == DONE:
            return
        reply = relay(a, b, reply)
    pytest.fail(f"switch did not finish: {reply}")


def switch(a, b, choose):
    begin = request(a, b, choose)
    finish(a, b, rpc(a, "switch", **begin))
    return begin


def resume(a, begin):
    return rpc(a, "switch", step="resume", at=a.owner, id=begin["id"])


def power(mac, enabled):
    return rpc(mac, "power", at=mac.owner, revision=rpc(mac, "status")["revision"],
               enabled=enabled)


@pytest.fixture
def macs(world):
    return world("Studio", ONE, owner=LOW), world("Air", ONE, owner=HIGH)


@pytest.fixture
def issuer_board(macs, monkeypatch):
    """The board's HTTP route, both pickup journals, native admission and the real chat runner."""
    source, target = macs
    chats = FakeChat()
    source.admission = Admission(source.home, chats=chats, cron=FakeCron())
    source.restart(control_factory=TaskControl)
    monkeypatch.setattr("reminders_kanban.workflow.delegation.mac_name", lambda: source.name)
    monkeypatch.setattr("reminders_kanban.execution.runner.POLL", 0.01)
    app = FastAPI()
    app.include_router(attention.router)
    app.include_router(delegation.router)
    app.dependency_overrides[service] = lambda: source.d
    assert source.act("activate")["status"] == "ok"
    with TestClient(app) as client:
        yield source, target, chats, client
    chats.release_all()


def wait_for_quiet(source, task, chats, chat):
    def stopped():
        with source.admission.reading() as conn:
            return TaskControl(conn, source.admission.kb)._workers_stopped(task)
    wait_for(lambda: not chats.busy(chat) and stopped())


def hand_back(source, chats, client, action, recurring=False):
    source.store.find("r1")["rules"] = ["daily"] if recurring else []
    if recurring:
        source.store.find("r1")["due"] = dict(year=2026, month=11, day=6)
    act, workflow = (source.occ, source.o) if recurring else (source.act, source.d)
    assert act("ready", "r1")["status"] == "ok"
    act("tick")
    task = source.row("r1", workflow)["task_id"]
    with source.admission.reading() as conn:
        chat = board.get_task(conn, task).session_id
    wait_for(lambda: chats.statuses(chat) == ["started"])
    args = {"question": "Which flight?"} if action == "reply" else {"summary": "Morning flights"}
    assert handback(source.home, chat, chats, **args)["ok"]
    chats.finish(chat)
    wait_for_quiet(source, task, chats, chat)
    cards = client.get("/attention").json()["tasks"]
    item = next(item for item in cards if item["task_id"] == task)
    return chat, dict(key=str(uuid4()), task_id=task, token=item["attention"]["token"],
                      action=action, text="Use the evening flight")


@pytest.mark.parametrize(("action", "recurring", "pending"), [
    ("reply", False, False), ("request_changes", True, True)])
def test_issuer_continues_only_the_answered_chat(issuer_board, monkeypatch, action, recurring,
                                                pending):
    source, target, chats, client = issuer_board
    chat, body = hand_back(source, chats, client, action, recurring)
    # A different prepared task is queued on this issuer but has never sent a prompt.
    source.store.rows.append(reminder("queued", "Held at capacity"))
    with monkeypatch.context() as held:
        held.setattr(source.admission, "admit", lambda **_: {})
        source.act("ready", "queued")
    first = rpc(source, "switch", **request(source, target, target))
    if not pending:
        finish(source, target, first)
    assert bool(rpc(source, "status")["pending"]) is pending
    response = client.post("/attention/submissions", json=body).json()
    assert response["status"] == "submitted", response
    wait_for(lambda: len(chats.chats[chat]["messages"]) == 2)
    assert chats.chats[chat]["messages"][-1] == body["text"]
    assert client.post("/attention/submissions", json=body).json() == response
    if pending:
        finish(source, target, first)
    source.act("tick")
    assert chats.begun == [chat, chat]
    assert set(chats.chats) == {chat}


def test_issuer_cannot_send_to_a_deleted_chat(issuer_board):
    source, target, chats, client = issuer_board
    chat, body = hand_back(source, chats, client, "reply")
    switch(source, target, target)
    chats.delete(chat)
    assert client.post("/attention/submissions", json=body).json() == dict(
        status="conflict", reason="pickup_on_other_mac")
    assert chats.begun == [chat]
    with source.admission.reading() as conn:
        assert board.list_comments(conn, body["task_id"]) == []


@pytest.mark.parametrize("delete_at_submit", [False, True])
def test_queued_answer_from_before_quiescence_is_bound_at_dispatch(
        issuer_board, monkeypatch, delete_at_submit):
    source, target, chats, client = issuer_board
    chat, body = hand_back(source, chats, client, "reply")
    with monkeypatch.context() as held:
        held.setattr(source.admission, "admit", lambda **_: {})
        assert client.post("/attention/submissions", json=body).json()["status"] == "submitted"
    assert chats.begun == [chat]
    switch(source, target, target)
    source.admission = Admission(source.home, chats=chats, cron=FakeCron())
    source.restart()
    if delete_at_submit:
        chats.on_begin = chats.delete  # after admission's read, immediately before prompt.submit
    source.act("tick")
    assert chats.begun == [chat, chat] and list(chats.chats) == [chat]
    if delete_at_submit:
        with source.admission.reading() as conn:
            last = board.list_runs(conn, body["task_id"])[-1]
            assert last.outcome == "crashed" and not last.metadata.get("submit")
        assert len(chats.chats[chat]["queue"]) == 1
    else:
        wait_for(lambda: chats.chats[chat]["messages"][-1] == body["text"])
        assert handback(source.home, chat, chats, question="Which airport?")["ok"]
        chats.finish(chat)
        wait_for_quiet(source, body["task_id"], chats, chat)
        # A recovered Ready row for this later question has no corresponding human answer.
        with source.admission.serialized() as conn:
            assert board.unblock_task(conn, body["task_id"])
        source.admission.ready(body["task_id"])
        source.act("tick")
        assert len(chats.chats[chat]["queue"]) == 2
    assert chats.begun == [chat, chat]


def test_issuer_needs_a_durable_first_prompt_even_with_a_linked_chat(issuer_board, monkeypatch):
    source, target, chats, client = issuer_board
    chats.submit = "never"  # create and bind the chat, lose the first submit before admission
    monkeypatch.setattr(source.admission.runner, "_launch", lambda *_: None)
    source.act("ready", "r1")
    source.act("tick")
    task_id = source.row("r1")["task_id"]
    with source.admission.serialized() as conn:
        task = board.get_task(conn, task_id)
        chat = task.session_id
        run = board.get_run(conn, task.current_run_id)
        assert run.metadata["submit"]["request"] and not run.metadata["submit"]["admission"]
        assert board.block_task(conn, run.id, kind="needs_input", reason="Which flight?")
    assert chats.chats[chat]["queue"] == []
    switch(source, target, target)
    card = client.get("/attention").json()["tasks"][0]
    body = dict(key="typed", action="reply", task_id=task_id, token=card["attention"]["token"],
                text="Evening")
    refused = client.post("/attention/submissions", json=body).json()
    assert refused == dict(status="conflict", reason="pickup_on_other_mac")
    assert chats.begun == [chat] and chats.chats[chat]["queue"] == []


def test_late_ambiguous_ready_item_cannot_starve_or_redirect_import(macs):
    source, target = macs
    assert source.act("activate")["status"] == "ok"
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Book flights"
    target.store.rows.append(reminder("healthy", "[Agent · Ready] Milk"))
    switch(source, target, target)
    duplicate = dict(original, id="copy", title="An unrelated copy")
    target.store.rows.append(duplicate)
    assert target.act("tick")["status"] == "ok"
    assert target.row("r1") is None and original["notes"] == duplicate["notes"] == "Window seat"
    assert target.row("healthy") and target.admission.starts == 1
    with target.d.store.connection() as db:
        assert pickup.state(db)["import_due"]
    target.restart()
    target.store.rows.append(reminder("later", "[Agent · Ready] Added after the handoff"))
    target.store.rows.remove(duplicate)
    target.tick()
    assert target.row("r1") is None  # the saved retry time survives a restart
    target.clock.at += 61
    target.tick()
    assert target.row("r1") and target.admission.starts == 2
    assert target.row("later") is None
    with target.d.store.connection() as db:
        assert not pickup.state(db)["import_due"]


def test_held_import_does_not_follow_a_replacement_with_the_same_local_id(macs):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    switch(source, target, target)
    duplicate = dict(original, id="copy")
    target.store.rows.append(duplicate)
    target.tick()
    assert target.rows() == [] and target.store.writes == 0
    target.store.rows.remove(duplicate)
    original["externalId"] = "a-different-reminder"
    target.clock.at += 61
    target.tick()
    assert target.rows() == [] and target.store.writes == 0


@pytest.mark.parametrize("old_null_pin", [False, True])
def test_missing_external_identity_never_authorizes_a_later_replacement(macs, old_null_pin):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    switch(source, target, target)
    original["externalId"] = None
    target.tick()
    assert target.rows() == [] and target.store.writes == 0
    if old_null_pin:
        # 78afe18 persisted an unidentified item in this form.
        with target.d.store.locked() as db:
            state = pickup.state(db)
            state.update(import_due=True, import_retry_after=target.clock() + 60,
                         import_held=[[original["id"], original["calendarId"], None]])
            pickup.save(db, state)
            db.commit()
    original.update(externalId="replacement", title="[Agent · Ready] Different task")
    target.clock.at += 61
    target.restart()
    target.tick()
    assert target.rows() == [] and target.store.writes == 0 and target.admission.starts == 0


def test_crash_on_another_card_cannot_reopen_an_unidentified_import(macs, monkeypatch):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    target.store.rows.append(reminder("healthy", "[Agent · Ready] Healthy"))
    switch(source, target, target)
    original["externalId"] = None

    def interrupted(*args, **kwargs):
        raise RuntimeError("crash during healthy preparation")

    with monkeypatch.context() as crash:
        crash.setattr(target.worker, "create", interrupted)
        with pytest.raises(RuntimeError, match="crash during healthy"):
            target.act("tick")
    original.update(externalId="replacement", title="[Agent · Ready] Different task")
    target.restart()
    target.tick()
    assert [r["expected"]["externalId"] for r in target.rows()] == ["ext-healthy"]
    assert target.admission.starts == 1 and original["notes"] == "Window seat"


def test_known_duplicate_waits_through_a_missing_id_and_resumes_only_its_original(macs):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    switch(source, target, target)
    duplicate = dict(original, id="copy", title="Copy")
    target.store.rows.append(duplicate)
    target.tick()
    target.store.rows.remove(duplicate)
    original["externalId"] = None
    target.clock.at += 61
    target.tick()
    assert target.rows() == [] and target.store.writes == 0
    original["externalId"] = "ext-r1"
    target.restart()
    target.clock.at += 61
    target.tick()
    assert target.row("r1")["expected"]["id"] == original["id"] and target.admission.starts == 1


@pytest.mark.parametrize("change", ["same", "excluded", "legacy_excluded", "unready", "replaced"])
def test_ambiguity_during_an_interrupted_import_preserves_its_preparation(macs, monkeypatch,
                                                                         change):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    target.store.rows.append(reminder("healthy", "[Agent · Ready] Healthy"))
    switch(source, target, target)
    def interrupted(*args, **kwargs):
        raise RuntimeError("process exited before task creation")
    with monkeypatch.context() as lost:
        lost.setattr(target.worker, "create", interrupted)
        with pytest.raises(RuntimeError, match="process exited"):
            target.act("tick")
    waiting = target.row("r1")
    assert waiting["status"] == "preparing" and not waiting["task_id"]
    duplicate = dict(original, id="copy", title="Copy")
    target.store.rows.append(duplicate)
    target.tick()
    held = target.row("r1")
    assert held["key"] == waiting["key"] and not held["task_id"]
    assert original["notes"] == duplicate["notes"] == "Window seat"
    assert target.row("healthy") and target.admission.starts == 1
    target.store.rows.remove(duplicate)
    if change == "legacy_excluded":
        with target.d.store.locked() as db:
            held.pop("handoff_import")
            target.d._save(db, held)
            state = pickup.state(db)
            state["import_held"] = state.pop("import_candidates")
            pickup.save(db, state)
            db.commit()
    if change in {"excluded", "legacy_excluded"}:
        agent_settings.save(target.home, {"pickup_lists": ["list2"]})
    elif change == "unready":
        original["title"] = "Human task"
    elif change == "replaced":
        original["externalId"] = "replacement"
    target.restart()
    target.clock.at += 61
    target.tick()
    recovered = target.row("r1")
    assert recovered["key"] == waiting["key"]
    if change == "same":
        assert recovered["task_id"] and target.admission.starts == 2
    else:
        assert not recovered["task_id"] and target.admission.starts == 1
        assert original["notes"] == "Window seat"
    if change in {"excluded", "legacy_excluded"}:
        # The person can still deliberately delegate this exact reminder from the board.
        assert target.act("ready", "r1")["status"] == "ok"
        target.tick()
        assert target.row("r1")["key"] == waiting["key"] and target.admission.starts == 2


def test_queued_handoff_import_rechecks_pickup_lists_at_first_dispatch(macs, monkeypatch):
    source, target = macs
    source.act("activate")
    original = target.store.find("r1")
    original["title"] = "[Agent · Ready] Original"
    switch(source, target, target)
    with monkeypatch.context() as busy:
        busy.setattr(target.admission, "admit", lambda **_: {})
        target.tick()
    assert target.row("r1")["task_id"] and target.admission.starts == 0
    agent_settings.save(target.home, {"pickup_lists": ["list2"]})
    original["notes"] = "Window seat"  # a stale claim-free copy must not be written here
    writes = target.store.writes
    target.restart()
    target.tick()
    assert target.admission.starts == 0 and target.store.writes == writes
    assert target.row("r1")["guard"]["reason"] == "pickup_ineligible"
    agent_settings.save(target.home, {"pickup_lists": ["list"]})
    target.tick()
    assert target.admission.starts == 1


def test_pickup_list_changed_inside_admission_vetoes_the_first_dispatch(macs, monkeypatch):
    source, target = macs
    source.act("activate")
    target.store.find("r1")["title"] = "[Agent · Ready] Original"
    switch(source, target, target)
    admit = target.admission.admit

    def exclude_before_dispatch(**kwargs):
        agent_settings.save(target.home, {"pickup_lists": []})
        return admit(**kwargs)

    monkeypatch.setattr(target.admission, "admit", exclude_before_dispatch)
    target.tick()
    assert target.row("r1")["task_id"] and target.admission.starts == 0


@pytest.mark.parametrize(("start", "restore"), [
    ("switch", "lists"), ("power", "lists"), ("activate", "delegate")])
def test_exclusion_during_chat_creation_holds_the_original_prompt_and_chat(
        issuer_board, start, restore):
    source, target, chats, client = issuer_board
    original = source.store.find("r1")
    original["title"] = "[Agent · Ready] Book a window seat"
    chats.on_begin = lambda _: agent_settings.save(source.home, {"pickup_lists": []})
    if start == "activate":
        source.act("deactivate")
        first = source.act("activate")
    else:
        switch(source, target, source)
        if start == "power":
            assert not power(source, False)["enabled"] and power(source, True)["enabled"]
        first = source.act("tick")
    task = source.row("r1")["task_id"]
    chat, = chats.chats
    assert chats.entries(chat) == [] and first["limits"]["started"] == []
    with source.admission.reading() as conn:
        assert board.get_task(conn, task).session_id == chat
        assert not board.list_runs(conn, task)
    held = client.get("/attention").json()["tasks"][0]
    assert (held["state"], held["waiting"], held["wait_reason"], held["required_action"]) == (
        "waiting_source", True, "pickup_ineligible", None)

    source.admission = Admission(source.home, chats=chats, cron=FakeCron())
    source.restart()
    source.act("tick")
    assert chats.begun == [chat]
    # Repeat the exclusion inside session.resume. An existing unissued chat needs the same check.
    agent_settings.save(source.home, {"pickup_lists": ["list"]})
    source.act("tick")
    assert chats.begun == [chat, chat] and chats.entries(chat) == []
    chats.on_begin = None
    if restore == "lists":
        agent_settings.save(source.home, {"pickup_lists": ["list"]})
    else:
        assert source.act("ready", "r1")["status"] == "ok"
    source.act("tick")
    source.act("tick")
    sent, = chats.entries(chat)
    assert original["title"] in sent["text"] and "Window seat" in sent["text"]
    assert list(chats.chats) == [chat]
    with source.admission.reading() as conn:
        run, = board.list_runs(conn, task)
        assert run.metadata["submit"]["admission"] == sent["admission_id"]


def test_standalone_activation_queue_respects_a_later_exclusion(issuer_board):
    source, _, chats, _client = issuer_board
    source.act("maximum", maximum=1)
    source.store.rows.append(reminder("busy", "Occupy the only slot"))
    source.act("ready", "busy")
    source.act("tick")
    busy, = chats.begun
    wait_for(lambda: chats.statuses(busy) == ["started"])
    source.act("deactivate")
    source.store.find("r1")["title"] = "[Agent · Ready] Book a window seat"
    assert source.act("activate")["status"] == "ok"
    assert source.row("r1")["task_id"] and chats.begun == [busy]
    agent_settings.save(source.home, {"pickup_lists": []})
    assert handback(source.home, busy, chats, summary="Finished")["ok"]
    chats.finish(busy)
    wait_for_quiet(source, source.row("busy")["task_id"], chats, busy)
    source.restart()
    source.act("tick")
    assert chats.begun == [busy]
    assert source.row("r1")["guard"]["reason"] == "pickup_ineligible"
    agent_settings.save(source.home, {"pickup_lists": ["list"]})
    source.act("tick")
    source.act("tick")
    assert len(chats.chats) == 2
    assert len(chats.entries(chats.begun[-1])) == 1


@pytest.mark.parametrize("scope", ["pickup", "board", "labels"])
def test_pickup_save_cannot_acknowledge_an_exclusion_in_the_middle_of_prompt_submit(
        issuer_board, monkeypatch, scope):
    source, target, chats, _ = issuer_board
    source.store.find("r1")["title"] = "[Agent · Ready] First task"
    switch(source, target, source)
    sending, saving, saved, release = (threading.Event() for _ in range(4))
    admit = chats._admit

    def submit(*args, **kwargs):
        sending.set()
        assert release.wait(5)
        assert not saved.is_set()
        return admit(*args, **kwargs)

    def exclude():
        saving.set()
        if scope == "pickup":
            assert agent_settings.save(source.home, {"pickup_lists": []})["pickup_lists"] == []
        elif scope == "board":
            changed = preview.operate(source.home, refresh=True, selection=[])
            assert changed["status"] == "empty_list"
        else:
            assert source.human("labels", "r1", agent="[Bot]", ready="[Go]")["status"] == "ok"
        saved.set()

    monkeypatch.setattr(chats, "_admit", submit)
    monkeypatch.setattr(preview.helper, "run", source.store)
    with ThreadPoolExecutor(2) as pool:
        tick = pool.submit(source.act, "tick")
        try:
            assert sending.wait(5)
            change = pool.submit(exclude)
            assert saving.wait(5) and not saved.wait(0.1)
        finally:
            release.set()
        assert tick.result()["status"] == "ok"
        change.result()
    assert saved.is_set()
    source.act("tick")
    chat, = chats.chats
    assert len(chats.entries(chat)) == 1


@pytest.mark.parametrize("change", ["no_longer_ready", "replacement", "duplicate", "unavailable"])
def test_automatic_prompt_rechecks_its_source_after_session_setup(issuer_board, change):
    source, target, chats, _ = issuer_board
    original = source.store.find("r1")
    original["title"] = "[Agent · Ready] First task"
    switch(source, target, source)

    def change_source(_chat):
        if change == "no_longer_ready":
            original["title"] = "First task"
        elif change == "replacement":
            original["externalId"] = "replacement"
        elif change == "duplicate":
            source.store.rows.append(dict(original, id="copy"))
        else:
            source.store.down = True

    chats.on_begin = change_source
    result = source.act("tick")
    chat, = chats.chats
    assert result["limits"]["started"] == [] and chats.entries(chat) == []
    reason = "source_unavailable" if change == "unavailable" else "pickup_ineligible"
    assert result["tasks"][0]["guard"]["reason"] == reason
    chats.on_begin = None
    source.restart()
    source.act("tick")
    assert chats.begun == [chat]


@pytest.fixture
def removed_ready_prefix(issuer_board):
    source, target, chats, client = issuer_board
    original = source.store.find("r1")
    title = "Book  two seats — together"
    original.update(title="[Agent · Ready] " + title, notes="Window seat\nKeep both tickets.")
    switch(source, target, source)

    def remove_prefix(_):
        original["title"] = title
        source.store.touch(original)

    chats.on_begin = remove_prefix
    held = client.post("/delegation/actions", json={"action": "tick"}).json()
    row, = held["tasks"]
    chat, = chats.chats
    assert row["guard"]["reason"] == "pickup_ineligible" and chats.entries(chat) == []
    chats.on_begin = None
    return source, chats, client, row, chat


@pytest.mark.parametrize("resume", ["delegate", "restore"])
def test_removed_ready_prefix_preserves_the_task_chat_and_instructions(
        removed_ready_prefix, resume):
    source, chats, client, held, chat = removed_ready_prefix
    source.restart()
    original = source.store.find("r1")
    fresh = source.snap("r1")
    if resume == "delegate":
        for _ in range(2):  # A lost action response can be replayed before the next tick.
            answer = client.post("/delegation/actions", json={"action": "ready", "expected": fresh})
            assert answer.json()["status"] == "ok", answer.json()
            assert answer.json()["tasks"][0]["source"] == fresh
        assert source.snap("r1") == fresh
    else:
        original["title"] = held["source"]["title"]
        source.store.touch(original)

    for _ in range(2):
        assert client.post("/delegation/actions", json={"action": "tick"}).json()["status"] == "ok"
    row, = source.rows("r1")
    assert (row["key"], row["task_id"], row["destination"]) == (
        held["key"], held["task_id"], held["destination"])
    assert list(chats.chats) == [chat]
    sent, = chats.entries(chat)
    assert sent["text"].count("Book  two seats — together") == 1
    assert sent["text"].count("Window seat\nKeep both tickets.") == 1
    assert row["guard"]["status"] == "active"
    assert row["guard"]["source"] == source.snap("r1")
    with source.admission.reading() as conn:
        run, = board.list_runs(conn, row["task_id"])
        assert run.metadata["submit"]["admission"] == sent["admission_id"]
    wait_for(lambda: chats.statuses(chat) == ["started"])
    assert handback(source.home, chat, chats, summary="Both tickets booked")["ok"]
    chats.finish(chat)
    wait_for_quiet(source, row["task_id"], chats, chat)
    accepted = client.post("/delegation/actions", json={"action": "accept", "expected": original})
    assert accepted.json()["tasks"][0]["status"] == "done"
    assert original["completed"] and len(chats.entries(chat)) == 1


@pytest.mark.parametrize(("change", "status", "reason"), [
    ("stale_modified", "attention", "source changed"),
    ("stale_label", "attention", "source changed"),
    ("title", "attention", "source changed"),
    ("notes", "attention", "source changed"),
    ("completed", "attention", "source changed"),
    ("recurring", "attention", "source changed"),
    ("replacement", "identity_replaced", None),
    ("duplicate", "multiple_candidates", None),
    ("foreign", "conflict", "other_mac"),
    ("take_over", "attention", "source changed"),
])
def test_removed_ready_prefix_requires_the_fresh_original_one_off(
        removed_ready_prefix, change, status, reason):
    source, chats, client, held, chat = removed_ready_prefix
    original = source.store.find("r1")
    edits = {"title": {"title": original["title"].replace("  ", " ")},
             "notes": {"notes": original["notes"] + "\nDo something else."},
             "completed": {"completed": True}, "recurring": {"rules": ["daily"]},
             "replacement": {"externalId": "reused-local-id"},
             "foreign": {"notes": original["notes"] + "\n" + local_line(HIGH, "12345678", "Air")}}
    if change in edits:
        original.update(edits[change])
        source.store.touch(original)
    if change == "duplicate":
        source.store.rows.append(dict(original, id="copy"))
    expected = copy.deepcopy(original)
    if change == "stale_modified":
        expected["modified"] = held["source"]["modified"]
    if change == "stale_label":
        expected = held["source"]
    before = copy.deepcopy(source.store.rows)
    action = "take_over" if change == "take_over" else "ready"
    request = {"action": action, "expected": expected}
    answer = client.post("/delegation/actions", json=request).json()
    assert (answer["status"], answer.get("reason")) == (status, reason)
    assert source.row("r1")["source"] == held["source"] and source.row("r1")["handoff_import"]
    assert client.post("/delegation/actions", json={"action": "tick"}).json()["status"] == "ok"
    assert source.store.rows == before and chats.begun == [chat] and chats.entries(chat) == []


def test_removed_ready_prefix_override_rolls_back_an_interrupted_save(
        removed_ready_prefix, monkeypatch):
    source, chats, client, held, chat = removed_ready_prefix
    request = {"action": "ready", "expected": source.snap("r1")}
    with monkeypatch.context() as patch:
        def interrupt(_db, _row):
            raise InterruptedError("before the delegation journal commit")

        patch.setattr(source.d, "_save", interrupt)
        with pytest.raises(InterruptedError):
            client.post("/delegation/actions", json=request)
    source.restart()
    assert source.row("r1")["source"] == held["source"] and source.row("r1")["handoff_import"]
    assert client.post("/delegation/actions", json=request).json()["status"] == "ok"
    source.act("tick")
    assert list(chats.chats) == [chat] and len(chats.entries(chat)) == 1


def test_unanswered_first_submit_stays_in_flight_across_scope_changes(issuer_board):
    source, target, chats, client = issuer_board
    source.store.find("r1")["title"] = "[Agent · Ready] First task"
    switch(source, target, source)
    chats.submit = "late"
    source.act("tick")
    chat, = chats.begun
    agent_settings.save(source.home, {"pickup_lists": []})
    source.restart()
    source.act("tick")
    assert client.get("/attention").json()["tasks"][0]["state"] == "active"
    agent_settings.save(source.home, {"pickup_lists": ["list"]})
    source.act("tick")
    assert chats.entries(chat) == [] and chats.begun == [chat]
    chats.commit_late()
    wait_for(lambda: chats.statuses(chat) == ["started"])
    source.act("tick")
    assert len(chats.entries(chat)) == 1 and chats.begun == [chat]


def test_removed_ready_prefix_cannot_override_an_unanswered_first_prompt(issuer_board):
    source, target, chats, client = issuer_board
    original = source.store.find("r1")
    original["title"] = "[Agent · Ready] First task"
    switch(source, target, source)
    chats.submit = "late"
    source.act("tick")
    chat, = chats.begun
    original["title"] = "First task"
    source.store.touch(original)
    assert source.row("r1")["handoff_import"] and chats.entries(chat) == []
    answer = client.post("/delegation/actions", json={"action": "ready", "expected": original})
    assert answer.json() == {"status": "attention", "reason": "source changed"}
    source.restart()
    source.act("tick")
    chats.commit_late()
    wait_for(lambda: chats.statuses(chat) == ["started"])
    assert chats.begun == [chat]


def test_crash_between_session_create_and_prompt_binding_reuses_the_empty_chat(issuer_board):
    source, target, chats, _ = issuer_board
    source.store.find("r1")["title"] = "[Agent · Ready] First task"
    switch(source, target, source)

    def crash(_):
        raise RuntimeError("owner died after Hermes created the chat")

    chats.on_begin = crash
    with pytest.raises(RuntimeError, match="owner died"):
        source.act("tick")
    chat, = chats.chats
    assert chats.entries(chat) == []
    chats.on_begin = None
    agent_settings.save(source.home, {"pickup_lists": []})
    source.restart()
    source.act("tick")
    assert list(chats.chats) == [chat] and chats.entries(chat) == []
    agent_settings.save(source.home, {"pickup_lists": ["list"], "reasoning": "low"})
    source.act("tick")
    source.act("tick")
    assert list(chats.chats) == [chat] and len(chats.entries(chat)) == 1


@pytest.mark.parametrize("switch_again", [False, True])
def test_excluding_a_list_after_an_automatic_first_turn_preserves_issuer_reply(issuer_board,
                                                                             switch_again):
    source, target, chats, client = issuer_board
    source.store.find("r1")["title"] = "[Agent · Ready] Pick a flight"
    switch(source, target, source)
    source.act("tick")
    task = source.row("r1")["task_id"]
    with source.admission.reading() as conn:
        chat = board.get_task(conn, task).session_id
    wait_for(lambda: chats.statuses(chat) == ["started"])
    assert handback(source.home, chat, chats, question="Which flight?")["ok"]
    chats.finish(chat)
    wait_for_quiet(source, task, chats, chat)
    agent_settings.save(source.home, {"pickup_lists": []})
    source.restart()
    if switch_again:
        switch(source, target, target)
    card = client.get("/attention").json()["tasks"][0]
    body = dict(key="answer", task_id=task, token=card["attention"]["token"],
                action="reply", text="Evening")
    assert client.post("/attention/submissions", json=body).json()["status"] == "submitted"
    wait_for(lambda: chats.chats[chat]["messages"][-1] == "Evening")
    assert chats.begun == [chat, chat]


def test_status_is_local_and_only_preflight_reads_reminders(macs):
    a, b = macs
    calls = []
    original = a.d.call

    def track(op, **args):
        calls.append(op)
        return original(op, **args)

    a.d.call = track
    view = rpc(a, "status")
    assert view == dict(status="ok", protocol=1, me=dict(install=LOW, mac=a.name), peer=None,
                        owner=None, enabled=False, revision=0, pending=None, ready=True,
                        reason=None)
    assert not calls
    first = rpc(a, "status", preflight=True)
    assert first.pop("proof") and first == view
    assert calls == ["lists", "read_many"]
    assert not a.store.writes and not a.worker.tasks
    assert rpc(a, "power", at=b.owner, revision=0, enabled=True)["reason"] == "wrong_install"
    for value in ("0", True, -1, 0.0):
        assert rpc(a, "power", at=a.owner, revision=value,
                   enabled=True)["reason"] == "invalid_revision"
    assert power(a, True)["enabled"]
    assert a.act("deactivate")["status"] == "ok"
    assert rpc(a, "power", at=a.owner, revision=1, enabled=True)["reason"] == "stale_revision"
    assert not rpc(a, "status")["enabled"]


@pytest.mark.parametrize("local_on,peer_on", [(False, False), (True, False),
                                              (False, True), (True, True)])
@pytest.mark.parametrize("target", [0, 1])
def test_adoption_and_return_preserve_power_and_scope(macs, local_on, peer_on, target):
    a, b = macs
    for mac, active in zip(macs, (local_on, peer_on), strict=True):
        if active:
            assert mac.act("activate")["status"] == "ok"
        with mac.d.setup.locked() as db:
            state = mac.d.setup.read(db)
            state["selected_list_ids"] = ["list", "list2"] if mac is a else ["list"]
            mac.d.setup.save(db, state)
    chosen = macs[target]
    standby = macs[1 - target]
    old = switch(a, b, chosen)
    for mac in macs:
        view = rpc(mac, "status")
        assert view["enabled"] is (mac is chosen and (local_on or peer_on))
        assert view["owner"] == {"install": chosen.owner, "mac": chosen.name}
        assert view["peer"]["install"] != mac.owner and view["pending"] is None
        for action in ("activate", "deactivate"):
            assert mac.act(action) == dict(status="conflict", reason="paired_power_required")
    assert power(standby, True)["reason"] == "pickup_on_other_mac"
    before = rpc(chosen, "status")["revision"]
    assert power(chosen, False)["enabled"] is False
    switch(a, b, standby)
    assert not rpc(standby, "status")["enabled"]
    assert power(standby, True)["enabled"]
    switch(a, b, chosen)
    assert rpc(chosen, "power", at=chosen.owner, revision=before,
               enabled=False)["reason"] == "stale_revision"
    assert rpc(a, "switch", **old)["reason"] == "stale_operation"
    assert rpc(chosen, "status")["enabled"]
    assert a.d._selected() == ["list", "list2"] and b.d._selected() == ["list"]


@pytest.mark.parametrize("target", [0, 1])
@pytest.mark.parametrize("lost_after", range(5))
def test_lost_answer_restart_and_fresh_client_at_every_boundary(macs, target, lost_after):
    a, b = macs
    a.act("activate")
    chosen = macs[target]
    begin = request(a, b, chosen)
    reply = rpc(a, "switch", **begin)
    for _ in range(lost_after):
        reply = relay(a, b, reply)
    for mac in macs:
        mac.restart()
    coord, follower = (rpc(m, "status") for m in macs)
    pending = dict(id=begin["id"], to=rpc(chosen, "status")["me"])
    assert coord["pending"] == (pending if lost_after < 4 else None)
    assert follower["pending"] == (pending if lost_after in (1, 2) else None)
    for mac, view in zip(macs, (coord, follower), strict=True):
        if view["pending"]:
            assert not view["enabled"]
            assert mac.act("ready", "r1")["reason"] == "switch_pending"
            assert power(mac, True)["reason"] == "switch_pending"
    finish(a, b, resume(a, begin))
    assert resume(a, begin) == DONE
    assert rpc(a, "switch", **begin) == DONE
    for mac in macs:
        view = rpc(mac, "status")
        assert view["owner"]["install"] == chosen.owner
        assert view["enabled"] is (mac is chosen)
        assert view["pending"] is None


def test_opposite_switches_from_two_clients_share_one_compare_and_swap(macs):
    a, b = macs
    requests = [request(a, b, choose) for choose in macs]
    barrier = threading.Barrier(2)

    def choose(begin):
        barrier.wait(5)
        return rpc(a, "switch", **begin)

    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(workers.map(choose, requests))
    accepted = [i for i, r in enumerate(results) if r["status"] == "ok"]
    assert len(accepted) == 1
    winner = accepted[0]
    assert results[1 - winner] == dict(status="conflict", reason="switch_pending")
    assert resume(a, requests[winner]) == results[winner]
    finish(a, b, results[winner])
    assert rpc(a, "status")["owner"]["install"] == requests[winner]["to"]


def test_crossed_power_gets_two_party_refusal_and_keeps_newer_power(macs):
    a, b = macs
    switch(a, b, b)
    begin = request(a, b, a)
    offered = rpc(a, "switch", **begin)
    assert power(b, True)["enabled"]
    rejected = relay(a, b, offered)
    assert rejected["next"]["params"]["receipt"]["body"]["kind"] == "refused"
    a.restart()
    assert resume(a, begin) == offered
    answer = relay(a, b, rejected)
    assert answer == dict(status="conflict", reason="stale_revision")
    assert not rpc(a, "status")["pending"]
    assert rpc(a, "status")["owner"]["install"] == HIGH and rpc(b, "status")["enabled"]
    switch(a, b, a)
    assert rpc(a, "status")["enabled"] and not rpc(b, "status")["enabled"]


def test_pins_and_receipts_resist_edits_reordering_and_replay_after_return(macs):
    a, b = macs
    a.act("activate")
    begin = request(a, b, a)
    broken = copy.deepcopy(begin)
    broken["peer_proof"]["body"]["enabled"] = True
    assert rpc(a, "switch", **broken)["reason"] == "invalid_receipt"
    offered = rpc(a, "switch", **begin)
    applied = relay(a, b, offered)
    ack = applied["next"]["params"]
    for change in (dict(guard=[] if ack["receipt"]["body"]["guard"] else ["f" * 64]),
                   dict(kind="committed", to=a.owner), dict(offer="0" * 64)):
        broken = copy.deepcopy(ack)
        broken["receipt"]["body"].update(change)
        assert rpc(a, "switch", **broken)["reason"] == "invalid_receipt"
    assert rpc(a, "switch", **dict(ack, id=str(uuid4())))["reason"] == "unknown_operation"
    assert rpc(b, "switch", **ack)["reason"] == "wrong_install"
    assert not rpc(a, "status")["enabled"]
    finish(a, b, applied)
    switch(a, b, b)
    switch(a, b, a)
    for mac, params in ((a, ack), (b, offered["next"]["params"]), (a, begin)):
        assert rpc(mac, "switch", **params)["reason"] == "stale_operation"
    assert rpc(a, "status")["enabled"]


def test_wrong_id_profile_coordinator_and_changed_pair_fail_before_mutation(macs, world):
    a, b = macs
    begin = request(a, b, b)
    for changes, reason in [
        (dict(peer=dict(install=b.owner.upper(), mac=b.name)), "invalid_identity"),
        (dict(peer=dict(install=a.owner, mac="Clone")), "wrong_coordinator"),
        (dict(to=str(uuid4())), "wrong_install"),
        (dict(id="bad"), "invalid_identity"),
        (dict(profile="private"), "wrong_profile"),
        (dict(peer=dict(install=b.owner, mac="Spoof")), "wrong_peer"),
        (dict(peer_revision=9), "stale_revision"),
        (dict(enabled=True), "power_changed"),
    ]:
        assert rpc(a, "switch", **dict(begin, **changes))["reason"] == reason
    assert rpc(b, "switch", **dict(begin, at=b.owner, peer=rpc(a, "status")["me"])
               )["reason"] == "wrong_coordinator"
    assert rpc(a, "switch", **{k: v for k, v in begin.items()
                               if k != "peer_proof"})["reason"] == "unsupported_peer"
    other = world("Third", ONE, owner="dddddddd-dddd-4000-8000-00000000000d")
    other.d.profile = "work"
    assert rpc(a, "switch", **request(a, other, other))["reason"] == "wrong_peer"
    assert rpc(a, "status")["pending"] is None
    switch(a, b, b)
    replacement = world("Replacement", ONE, owner="cccccccc-cccc-4000-8000-00000000000c")
    assert rpc(a, "switch", **request(a, replacement, replacement))["status"] == "conflict"
    b.restart(mac="Cloned Air")
    assert rpc(b, "status") == dict(status="setup_required", reason="install_changed")
    assert not b.d.preview()["pickup_enabled"]


def test_unready_target_does_not_disable_source_and_recovery_needs_both_macs(macs):
    a, b = macs
    assert a.act("activate")["status"] == "ok"
    b.store.down = True
    begin = request(a, b, b)
    assert rpc(a, "switch", **begin) == dict(status="unavailable", reason="reminders_unavailable")
    assert rpc(a, "status")["enabled"] and not rpc(a, "status")["pending"]
    b.store.down = False
    offered = rpc(a, "switch", **request(a, b, b))
    b.store.down = True
    rejected = relay(a, b, offered)
    assert not rpc(a, "status")["enabled"]
    assert relay(a, b, rejected) == dict(status="unavailable", reason="reminders_unavailable")
    assert rpc(a, "status")["enabled"] and not rpc(b, "status")["enabled"]


def test_validate_only_import_candidates_but_count_their_collisions(macs):
    a, b = macs
    b.store.rows.append(dict(b.snap("r1"), id="shopping", title="Shopping", externalId=None))
    assert rpc(b, "status", preflight=True)["ready"]
    b.store.find("r1")["title"] = "[Agent · Ready] Order milk"
    b.store.rows[-1]["externalId"] = b.snap("r1")["externalId"]
    assert rpc(b, "status", preflight=True)["reason"] == "ambiguous_identity"
    assert rpc(a, "switch", **request(a, b, b))["status"] == "setup_required"
    b.store.rows[-1]["externalId"] = None
    b.store.find("r1")["externalId"] = None
    assert rpc(b, "status", preflight=True)["reason"] == "missing_identity"


def test_enabled_handoff_uses_the_receiving_macs_pickup_lists(macs):
    source, target = macs
    assert source.act("activate")["status"] == "ok"
    excluded = target.store.find("r1")
    excluded.update(title="[Agent · Ready] Leave this here", externalId=None)
    original = copy.deepcopy(excluded)
    included = dict(reminder("picked", "[Agent · Ready] Start this"), calendarId="list2")
    target.store.rows.append(included)
    agent_settings.save(target.home, {"pickup_lists": ["list2"]})
    assert rpc(target, "status", preflight=True)["ready"]
    switch(source, target, target)
    assert target.act("tick")["status"] == "ok"
    assert [row["expected"]["externalId"] for row in target.rows()] == ["ext-picked"]
    assert target.admission.starts == 1 and source.admission.starts == 0
    assert excluded == original


def test_unreadable_pickup_settings_hold_import_but_allow_running_work_to_finish(macs):
    a, b = macs
    assert b.act("activate")["status"] == "ok"
    assert b.act("ready", "r1")["status"] == "ok"
    b.tick()
    task = b.row("r1")["task_id"]
    b.store.rows.append(reminder("later", "[Agent · Ready] Later"))
    switch(a, b, b)
    path = b.home / agent_settings.FILE
    path.write_text('{"pickup_lists":"damaged"}')
    assert rpc(b, "status", preflight=True)["reason"] == "pickup_lists_unreadable"
    b.worker.tasks[task] = "result"
    assert b.act("tick")["status"] == "ok"
    assert b.row("r1")["status"] == "result"
    assert b.row("later") is None
    path.write_text('{"pickup_lists":["list"]}')
    assert b.act("tick")["status"] == "ok"
    assert b.row("later") is not None


@pytest.mark.parametrize("problem", ["missing_identity", "identity_too_large",
                                     "ambiguous_identity", "guard_too_large"])
def test_incomplete_or_unbounded_outgoing_journal_fails_closed(macs, problem, monkeypatch):
    a, b = macs
    a.act("activate")
    a.act("ready", "r1")
    with a.d.store.locked() as db:
        row = a.row("r1")
        if problem == "guard_too_large":
            monkeypatch.setattr(pickup, "MAX_DIGESTS", 0)
        else:
            row["expected"].update({"missing_identity": {"externalId": None},
                                    "identity_too_large": {"externalId": "x" * 1025},
                                    "ambiguous_identity": {"id": "another"}}[problem])
            db.execute("UPDATE delegated SET state=?", (json.dumps(row),))
            db.commit()
    begin = request(a, b, b)
    assert rpc(a, "switch", **begin) == dict(status="setup_required", reason=problem)
    assert rpc(a, "status")["enabled"] and not rpc(a, "status")["pending"]


@pytest.mark.parametrize("destination", [0, 1])
def test_late_icloud_claim_cannot_duplicate_finished_queued_or_recurring_work(world, destination):
    rows = [reminder(i, i, "Private instructions " + i, repeats=i == "series")
            for i in ("finished", "running", "queued", "series", "new")]
    macs = (world("Studio", rows, owner=LOW), world("Air", rows, owner=HIGH))
    source, target = macs[1 - destination], macs[destination]
    source.act("activate")
    for rid in ("finished", "running"):
        assert source.act("ready", rid)["status"] == "ok"
    assert source.occ("every", "series")["status"] == "ok"
    source.tick()
    source.worker.tasks[source.row("finished")["task_id"]] = "result"
    source.tick()
    assert source.act("accept", "finished")["status"] == "ok"
    assert source.snap("finished")["completed"] and not target.snap("finished")["completed"]
    assert source.act("ready", "queued")["status"] == "ok"
    source_starts = source.admission.starts
    for rid in ("finished", "queued", "running", "new"):
        target.store.find(rid)["title"] = "[Agent · Ready] " + rid
    offered = rpc(macs[0], "switch", **request(*macs, target))
    reply = offered
    while reply != DONE:
        assert "ext-finished" not in json.dumps(reply)
        assert "Private instructions" not in json.dumps(reply)
        reply = relay(*macs, reply)
    for mac in macs:
        mac.restart()
        mac.tick()
        mac.tick()
    assert target.admission.starts == 1
    assert [r["expected"]["externalId"] for r in target.rows()] == ["ext-new"]
    assert target.occ("every", "series") == dict(status="conflict", reason="previously_owned")
    assert target.occ("ready", "series", take_over=True)["reason"] == "previously_owned"
    for rid in ("finished", "queued", "running"):
        assert target.act("ready", rid)["reason"] == "previously_owned"
        assert target.act("take_over", rid)["reason"] == "previously_owned"
    assert source.admission.starts == source_starts
    assert source.act("ready", "new")["reason"] == "pickup_on_other_mac"
    assert source.worker.tasks[source.row("running")["task_id"]] == "active"
    source.worker.tasks[source.row("running")["task_id"]] = "result"
    assert source.act("accept", "running")["status"] == "ok"
    task = source.row("series", source.o)
    source.worker.tasks[task["task_id"]] = "result"
    assert source.occ("accept", occurrence_id=task["key"])["status"] == "ok"
    source.tick()
    assert len(source.rows("series", source.o)) == 1
    assert source.snap("running")["completed"] and not target.snap("running")["completed"]


@pytest.mark.parametrize("target_coord", [False, True])
def test_preexisting_local_queue_and_carry_forward_obey_incoming_guard(
        world, target_coord, monkeypatch):
    rows = [reminder("one", "One"), reminder("repeat", "Repeat", repeats=True),
            reminder("next", "Next", repeats=True)]
    a, b = world("Studio", rows, owner=LOW), world("Air", rows, owner=HIGH)
    source, target = (b, a) if target_coord else (a, b)
    for mac in (a, b):
        assert mac.act("activate")["status"] == "ok"
        assert mac.occ("every", "next")["status"] == "ok"
        with monkeypatch.context() as full:
            full.setattr(mac.admission, "admit", lambda **_: {})
            assert mac.act("ready", "one")["status"] == "ok"
            assert mac.occ("ready", "repeat")["status"] == "ok"
    finished = target.row("next", target.o)
    target.worker.tasks[finished["task_id"]] = "result"
    assert target.occ("accept", occurrence_id=finished["key"])["status"] == "ok"
    assert len(target.admission.queue) == 2
    starts = target.admission.starts
    switch(a, b, target)
    target.store.find("one")["notes"] = None
    target.tick()
    target.tick()
    assert target.notes("one") is None
    assert target.admission.starts == starts
    assert len(target.rows("next", target.o)) == 1
    assert target.row("next", target.o)["key"] == finished["key"]
    assert len(source.admission.queue) == 2


def test_paused_handoff_imports_only_after_selected_mac_is_powered(world):
    rows = [reminder("new", "[Agent · Ready] New")]
    a, b = world("Studio", rows, owner=LOW), world("Air", rows, owner=HIGH)
    switch(a, b, b)
    for mac in (a, b):
        mac.tick()
        assert not mac.worker.tasks
    assert power(b, True)["enabled"]
    b.restart()
    b.tick()
    b.tick()
    assert b.admission.starts == 1 and a.admission.starts == 0
    assert power(b, False)["enabled"] is False
    switch(a, b, a)
    a.tick()
    assert not a.worker.tasks


def test_registration_uses_callers_profile_and_old_http_tabs_get_an_actionable_refusal(
        macs, monkeypatch):
    import sys
    from contextvars import ContextVar
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from reminders_kanban import api, runtime
    from reminders_kanban.api import delegation, occurrence, pickup, preview
    from reminders_kanban.execution import tools

    a, b = macs
    here = ContextVar("profile", default=a.home)
    monkeypatch.setitem(sys.modules, "hermes_constants", SimpleNamespace(get_hermes_home=here.get))
    monkeypatch.setitem(sys.modules, "hermes_cli.config",
                        SimpleNamespace(load_config_readonly=lambda: {}))
    monkeypatch.setattr(tools, "register", lambda _: None)
    gateways = {}
    ctx = SimpleNamespace(register_rpc=lambda name, handler: gateways.update({name: handler}))
    runtime.register(ctx)
    runtime.register(SimpleNamespace())  # Older Hermes has no plugin RPC.
    assert set(gateways) == {
        "pickup.status", "pickup.switch", "pickup.power", "pickup.settings",
        "pickup.save_settings", "pickup.maximum", "pickup.efforts",
    }
    routes = {a.home: a, b.home: b}
    monkeypatch.setattr(pickup, "service", lambda home: routes[home].d)
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[preview.profile_home] = lambda: here.get()
    app.dependency_overrides[delegation.service] = lambda: routes[here.get()].d
    app.dependency_overrides[occurrence.service] = lambda: routes[here.get()].o
    client = TestClient(app)
    for mac in macs:
        here.set(mac.home)
        result = client.get("/pickup-owner")
        assert result.headers["cache-control"] == "no-store"
        assert result.json() == gateways["pickup.status"]({"profile": "default"}, session_id=None)
        assert result.json()["me"]["install"] == mac.owner
        assert gateways["pickup.status"]({}, session_id="chat")["reason"] == "sessionless_required"
    assert client.post("/pickup-owner", json={"enabled": True}).status_code == 405
    b.act("activate")
    here.set(a.home)
    reply = gateways["pickup.switch"](request(a, b, b), session_id=None)
    while reply != DONE:
        step = reply["next"]
        here.set(a.home if step["install"] == a.owner else b.home)
        reply = gateways["pickup.switch"](step["params"], session_id=None)
    for mac in macs:
        here.set(mac.home)
        for action in ("activate", "deactivate"):
            assert client.post("/delegation/actions", json={"action": action}).json() == {
                "status": "conflict", "reason": "paired_power_required"}
        if mac is a:
            for path, action in (("/delegation/actions", "ready"), ("/delegation/actions",
                                 "take_over"), ("/recurring/actions", "every")):
                assert client.post(path, json=dict(action=action, expected=a.snap("r1"))
                                   ).json()["reason"] == "pickup_on_other_mac"
    assert not a.worker.tasks and not b.worker.tasks


@pytest.mark.parametrize("recurring", [False, True])
def test_source_drains_dispatch_before_export_and_releases_locks_between_steps(
        world, monkeypatch, recurring):
    rows = [reminder("r", "Run", repeats=recurring)]
    a, b = world("Studio", rows, owner=LOW), world("Air", rows, owner=HIGH)
    a.act("activate")
    service = a.o if recurring else a.d
    with monkeypatch.context() as full:
        full.setattr(a.admission, "admit", lambda **_: {})
        assert service.apply("ready", expected=a.snap("r"))["status"] == "ok"
    begin = request(a, b, b)
    inside, release = threading.Event(), threading.Event()
    admit = a.admission.admit

    def slow_start(before_dispatch):
        def check(conn, task):
            allowed = before_dispatch(conn, task)
            if allowed:
                inside.set()
                assert release.wait(10)
            return allowed
        return admit(check)

    monkeypatch.setattr(a.admission, "admit", slow_start)
    with ThreadPoolExecutor(max_workers=2) as workers:
        tick = workers.submit(service.apply, "tick")
        assert inside.wait(10)
        handoff = workers.submit(rpc, a, "switch", **begin)
        try:
            with pytest.raises(TimeoutError):
                handoff.result(timeout=.15)
        finally:
            release.set()
        assert tick.result(timeout=10)["status"] == "ok"
        offer = handoff.result(timeout=10)
    assert a.admission.starts == 1
    assert not rpc(a, "status")["enabled"]
    with a.o.store.locked(wait=False), a.d.store.locked(wait=False):
        pass
    finish(a, b, offer)
    assert (b.occ("ready", "r") if recurring else b.act("ready", "r"))["reason"] == (
        "previously_owned")


def test_one_full_list_read_per_mac_and_no_dispatch_during_handshake(macs):
    a, b = macs
    reads = {}
    for mac in macs:
        calls = []
        def count(op, _calls=calls, _source=mac.d.call, **params):
            _calls.append(op)
            return _source(op, **params)
        mac.d.call = count
        reads[mac.owner] = calls
    switch(a, b, b)
    for mac in macs:
        assert reads[mac.owner].count("read_many") == 1
        assert not mac.worker.tasks and mac.store.writes == 0


def test_unknown_admitted_task_is_unexportable_and_lost_signing_identity_closes_the_gate(macs):
    a, b = macs
    with a.admission.conn:
        a.admission.conn.execute("INSERT INTO rk_admission VALUES ('orphan', NULL)")
    assert rpc(a, "switch", **request(a, b, b)) == dict(status="setup_required",
                                                         reason="missing_identity")
    with a.admission.conn:
        a.admission.conn.execute("DELETE FROM rk_admission WHERE task_id='orphan'")
    switch(a, b, b)
    assert power(b, True)["enabled"]
    (b.home / "reminders-kanban/pickup-signing.key").unlink()
    assert rpc(b, "status") == dict(status="setup_required", reason="install_changed")
    assert b.act("ready", "r1") == dict(status="setup_required", reason="install_changed")
    assert not b.d.preview()["pickup_enabled"]


def test_follower_losing_readiness_after_stage_cannot_drop_its_gate(macs):
    a, b = macs
    a.act("activate")
    begin = request(a, b, b)
    offer = rpc(a, "switch", **begin)
    applied = relay(a, b, offer)
    commit = relay(a, b, applied)
    b.store.down = True
    assert relay(a, b, commit) == dict(status="unavailable", reason="reminders_unavailable")
    assert all(not rpc(m, "status")["enabled"] for m in macs)
    assert all(rpc(m, "status")["pending"]["id"] == begin["id"] for m in macs)
    b.store.down = False
    finish(a, b, resume(a, begin))
    assert rpc(b, "status")["enabled"]
