"""The model and effort of a task's Hermes chat, read and picked from its popup (task chat
parity, ticket 06): the regular chat's model and effort pills.

Hermes' chat is the only truth about what the chat runs on. The popup only asks Hermes to change
it. A pick changes that chat only, as a pick in the regular chat does: the task keeps the model it
was delegated with (``tasks.launch``, which the card names and a chat made again starts on).

- Read (``read``): what Hermes reports for the chat now (``Chats.settings``): the model and level
  it applied, so the pills show the chat's own, plus ``pending``: a pick Hermes keeps for the next
  turn, which it may still refuse or ask to confirm then. Where Hermes does not say the level yet
  (it reports none for a chat it has not built an agent for), the level on the task's own record
  stands in, and where neither names one the pills show Hermes' own level (``default``), as
  Desktop's do. Reading never opens the chat (``Chats.settings``).
- Pick (``pick``): one model (with its provider, and optionally its level: the model menu's
  options on another model's row) or one effort, for the chat the read named (``chat``: a chat
  made again for the task since takes nothing from it), sent the way Desktop's composer sends it
  (``Chats.configure``): Hermes' ``session.mutate`` on the task's chat, which changes that
  chat's own settings, never Hermes' default. A pick made while a turn runs is ``deferred``:
  Hermes keeps it and resolves it when the turn ends. One Hermes wants confirmed (an expensive
  model) answers ``confirm`` with Hermes' own words, its token and the chat it came from, and
  changes nothing. Sent again with that token and that chat, Hermes applies it only while the
  token still binds it: the same target over the same model at the same chat revision; otherwise
  it asks again with a fresh one. A yes for a chat the task no longer holds sends nothing.
- Speed (ticket 09): the chat's speed tier, as Desktop's Fast switch sets it: Hermes'
  ``config.set`` with key ``fast`` on the chat's own session (``Chats.speed``), never Hermes'
  settings. Hermes refuses a fast tier the chat's route does not support (``failed``). The read
  says ``fast`` and ``tier`` as Hermes reports them for the chat.
- Picks run under the board's lock (``Admission.serialized``). A task without a chat refuses
  them (``no_chat``), and so does one the person decided on (``closed``): a check-off the
  workflows recognized stands, or the task is finished (the acceptance a check-off leads to
  takes its mark back, so a done or archived task counts too). That is read when the request
  arrives and again right before each ``session.mutate`` goes out, with the task still holding
  the same chat (else ``gone``).

Refusals (``typed.Refused``): ``invalid`` (not one model with its provider, one of Hermes'
levels, or both; a pick that names no chat; or a confirm that is no token), ``no_chat``,
``closed``, ``gone`` (the chat was deleted, or the task holds another one now than the one named
or attached),
``unavailable`` (Hermes could not be reached:
nothing was picked), ``unconfirmed`` (no answer came: the next read says what the chat runs on)
and ``failed`` (Hermes refused the pick; ``message`` is its words).
"""

import json
import re
import time

from reminders_kanban import agent_settings
from reminders_kanban.execution import board
from reminders_kanban.execution.chat import (
    SPEEDS,
    ChatMissing,
    ChatUnavailable,
    Declined,
    NoReply,
)
from reminders_kanban.execution.typed import WAIT, Refused

# A model or provider name: one word, never a flag (Hermes reads the model as typed ``/model``
# input, ``switch_model(raw_input=...)``).
NAME = re.compile(r"[^\s-][^\s]{0,199}")
# Hermes' confirm token: one word (a sha256 hex digest today).
TOKEN = re.compile(r"[^\s]{1,256}")
FINISHED = ("done", "archived")


def _own(task):
    """The task's own model on record (``agent_settings.task_launch``), or None."""
    try:
        return agent_settings.task_launch(json.loads(task.launch)) if task.launch else None
    except (ValueError, TypeError, agent_settings.Invalid):
        return None


def _chat(conn, task_id):
    task = board.get_task(conn, task_id)
    if task is None or not task.session_id:
        raise Refused("no_chat")
    return task


def _closed(conn, task_id):
    """Whether the person decided on the task: a recognized check-off stands, or it is finished
    (accepted, which takes that mark back, or archived)."""
    task = board.get_task(conn, task_id)
    return task is None or task.status in FINISHED or board.checked_off(conn, task_id)


def _holding(conn, task_id, session_id):
    """Refuse unless the task still holds this chat and nobody decided on it."""
    task = _chat(conn, task_id)
    if task.session_id != session_id:
        raise Refused("gone")
    if _closed(conn, task_id):
        raise Refused("closed")
    return task


