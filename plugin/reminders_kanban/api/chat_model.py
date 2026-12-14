"""The model and effort of a task's Hermes chat, read and picked from its popup. See
chat-model-contract.md."""

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, StrictStr

from reminders_kanban.api.chat_messages import _act, _answer
from reminders_kanban.execution import chat_model

router = APIRouter()


class Pick(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: StrictStr | None = None
    provider: StrictStr | None = None
    reasoning: StrictStr | None = None
    confirm: StrictStr | None = None  # the token of the confirmation Hermes asked for
    chat: StrictStr | None = None  # the chat that asked it
    speed: StrictStr | None = None  # the chat's speed: normal, fast or ultrafast


@router.get("/task-links/{owner_id}/{link_id}/chat/model")
def read(owner_id: str, link_id: str, occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: {
        "status": "resolved", "settings": chat_model.read(admission, task_id)}))


@router.post("/task-links/{owner_id}/{link_id}/chat/model")
def pick(owner_id: str, link_id: str, body: Pick, occurrence: str | None = None):
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: chat_model.pick(
        admission, task_id, model=body.model, provider=body.provider, reasoning=body.reasoning,
        confirm=body.confirm, chat=body.chat, speed=body.speed)))
