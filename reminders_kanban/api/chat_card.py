"""Which task an open Hermes chat belongs to, for the chat card. See chat-card-contract.md."""

from fastapi import APIRouter, Query, Response

from reminders_kanban.api.preview import profile_home
from reminders_kanban.execution import board
from reminders_kanban.execution.admission import Admission, board_status
from reminders_kanban.execution.chat import ChatMissing, Chats, ChatUnavailable

router = APIRouter()

NONE = {"task_id": None, "queue": None}


def chat_task(home, session_id, chats=None):
    """The task whose chat this is, matched by conversation id as the agent tools do, with the
    admission queue the board labels queued work from. Reads only: never creates the store."""
    path = board.path_for(home)
    if not path.exists():
        return NONE
    try:
        conversation = (chats or Chats(home)).conversation(session_id)
    except ChatMissing:
        return NONE
    except ChatUnavailable:
        # Hermes' store is mid-write: an uncompressed chat's own id is its conversation id.
        conversation = session_id
    with board.connect_closing(path) as conn:
        conn.execute("PRAGMA query_only=ON")
        task = board.task_for_chat(conn, conversation)
    if task is None:
        return NONE
    limits = board_status(Admission(home, chats=chats))["limits"]
    return {"task_id": task.id, "queue": limits["queue"] if limits else None}


@router.get("/chat-task")
def chat_task_route(response: Response, session: str = Query(min_length=1, max_length=200)):
    response.headers["Cache-Control"] = "no-store"
    home = profile_home()
    return chat_task(home, session) if home else NONE
