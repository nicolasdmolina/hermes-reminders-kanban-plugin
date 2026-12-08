"""The chat card's lookup: any id of a task's chat finds the task, nothing else does."""

import contextlib
from types import SimpleNamespace

import pytest
from fake_chat import FakeChat
from fastapi import FastAPI
from fastapi.testclient import TestClient

from reminders_kanban.api import chat_card
from reminders_kanban.execution import TaskControl, board, runner
from reminders_kanban.execution.admission import Admission
from reminders_kanban.execution.chat import Chats, ChatUnavailable

# A task's chat compressed once ("chat-1" then "chat-1b"); any other id is a chat of its own.
LINEAGE = {"chat-1": ["chat-1", "chat-1b"], "chat-1b": ["chat-1", "chat-1b"]}


class Store:
    def __init__(self):
        self.sessions = SimpleNamespace(get=self.get)
        self.lineage = SimpleNamespace(lineage=lambda key: LINEAGE.get(key, [key]))

    def get(self, session_id):
        return None if session_id.startswith("gone") else {"id": session_id}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(chat_card, "profile_home", lambda: tmp_path)
    monkeypatch.setattr(Chats, "_store", lambda self: contextlib.nullcontext(Store()))
    app = FastAPI()
    app.include_router(chat_card.router)
    return TestClient(app)


def bind(home, chat):
    with board.connect_closing(board.path_for(home)) as conn:
        task_id = board.create_task(conn, title="Paint the fence", body="", assignee="default",
                                    idempotency_key=chat)
        board.bind_chat(conn, task_id, chat, chat)
    return task_id


def read(client, session):
    response = client.get("/chat-task", params={"session": session})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def task_of(client, session):
    return read(client, session)["task_id"]


def test_every_id_of_a_tasks_chat_finds_the_task(client, tmp_path):
    task_id = bind(tmp_path, "chat-1")
    assert task_of(client, "chat-1") == task_id
    assert task_of(client, "chat-1b") == task_id  # Desktop opens the compression continuation


def test_an_ordinary_chat_a_branch_and_a_deleted_chat_find_nothing(client, tmp_path):
    bind(tmp_path, "chat-1")
    assert read(client, "plain-1") == {"task_id": None, "queue": None}
    assert task_of(client, "fork-1") is None  # /branch starts another conversation
    assert task_of(client, "gone-1") is None


def test_without_the_plugins_store_nothing_is_created(client, tmp_path):
    assert task_of(client, "chat-1") is None
    assert not board.path_for(tmp_path).exists()


def test_an_unreadable_hermes_store_still_finds_a_chat_by_its_own_id(client, tmp_path,
                                                                      monkeypatch):
    def unreadable(self):
        raise ChatUnavailable("mid-write")

    task_id = bind(tmp_path, "chat-1")
    monkeypatch.setattr(Chats, "_store", unreadable)
    assert task_of(client, "chat-1") == task_id


def test_a_task_comes_with_the_queue_the_board_labels_queued_work_from(client, tmp_path):
    chats = FakeChat()
    a = Admission(tmp_path, chats=chats)
    runner._SWEPT.discard(str(a.path))
    try:
        a.set_maximum(1)
        ids = []
        for key in ("1", "2"):
            with a.serialized() as conn:
                ids.append(TaskControl(conn, a.kb).create(key, f"[RK] {key}", "Synthetic",
                                                          assignee="default"))
            a.ready(ids[-1])
        a.admit()
        with board.connect_closing(a.path) as conn:
            chat = board.get_task(conn, ids[0]).session_id
        assert read(client, chat) == {
            "task_id": ids[0],
            "queue": [{"task_id": ids[1], "reason": "board_capacity", "resumed": False}]}
    finally:
        chats.release_all()


def test_the_session_is_required(client):
    assert client.get("/chat-task").status_code == 422
