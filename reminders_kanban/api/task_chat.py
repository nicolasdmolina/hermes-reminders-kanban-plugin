"""Authenticated, read-only preview of a task's Hermes chat. See task-chat-contract.md."""

import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from reminders_kanban.api import host_files
from reminders_kanban.api.preview import profile_home
from reminders_kanban.api.task_links import observe
from reminders_kanban.chat_preview import entries
from reminders_kanban.execution import typed
from reminders_kanban.execution.chat import ChatMissing, Chats, ChatUnavailable
from reminders_kanban.links import Links

router = APIRouter()


def read_chat(home, owner_id, link_id, occurrence=None, chats=None, linked=True):
    """The task's chat for the task-link page: the resolver's own scoping (owner, link,
    occurrence, the profile's store) decides which task; the chat is the one its row stores.

    The board's runs and comments are read again after the chat: a board prompt goes on its
    run before Hermes gets it, so every board prompt in the chat then has its run, and its
    instructions are never shown as words the person typed.

    linked: whether a file a message names can be previewed where this runs (``host_files``);
    when it cannot, a path stays text."""
    seen = {}

    def capture(**binding):
        observed = observe(**binding, home=home)
        seen.update(observed, binding=binding)
        return observed

    resolved = Links(home).resolve(owner_id, link_id, capture, occurrence)
    if resolved["status"] != "resolved":
        return {"status": resolved["status"]}
    task = seen["task"]
    session_id = task.get("session_id")
    base = {"status": "resolved", "task_id": task["id"], "now": time.time()}
    if not session_id:
        return {**base, "chat": None}  # a task from before chats: the thread view stays
    try:
        rows, pending, started, tip = (chats or Chats(home)).transcript(session_id)
        after = observe(**seen["binding"], home=home)
    except ChatMissing:
        return {**base, "chat": None, "missing": True}
    except (ChatUnavailable, KeyError):
        return {"status": "unavailable_owner"}
    if (after["task"]["id"], after["task"].get("session_id"), after["task"].get("assignee")) \
            != (task["id"], session_id, task.get("assignee")):
        return {"status": "unavailable_owner"}  # the task moved on mid-read: the next read shows it
    running = [row for row in pending if row.get("status") == "started"]
    live = (running[0].get("request_id") or True) if running else None
    preview = entries(rows, after["task"], after["runs"], after["comments"], live, started,
                      linked)
    requests = {((run.get("metadata") or {}).get("submit") or {}).get("request")
                for run in after["runs"]} - {None}
    # id: the task's chat itself, the logical session its turns are admitted on; a new id is a
    # new chat (the popup drops a take or a list meant for the one before), a new session alone
    # is not (compression continues the same chat on a new segment).
    # session: the chat to open in Desktop (Open in Hermes), the continuation read above.
    # conversation: which chat this is (the id the task is bound under, which compression
    # keeps): a slash command names it, and Open in Hermes for one opens only that chat.
    # turn: the turn running in the chat, as a waiting message's Steer names it: what the
    # popup's Steer from the box sends back, so its words go only into the turn on screen at the
    # press. Named from the running admission's own session, never the tip: compression starts
    # a new segment, but Hermes keeps the chat's admissions on its logical session.
    # queue: the person's own messages still waiting to run, or on their way into the running
    # turn until Hermes settles them with it (``typed.waiting``).
    turn = typed.running_turn(pending, running[0].get("target_session_id")) if running else None
    return {**base, "chat": {"id": session_id, "session": tip,
                             "conversation": task.get("conversation_id") or session_id,
                             "running": bool(running), "turn": turn,
                             "queued": sum(row.get("status") == "queued" for row in pending),
                             "queue": typed.waiting(pending, requests),
                             **preview}}


@router.get("/task-links/{owner_id}/{link_id}/chat")
def chat(owner_id: str, link_id: str, request: Request, occurrence: str | None = None):
    # Hermes' dashboard auth answers 401 before any plugin route runs without a session.
    home = profile_home()
    linked = host_files.reader(request) is not None
    result = (read_chat(home, owner_id, link_id, occurrence, linked=linked) if home
              else {"status": "unavailable_owner"})
    return JSONResponse(result, headers={"Cache-Control": "no-store"})
