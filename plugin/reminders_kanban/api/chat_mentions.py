"""The ``@`` references a task popup's box suggests, from Hermes' own completion for the task's
chat. See chat-mentions-contract.md."""

from fastapi import APIRouter, Query

from reminders_kanban.api.chat_messages import _act, _answer
from reminders_kanban.execution import chat_mentions

router = APIRouter()


@router.get("/task-links/{owner_id}/{link_id}/chat/mentions")
def mentions(owner_id: str, link_id: str, word: str = Query(max_length=256),
             occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: {
        "status": "resolved", "items": chat_mentions.suggest(admission, task_id, word)}))
