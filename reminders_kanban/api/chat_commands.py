"""Slash commands typed in a task popup's box: the drawer's list and one command's run. See
chat-commands-contract.md."""

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, StrictStr

from reminders_kanban.api.chat_messages import _act, _answer
from reminders_kanban.execution import chat_commands

router = APIRouter()


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: StrictStr
    text: StrictStr
    # The chat the popup showed (the chat read's ``conversation``): compared with the task's,
    # never used to pick one.
    chat: StrictStr


@router.get("/task-links/{owner_id}/{link_id}/chat/commands")
def read(owner_id: str, link_id: str, chat: str, occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: {
        "status": "resolved", "menu": chat_commands.menu(admission, task_id, chat)}))


@router.post("/task-links/{owner_id}/{link_id}/chat/commands")
def run(owner_id: str, link_id: str, body: Command, occurrence: str | None = None):
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id:
                        chat_commands.run(admission, task_id, key=body.key, text=body.text,
                                          chat=body.chat)))