def _settings(admission, session_id):
    try:
        return admission.runner.chats.settings(session_id, deadline=time.monotonic() + WAIT)
    except ChatMissing:
        raise Refused("gone") from None
    except ChatUnavailable:
        raise Refused("unavailable") from None


def read(admission, task_id):
    """The chat's model, effort and speed: ``{"model", "provider", "reasoning", "wire", "fast",
    "tier", "pending", "default", "closed", "chat"}``. ``pending``: the pick waiting for the
    next turn (``chat.waiting_pick``), or None. ``default``: Hermes' own level for a chat that
    names none (the profile's, ``agent_settings.default_level``). ``closed``: the person decided
    (``_closed``), so a pick would be refused. ``chat``: the chat read (the task's own, through
    compression), which a pick names back. Raises ``Refused``."""
    with admission.reading() as conn:
        task = _chat(conn, task_id)
        closed = _closed(conn, task_id)
    now = _settings(admission, task.session_id)
    own = _own(task)
    if now["reasoning"] is None and own and own.get("reasoning"):
        now = {**now, "reasoning": own["reasoning"]}
    return {**now, "default": agent_settings.default_level(admission.home), "closed": closed,
            "chat": task.session_id}


def _word(value):
    return isinstance(value, str) and TOKEN.fullmatch(value)


def _valid(model, provider, reasoning, confirm, chat, speed=None):
    if speed is not None:
        if speed not in SPEEDS or not _word(chat) or any(
                field is not None for field in (model, provider, reasoning, confirm)):
            raise Refused("invalid")  # a speed is its own pick, for the chat the read named
        return
    if reasoning is not None and reasoning not in agent_settings.EFFORTS:
        raise Refused("invalid")
    if not _word(chat):
        raise Refused("invalid")  # every pick names the chat its read showed
    if confirm is not None and not (model is not None and _word(confirm)):
        raise Refused("invalid")  # a yes names its warning's token, for a model
    if reasoning is not None and model is None and provider is None:
        return
    if not (isinstance(model, str) and isinstance(provider, str)
            and NAME.fullmatch(model) and NAME.fullmatch(provider)):
        raise Refused("invalid")


def pick(admission, task_id, *, model=None, provider=None, reasoning=None, confirm=None,
         chat=None, speed=None):
    """Pick the chat's model (``model`` with its ``provider``, and ``reasoning`` when the pick
    names its level too) or its effort (``reasoning`` alone). ``chat``: the chat the pick is for,
    which every pick names: the read's ``chat`` the pills showed, or for a yes the ``chat`` of
    the ``confirm`` answer; refused as ``gone`` when the task holds another chat now. ``confirm``:
    the token of the confirmation Hermes asked for this model and the person said yes to.
    ``speed`` alone (``SPEEDS``) is the chat's speed (``Chats.speed``): Hermes keeps it on that
    chat's session for its next turns, and refuses a fast one its route does not support.
    Returns ``{"status": "applied" | "deferred"}``, or ``{"status": "confirm", "message",
    "token", "chat"}`` when Hermes asks to confirm it first: nothing changed. Raises
    ``Refused``."""
    _valid(model, provider, reasoning, confirm, chat, speed)
    with admission.serialized() as conn:
        deadline = time.monotonic() + WAIT
        session_id = _chat(conn, task_id).session_id
        if chat != session_id:
            raise Refused("gone")  # the pills showed a chat the task no longer holds
        _holding(conn, task_id, session_id)

        def still():
            # A tick of the workflows takes no lock: a check-off may land while the call attaches.
            _holding(conn, task_id, session_id)

        try:
            if speed is not None:
                admission.runner.chats.speed(session_id, speed, deadline=deadline, still=still)
                return {"status": "applied"}
            answer = admission.runner.chats.configure(
                session_id, model=model, provider=provider, reasoning=reasoning,
                confirm=confirm, deadline=deadline, still=still)
        except ChatMissing:
            raise Refused("gone") from None
        except NoReply:
            raise Refused("unconfirmed") from None
        except Declined as refusal:
            raise Refused("failed", str(refusal)) from None
        except ChatUnavailable:
            raise Refused("unavailable") from None
        if answer.get("confirm_required"):
            message = answer.get("confirm_message") or ""
            if not (message.strip() and answer.get("confirm_token")):
                # Switch anyway is offered only for Hermes' own warning, with its token.
                raise Refused("failed", message)
            return {"status": "confirm", "message": message, "token": answer["confirm_token"],
                    "chat": session_id}
        return {"status": "deferred" if answer.get("deferred") else "applied"}
