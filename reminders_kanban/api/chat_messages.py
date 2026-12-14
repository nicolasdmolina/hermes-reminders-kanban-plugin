"""Messages the person sends into a task's chat from its popup, and Remove, Steer and Edit for
one still waiting. See chat-messages-contract.md."""

from typing import Literal

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, StrictStr

from reminders_kanban.api.preview import profile_home
from reminders_kanban.api.task_links import observe
from reminders_kanban.execution import typed
from reminders_kanban.execution.admission import Admission
from reminders_kanban.links import Links

router = APIRouter()


class Attachment(BaseModel):
    """A file or picture as the popup sends it: its name and its bytes as a base64 ``data:`` URL,
    never a path (``typed.checked``)."""
    model_config = ConfigDict(extra="forbid")
    kind: Literal["image", "file"]
    name: StrictStr
    data: StrictStr


class Message(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: StrictStr
    text: StrictStr
    attachments: list[Attachment] | None = None
    # ``redirect``: into the running turn the popup showed (``turn``), as Desktop's Redirect.
    intent: Literal["queue", "redirect"] = "queue"
    turn: StrictStr | None = None  # the chat read's running turn, for a redirect
    # The chat the popup showed, for the words after /queue or /steer: checked, never a target.
    chat: StrictStr | None = None


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["remove", "steer", "edit"]
    key: StrictStr | None = None  # a Steer press's or an edit's own key (``typed``)
    turn: StrictStr | None = None  # the turn the row was offered Steer under (the row's own)
    text: StrictStr | None = None  # an edit's words


def _answer(result):
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


def _act(owner_id, link_id, occurrence, act):
    """The resolver's own scoping (owner, link, occurrence, the profile's store) decides which
    task, exactly as the chat read does; nothing in the request names a chat, session or path.
    An older occurrence takes no message."""
    home = profile_home()
    if not home:
        return {"status": "unavailable_owner"}
    resolved = Links(home).resolve(owner_id, link_id,
                                   lambda **binding: observe(**binding, home=home), occurrence)
    if resolved["status"] != "resolved":
        return {"status": resolved["status"]}
    if resolved["historical"]:
        return {"status": "refused", "reason": "closed"}
    try:
        return act(Admission(home), resolved["binding"]["task"])
    except typed.WentIn as went:
        return went.answer  # the key's Redirect already put the words into its turn
    except typed.Refused as refused:
        return {"status": "refused", "reason": refused.reason,
                **({"message": refused.message} if refused.message else {})}


@router.post("/task-links/{owner_id}/{link_id}/chat/messages")
def send(owner_id: str, link_id: str, body: Message, occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    if body.intent == "redirect":
        if body.attachments or body.chat is not None:
            return _answer({"status": "refused", "reason": "invalid"})
        return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id:
                            typed.redirect(admission, task_id, key=body.key, text=body.text,
                                           turn=body.turn)))
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: {
        "status": "sent",
        "message": typed.send(
            admission, task_id, key=body.key, text=body.text, chat=body.chat,
            attachments=[item.model_dump() for item in body.attachments or []])}))


@router.get("/task-links/{owner_id}/{link_id}/chat/blocked")
def blocked(owner_id: str, link_id: str, occurrence: str | None = None):
    # Whether the running turn waits on the person: the box then only queues (Desktop's own).
    return _answer(_act(owner_id, link_id, occurrence, lambda admission, task_id: {
        "status": "resolved", **typed.blocked(admission, task_id)}))


@router.post("/task-links/{owner_id}/{link_id}/chat/messages/{message_id}")
def change(owner_id: str, link_id: str, message_id: str, body: Change,
           occurrence: str | None = None):
    def remove(admission, task_id):
        typed.withdraw(admission, task_id, message_id)
        return {"status": "removed"}

    def steer(admission, task_id):
        return {"status": "steering", "message": typed.steer(
            admission, task_id, message_id, key=body.key, turn=body.turn)}

    def edit(admission, task_id):
        return {"status": "edited", "message": typed.edit(
            admission, task_id, message_id, key=body.key, text=body.text)}

    return _answer(_act(owner_id, link_id, occurrence, {
        "remove": remove, "steer": steer, "edit": edit}[body.action]))
