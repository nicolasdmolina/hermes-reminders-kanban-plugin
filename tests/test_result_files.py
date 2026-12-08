"""Files a result hands back: the finish tool's ``files``, what the run records, what the
attention feed shows, and the route that previews one recorded file."""

import base64
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_attention import conversation  # noqa: F401
from test_delegation import ready, setup  # noqa: F401
from test_execution import settle, start, world  # noqa: F401

from reminders_kanban.api import result_files as route
from reminders_kanban.execution import board, tools

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
REPORT = "# Fence\n\nTwo coats of **blue**.\n"


def finish(world, chat_id, text, files=None):  # noqa: F811
    args = {"summary": text, **({"files": files} if files is not None else {})}
    return json.loads(tools.handle(tools.FINISH, args, home=world.home, chats=world.chats,
                                   conversation_id=chat_id, session_id=chat_id))


@pytest.fixture
def made(tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    (out / "report.md").write_text(REPORT)
    (out / "fence.png").write_bytes(PNG)
    (out / "quote.pdf").write_bytes(b"%PDF-1.4 synthetic")
    return out


def test_a_result_records_each_file_with_its_name_and_size(world, made):  # noqa: F811
    task = world.control.create("op", "[RK] Paint", "Paint the fence", assignee="default")
    run_id, chat_id = start(world, task)
    paths = [str(made / "report.md"), str(made / "fence.png"), str(made / "report.md")]
    assert finish(world, chat_id, "Painted it.", paths)["ok"]
    files = [{"path": str(made / "report.md"), "name": "report.md", "size": len(REPORT)},
             {"path": str(made / "fence.png"), "name": "fence.png", "size": len(PNG)}]
    assert board.get_run(world.conn, run_id).metadata["handback"]["files"] == files
    assert board.get_run(world.conn, run_id).metadata["files"] == files
    settle(world, task)
    assert world.control.observe(task)["state"] == "result"
    assert world.control.accept(task)
    assert board.get_run(world.conn, run_id).metadata["files"] == files  # kept after Accept


@pytest.mark.parametrize("given, said", [
    (["{made}/gone.txt"], "No file at {made}/gone.txt"),
    (["notes.txt"], "Not an absolute path: notes.txt"),
    (["~/notes.txt"], "Not an absolute path: ~/notes.txt"),
    (["{made}"], "Not a regular file: {made}"),
    (["{made}/report.md/"], "No file at {made}/report.md/"),
    (["{made}/missing/../report.md"], "No file at {made}/missing/../report.md"),
    (["{made}/report.md"] * 11, "Hand back at most 10 files"),
    ("{made}/report.md", "files must be a list"),
    ([7], "Not an absolute path: 7"),
])
def test_a_finish_naming_a_file_it_cannot_hand_back_is_refused(world, made, given, said):  # noqa: F811
    task = world.control.create("op", "[RK] Paint", "Paint the fence", assignee="default")
    run_id, chat_id = start(world, task)
    given = ([g.format(made=made) if isinstance(g, str) else g for g in given]
             if isinstance(given, list) else given.format(made=made))
    answer = finish(world, chat_id, "Painted it.", given)
    assert not answer["ok"] and said.format(made=made) in answer["message"]
    assert "call this tool again" in answer["message"]
    assert "handback" not in (board.get_run(world.conn, run_id).metadata or {})
    assert world.control.observe(task)["state"] == "active"
    assert finish(world, chat_id, "Painted it.", [str(made / "report.md")])["ok"]


def test_a_file_is_recorded_as_the_os_resolves_the_given_path(world, made, tmp_path):  # noqa: F811
    (tmp_path / "elsewhere" / "deep").mkdir(parents=True)
    (tmp_path / "elsewhere" / "note.txt").write_text("the note")
    (made / "link").symlink_to(tmp_path / "elsewhere" / "deep")
    task = world.control.create("op", "[RK] Paint", "Paint the fence", assignee="default")
    run_id, chat_id = start(world, task)
    given = f"{made}/link/../note.txt"  # the OS reads elsewhere/note.txt; made/note.txt is absent
    assert finish(world, chat_id, "Painted it.", [given])["ok"]
    assert board.get_run(world.conn, run_id).metadata["files"] == [
        {"path": given, "name": "note.txt", "size": len("the note")}]


def test_a_result_without_files_is_unchanged(world):  # noqa: F811
    task = world.control.create("op", "[RK] Paint", "Paint the fence", assignee="default")
    run_id, chat_id = start(world, task)
    assert finish(world, chat_id, "Painted it.", [])["ok"]
    metadata = board.get_run(world.conn, run_id).metadata
    assert "files" not in metadata and "files" not in metadata["handback"]


def test_the_feed_lists_a_results_files_and_says_which_are_gone(conversation, tmp_path):  # noqa: F811
    attention, source, owner, _, phase, _ = conversation
    kept, gone = tmp_path / "report.md", tmp_path / "gone.csv"
    kept.write_text("# Done\n")
    recorded = [{"path": str(kept), "name": "report.md", "size": 7},
                {"path": str(gone), "name": "gone.csv", "size": 12}]
    runs = {}
    observe = owner.observe
    owner.observe = lambda task: dict(observe(task), runs=list(runs.values()))
    owner.tasks["0"] = "result"  # a result with no files first
    phase("result")
    assert "files" not in attention.feed()["tasks"][0]["attention"]
    phase("result")
    result = attention.feed()["tasks"][0]["attention"]
    runs[result["run_id"]] = {"id": result["run_id"], "metadata": {"files": recorded}}
    feed = attention.feed()
    shown = feed["tasks"][0]["attention"]
    assert shown["files"] == [
        {"index": 0, "name": "report.md", "size": 7, "available": True, "path": str(kept)},
        {"index": 1, "name": "gone.csv", "size": 12, "available": False, "path": str(gone)}]
    assert shown["files_mac"] == attention.owner.mac and shown["token"] == result["token"]
    assert all("files" not in event for event in feed["events"])  # the journal is as handed back
    assert source.writes == 0  # nothing goes to the reminder
    phase("question")
    assert "files" not in attention.feed()["tasks"][0]["attention"]


@pytest.fixture
def served(world, made, monkeypatch):  # noqa: F811
    task = world.control.create("op", "[RK] Paint", "Paint the fence", assignee="default")
    run_id, chat_id = start(world, task)
    other = world.control.create("op2", "[RK] Sand", "Sand the deck", assignee="default")
    big = made / "big.txt"
    big.write_text("x" * 64)
    names = ["report.md", "fence.png", "quote.pdf", "big.txt"]
    assert finish(world, chat_id, "Painted it.", [str(made / n) for n in names])["ok"]
    app = FastAPI()
    app.include_router(route.router)
    monkeypatch.setattr(route, "profile_home", lambda: world.home)
    monkeypatch.setattr(route, "TEXT_LIMIT", 40)
    return TestClient(app), task, run_id, other


def test_the_route_previews_text_markdown_and_images(served):
    client, task, run_id, _ = served
    response = client.get(f"/result-files/{task}/{run_id}/0")
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"status": "ok", "name": "report.md", "size": len(REPORT),
                               "kind": "markdown", "text": REPORT}
    image = client.get(f"/result-files/{task}/{run_id}/1").json()
    assert (image["kind"], image["media_type"]) == ("image", "image/png")
    assert base64.b64decode(image["data"]) == PNG
    assert client.get(f"/result-files/{task}/{run_id}/2").json() == {
        "status": "not_previewable", "name": "quote.pdf"}
    assert client.get(f"/result-files/{task}/{run_id}/3").json() == {
        "status": "too_large", "name": "big.txt"}


def test_the_route_serves_only_a_file_recorded_on_that_run(served, made):
    client, task, run_id, other = served
    for path in (f"/result-files/{other}/{run_id}/0", f"/result-files/{task}/{run_id + 1}/0",
                 f"/result-files/{task}/{run_id}/4", f"/result-files/{task}/{run_id}/-1",
                 f"/result-files/{task}/{run_id}/../0"):
        response = client.get(path)
        assert response.status_code == 404 and "text" not in response.text
    asked = client.get(f"/result-files/{task}/{run_id}/0", params={"path": "/etc/hosts"}).json()
    assert asked["name"] == "report.md" and "localhost" not in asked["text"]
    assert client.post(f"/result-files/{task}/{run_id}/0").status_code == 405


def test_the_route_says_a_file_is_missing(served, made, monkeypatch):
    client, task, run_id, _ = served
    (made / "report.md").unlink()
    assert client.get(f"/result-files/{task}/{run_id}/0").json() == {
        "status": "missing", "name": "report.md"}
    monkeypatch.setattr(route, "profile_home", lambda: None)
    assert client.get(f"/result-files/{task}/{run_id}/1").json() == {
        "status": "unavailable_owner"}
