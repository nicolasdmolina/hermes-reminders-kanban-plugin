"""Each task's work runs in one ordinary Hermes chat, through public Hermes surfaces only.

The chat is the task (``docs/adr/004-real-agent-chats.md``): every turn in it belongs to the
task, whoever started it.

- Turns: the gateway's WebSocket (``hermes gateway attach``). The first turn creates the chat
  (``session.create``, source ``cli``, titled after the reminder); later ones attach to it
  (``session.resume``). The task is bound to the chat before anything is sent. The prompt goes in
  with ``prompt.submit`` as a finite turn (``finite: true``, never ``unattended``), the same
  single-query approval rules ``hermes chat -q`` gets. Hermes replies only once the prompt is
  committed, with its admission id: the proof the turn exists. Each submit carries its own
  request id, so a lost reply is settled from Hermes' store by that id, never by sending again.
- Watching: the profile's read-only Hermes persistence handle: the turn's
  admission (queued, started, terminal), and the chat's queue.
- Messages from the task popup (``say``): what Desktop's composer sends, an ordinary prompt (no
  ``finite``) under the id Hermes answers when attached, as a board turn goes, queued behind a
  running turn. Remove (``withdraw``) is Desktop's queue remove, and Steer (``steer``) its queue
  steer: ``prompt.steer_queued`` hands one waiting message to the turn running now. Files and
  pictures go with one as Desktop's composer sends them (``composed``): staged on the same
  connection from the bytes the popup sent, never from a path.
- Slash commands from the popup (``command``): Hermes' command list for the chat's newest
  segment (``commands.catalog``, never attached), then at most one of ``COMMAND_METHODS`` there.
  A skill sent from Desktop reads back as the ``/skill words`` typed (``invoked``), as in Hermes'
  own chat history.
- Stop: what Desktop sends to stop a chat, for every prompt in it (the chat is the task): each
  queued prompt is withdrawn and the running one interrupted (``prompt.cancel``, Desktop's
  queue remove, which on a running prompt interrupts it as its Stop button's
  ``session.interrupt`` does), a lost one resolved (``prompt.resolve_unknown``), then its
  background processes and async delegations ended (``process.stop``, Desktop's /stop).
  Verified once Hermes acknowledged those calls and its store shows nothing queued, running or
  lost in the chat, with every board submit accounted for; a deleted chat has nothing left.
  Like any Hermes chat, a background process's completion notice can wake it later; that is a
  new message after the stop.
- Results: a handback is judged by identity, never by queue order (``standing``): the turn it
  came from and every prompt claimed by then. It answers the chat only once that turn
  completed, nothing was steered into it, and no other prompt was claimed since.
- Approvals: board turns never start on a profile where single-query turns are looser than
  ``approvals.cron_mode``, which scheduled jobs got. Read in this process (the gateway's) with
  Hermes' own readers, under the profile's own home and secrets.

Gateway calls run in the runner's threads, never on Hermes' event loop.
"""

import json
import logging
import re
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path

from reminders_kanban.process_env import child_env

TITLE_LIMIT = 80
logger = logging.getLogger(__name__)


class ChatUnavailable(RuntimeError):
    """Hermes refused or could not be reached."""


class ChatMissing(ChatUnavailable):
    """Hermes has no such chat (deleted)."""


class NoReply(ChatUnavailable):
    """A call went out but no answer came back: Hermes may or may not have acted on it."""


class Moved(ChatUnavailable):
    """Hermes would attach another segment than the one a message must go into: nothing was
    sent."""


class TooLate(ChatUnavailable):
    """The deadline passed before a call was sent: nothing went out."""


class TurnChanged(ChatUnavailable):
    """The turn a steer was meant for stopped running before it was sent: nothing went out."""


class Declined(ChatUnavailable):
    """Hermes answered a pick (``session.mutate``) or a popup's command (``Chats.command``) with
    a refusal: nothing changed."""


class NotAttached(ChatUnavailable):
    """Hermes refused to stage a message's file or picture (``invalid_params``, or
    ``storage_unavailable``): nothing was submitted."""


class Waiting(ChatUnavailable):
    """The running turn waits on the person (an approval, a question or a viewer request), so
    a redirect was not sent: Hermes would hand the words over only once that is answered."""


class Unsent(str):
    """Why a stop round sent Hermes no stop call at all (its store or gateway could not be
    reached). Unlike a refused or unanswered call, a later round may still verify the stop."""


def _python(home, *args):
    import hermes_cli

    source = str(Path(hermes_cli.__file__).resolve().parent.parent)
    env = child_env(HERMES_HOME=str(home), PYTHONPATH=source)
    return [sys.executable, *args], env


def _command(home, *args):
    return _python(home, "-m", "hermes_cli.main", *args)


def _hermes(home, *args, **kwargs):
    argv, env = _command(home, *args)
    return subprocess.run(argv, env=env, cwd=str(Path.home()), **kwargs)


# How often a stop reads the chat while Hermes winds the interrupted turn down.
WATCH = 0.25
# How long a stop waits, in all, for Hermes to show the chat quiet before it gives up.
STOP_LIMIT = 60
# Rounds of the stop's calls within that time (a prompt that showed up meanwhile gets the next).
STOP_PASSES = 3
# Prompts that may still run: waiting in the chat's queue, or running.
LIVE = ("queued", "started")
# Also blocks the chat: a turn Hermes lost track of (it may continue when the chat is reopened).
PENDING = (*LIVE, "unknown")
# How long one gateway call waits for its answer, in all.
CALL_LIMIT = 60

# A queued prompt handed to the running turn (Desktop's Steer): it settles with that turn, or goes
# back to its queue place if the turn never took it, so it still waits.
STEERING = "steering"
# What a prompt may carry and still be steered: Hermes takes only plain text into a running turn
# (``gateway/session_queued_controls.py``: ``_TEXT_ONLY``), never a finite board turn or files.
STEERABLE = {"text", "surface_v1", "display_v1", "local_operator_v1"}
# The refusals Hermes names for a steer (``gateway/session_queued_controls.py``: ``steer_queued``),
# each raised before the message is touched or after it is back in the queue. Any other error may
# follow the commit: a storage failure after it is answered ``storage_unavailable``.
STEER_REFUSED = ("admission_started", "unsupported_control", "session_idle", "steer_unavailable")
# The refusals Hermes names for an edit (``replace_queued``), each raised with nothing changed.
# ``unknown method`` is a Hermes from before the verb (0.23.3): it cannot edit a waiting message.
# ``queue_full``: its queue takes no more (``authority.submit`` refuses the new admission before
# the old one is touched).
REPLACE_REFUSED = ("admission_started", "unsupported_control", "admission_conflict",
                   "unknown method", "queue_full")
# The only calls a slash command from the popup makes after reading Hermes' command list
# (``Chats.command``): a command's answer (``slash.exec``) and a rename of the chat
# (``session.mutate`` with ``RENAME`` alone, the call Desktop's ``/title`` becomes). Never
# ``command.dispatch``, which may run a quick (shell) or plugin command for a skill's name.
COMMAND_METHODS = ("slash.exec", "session.mutate")
RENAME = "rename"

# What Desktop's composer submits for pictures sent without words (``submit.ts``).
IMAGE_ONLY = "What do you see in this image?"


def composed(text, refs=(), pictures=False):
    """The text Desktop's composer submits for a message (``submit.ts`` buildContextText): the
    staged files' references (``@file:…``), one per line, a blank line, then the words. Pictures
    without words ask what the picture shows. Words alone go as they were typed."""
    if not refs and not pictures:
        return text
    said = "\n\n".join(part for part in ("\n".join(refs), text.strip()) if part)
    return said or (IMAGE_ONLY if pictures else "")


# One reference as Hermes formats it (``_format_ref_value``): a value without spaces, or quoted.
_REF = re.compile(r"@file:(?:`[^`\n]+`|\"[^\"\n]+\"|'[^'\n]+'|\S+)")


def references(text):
    """``(refs, words)``: the ``@file:`` lines a message starts with (``composed``), and the rest
    of its words. A message that does not start with one has none."""
    lines = str(text or "").split("\n")
    count = next((i for i, line in enumerate(lines) if not _REF.fullmatch(line)), len(lines))
    if not count or (count < len(lines) and lines[count] != ""):
        return [], str(text or "")
    return lines[:count], "\n".join(lines[count + 1:])


def attachments(prompt):
    """What a prompt carries besides its words, in its order: files first (the references its
    text starts with, ``{"kind": "file", "name"}``), then pictures (``attachments_v1``, committed
    by Hermes at admission under names of its own, so ``{"kind": "image"}`` alone)."""
    payload = prompt.get("payload") or {}
    refs, _ = references(payload.get("text"))
    held = payload.get("attachments_v1")
    media = held.get("media") if isinstance(held, dict) else held
    media = media if isinstance(media, list) else ()
    return ([{"kind": "file", "name": ref_name(ref)} for ref in refs]
            + [{"kind": "image"} for m in media if isinstance(m, dict)])


def ref_name(ref):
    """The name of the file a reference (``@file:…``) names."""
    value = ref[len("@file:"):]
    if len(value) > 1 and value[0] == value[-1] and value[0] in "`\"'":
        value = value[1:-1]
    return Path(value).name or value

# The refusals Hermes names for a redirect (``gateway/session_busy_controls.py``: ``correct``),
# each raised before any agent is touched: the turn named is not the one running now
# (``stale_generation``), the turn runs where no correction reaches it (``unsupported_control``),
# its agent is not built yet (``execution_not_ready``), or the call itself was refused. Desktop
# queues the words as the next message then, and so does the popup (``typed.redirect``).
REDIRECT_REFUSED = ("stale_generation", "unsupported_control", "execution_not_ready",
                    "invalid_params", "permission_denied")
# A chat's speed, in Hermes' words for its session-scoped ``config.set`` key ``fast``
# (``gateway/session_tui_config.py``: ``_set_fast``). Never ``toggle`` or ``status``.
SPEEDS = ("normal", "fast", "ultrafast")


def pending(prompt):
    """Whether a prompt may still run or hand back: queued, running, lost, or steered into the
    running turn and not settled with it yet."""
    return prompt["status"] in PENDING or prompt.get("outcome") == STEERING


def fate(prompt):
    """What became of a prompt, in Hermes' own words for it: ``queued``, ``started``, ``unknown``,
    or how it ended (its ``outcome``): ``steering`` (handed to the running turn, which has not
    ended), ``steered`` (that turn completed after taking it), ``interrupted``, ``cancelled``
    (withdrawn while it waited), ``completed``, ``failed``, ``rejected``. One the turn never took
    reads ``queued`` again. Everything said about a steer stands on this, never on the thread's
    text or on timing."""
    return prompt["status"] if prompt["status"] != "terminal" else prompt.get("outcome")


def claimed(prompt):
    """Whether Hermes ever handed this prompt to a turn (claiming gives it a ``generation``; so does
    steering it into a running turn). A prompt withdrawn while queued never was."""
    return prompt.get("generation") is not None


# Who sent a prompt (``principal_id``): Hermes' own wake-ups (a background process's completion
# notice, a subagent's delivery) and scheduled jobs, or a person (the board's prompts and a
# message typed in Desktop both come from the local operator; Telegram and the like too).
AUTOMATED = ("automation:", "cron-owner")


def person(prompt):
    """Whether a person sent this prompt, not Hermes waking the chat on its own."""
    return not str(prompt.get("principal_id") or "").startswith(AUTOMATED)


def said(prompt):
    """The words of a prompt, as the person sent them."""
    return str((prompt.get("payload") or {}).get("text") or "")


def plain(prompt):
    """Whether Hermes serves its queued-row verbs (Steer, Edit) for this waiting prompt, by its
    own rule (``queued_controls``): queued, and plain text shown to the person. A message with
    pictures is not (``attachments_v1``); one with files is, since they are references in its
    text."""
    payload = prompt.get("payload") or {}
    display = payload.get("display_v1")
    return (prompt["status"] == "queued" and prompt.get("outcome") != STEERING
            and set(payload) <= STEERABLE and bool(said(prompt).strip())
            and not (isinstance(display, dict) and display.get("kind") == "hidden"))


def invoked(text):
    """The ``/skill words`` a skill's expansion came from, as Hermes' own chat reads show such a
    message (``describe_skill_invocation``, the regular chat's history projection), or None for
    any other message, and where Hermes' reader is not there."""
    try:
        from session_rules.turns import describe_skill_invocation

        return describe_skill_invocation(text, separator=" ") or None
    except Exception:
        return None


def _text(value):
    return value.strip() if isinstance(value, str) and value.strip() else None


def reported(info):
    """A chat's model, effort and speed from Hermes' ``session.info`` answer: ``{"model",
    "provider", "reasoning", "wire", "fast", "tier"}``, as applied: a pick waiting for the next
    turn is not in it (``waiting_pick``). ``reasoning`` is None while Hermes does not say (a chat
    it has not built an agent for yet reports none), and ``wire`` is the level the route actually
    sends for it, when Hermes says. ``fast``: the chat's speed tier is a fast one its route
    supports (``effort_fields``); ``tier`` is that tier as Hermes names it (``priority``,
    ``ultrafast``), None for the standard speed."""
    info = info if isinstance(info, dict) else {}
    return {"model": _text(info.get("model")), "provider": _text(info.get("provider")),
            "reasoning": _text(info.get("reasoning_effort")),
            "wire": _text(info.get("reasoning_effort_wire")),
            "fast": info.get("fast") is True, "tier": _text(info.get("service_tier"))}


def waiting_pick(slot):
    """The pick Hermes keeps for the chat's next turn, from its deferred slot
    (``gateway/session_deferred_pick.py``, stored decoded as ``slot``): ``{"model", "provider",
    "reasoning", "confirm"}``, each None where it names none. ``confirm`` is the token of the
    confirmation Hermes asked for it at a turn boundary (a guarded model: nothing applied until a
    resend carries it). None when nothing waits. A refused pick leaves the slot."""
    if not isinstance(slot, dict):
        return None
    payload = slot.get("payload") if isinstance(slot.get("payload"), dict) else {}
    level = slot.get("reasoning") if isinstance(slot.get("reasoning"), dict) else {}
    level = level.get("payload") if isinstance(level.get("payload"), dict) else {}
    model = _text(slot.get("shown")) or _text(payload.get("model"))
    pick = {"model": model, "provider": _text(payload.get("provider")) if model else None,
            "reasoning": _text(payload.get("reasoning")) or _text(level.get("effort")),
            "confirm": _text(slot.get("awaiting_confirm")) if model else None}
    return pick if pick["model"] or pick["reasoning"] else None


def steerable(prompt, prompts):
    """Whether Hermes would take this waiting prompt into the running turn now, by its own rule
    (``queued_controls`` and ``steer_queued``): ``plain``, and a turn running in the segment it
    waits in."""
    return (plain(prompt)
            and any(p["status"] == "started"
                    and p.get("target_session_id") == prompt.get("target_session_id")
                    for p in prompts))


def newest(prompts):
    """The prompt whose turn ran last: Hermes claims one prompt at a time per chat segment, each
    with the segment's next ``generation``, and segments follow compression in order (``turn``:
    ``[segment, generation]``). A steer shares the turn it went into, so it never counts. None
    when nothing ran."""
    ran = [p for p in prompts if claimed(p) and p.get("outcome") != STEERING
           and p.get("turn") is not None]
    return max(ran, key=lambda p: tuple(p["turn"]), default=None)


def mark(prompts):
    """Where a handback made now stands, by identity: the turn it came from (the chat's one
    running prompt; None if Hermes shows no single one) and every prompt claimed so far, each as
    ``[admission id, generation]`` (a steer that went back to its queue and ran later comes back
    with another generation)."""
    started = [p for p in prompts if p["status"] == "started"]
    claim = None
    if len(started) == 1:
        claim = {"admission": started[0]["admission_id"], "generation": started[0]["generation"],
                 "session": started[0]["target_session_id"]}
    return {"claim": claim,
            "seen": sorted([p["admission_id"], p["generation"]] for p in prompts if claimed(p))}


def _own(prompts, handback):
    """The prompt whose turn a handback came from, as Hermes shows it now, or None."""
    claim = handback.get("claim") or {}
    return next((p for p in prompts if p["admission_id"] == claim.get("admission")
                 and p.get("generation") == claim.get("generation")), None)


def steered_into(prompts, handback):
    """Whether a message was steered into the handback's own turn: another prompt claimed with
    that turn's identity. Why ``standing`` then answers ``steered`` or ``unproven``, so the
    person can be told it was their own message that did it."""
    own = _own(prompts, handback)
    if handback.get("redirected") or (own or {}).get("intervened"):
        return True  # the person's words went into it as a redirect (``standing``)
    return own is not None and any(
        p is not own and claimed(p)
        and (p["target_session_id"], p["generation"]) == (own["target_session_id"],
                                                          own["generation"])
        for p in prompts)


def waits_on_person(attached):
    """Whether a running turn waits on the person, from ``session.resume``'s answer: a prompt
    open for it (an approval or a question) or a request a viewer must answer (sudo, a secret, a
    vault). Hermes' own ``waiting`` (``gateway/session_active_list.py``) counts exactly these.
    Desktop's composer answers a question with typed words, but the popup's box does not, so a
    question holds the words as an approval does."""
    return bool(attached.get("prompts") or attached.get("open_requests"))


def redirected(handback, presses):
    """Whether the board redirected the person's words into the handback's own turn: one of the
    run's Redirect presses (``typed.redirect``) went into that turn."""
    claim = handback.get("claim") or {}
    turn = [claim.get("admission"), claim.get("generation")]
    return claim.get("admission") is not None and any(
        press.get("status") == "redirected" and press.get("turn") == turn
        for press in presses or ())


def late_steers(prompts, handback):
    """The prompts steered into the handback's own turn after it was made: claimed with that
    turn's identity, and not among those it had seen. Hermes settles each with that turn:
    ``steered`` when it completed, ``interrupted`` when it did not."""
    own = _own(prompts, handback) if handback else None
    if own is None:
        return []
    seen = {tuple(pair) for pair in handback.get("seen") or ()}
    turn = (own["target_session_id"], own["generation"])
    return [p for p in prompts if p is not own and claimed(p)
            and (p["target_session_id"], p["generation"]) == turn
            and (p["admission_id"], p["generation"]) not in seen]


def standing(prompts, handback):
    """A handback (``mark`` when it was made) against the chat now. The one rule for settling and
    for Accept, by identity only (never by queue order):

    - ``waiting``: another prompt is queued, running, lost or being steered (it may still answer).
    - ``running``: its own turn still runs, and nothing else waits or ran since.
    - ``stale``: a prompt claimed after the handback (it ran, or may have, after it). Looked for
      before anything about a steer: a newer turn makes the result stale whatever its own turn
      took.
    - ``steered``: ``current`` but for one thing: its turn also took a steered message, which may
      have reached the agent after the handback. Never accepted: the card holds the result and
      offers Retry (decided 2026-12-08, ADR 004). A redirect (ticket 09) leaves no prompt of its
      own, so a record of the turn says it: the board's while the turn runs (``redirected`` on
      the handback, ``typed.redirect``), and Hermes' once it completed (``intervened``: a turn
      a person stepped into, ``Chats.prompts``). Either stands here as a steered message does.
    - ``unproven``: Hermes cannot show this result answers the chat's newest message: its turn is
      unknown or did not complete (with or without a steered message in it).
    - ``current``: its turn completed, and it was the newest prompt the chat ran."""
    own = _own(prompts, handback)
    if any(pending(p) for p in prompts if p is not own):
        return "waiting"
    if own is None:
        return "unproven"
    seen = {tuple(pair) for pair in handback.get("seen") or ()}
    turn = (own["target_session_id"], own["generation"])
    done = own["status"] == "terminal" and own.get("outcome") == "completed"
    others = [p for p in prompts if p is not own and claimed(p)]
    steers = [p for p in others if (p["target_session_id"], p["generation"]) == turn]
    # A newer turn first, whatever was steered into this one: the newer turn's own answer is
    # then judged on its own (``runner._refresh``).
    if any((p["admission_id"], p["generation"]) not in seen for p in others if p not in steers):
        return "stale"
    if steers or own.get("intervened") or handback.get("redirected"):
        # Steered or redirected into its turn, and every other prompt the chat claimed was
        # already there at the handback. Only that, when the turn completed.
        return "steered" if done else "unproven"
    if own["status"] == "started":
        return "running"
    if own["status"] != "terminal":
        return "waiting"
    return "current" if done else "unproven"


def approval_gap(mode, cron, single_query):
    """Why a board turn on this profile would be allowed more than a scheduled job was, or None.

    Board turns run under ``approvals.single_query_mode``; scheduled jobs ran under
    ``approvals.cron_mode``. Hermes offers no per-turn override, so a profile where the first is
    looser does not get board turns at all."""
    if mode != "off" and single_query == "approve" and cron != "approve":
        return ("This Hermes profile lets one-off chat turns run flagged commands without asking "
                "(approvals.single_query_mode: approve) but not scheduled jobs "
                "(approvals.cron_mode: deny), and Reminders tasks never get more than scheduled "
                "jobs did. Set approvals.single_query_mode to deny, or cron_mode to approve if "
                "you trust unattended work, then retry.")
    return None


CATALOG_LIMIT = 15


def launch_overrides(call, launch, accepted, home):
    """The ``session.create`` fields for a new task chat's saved model and reasoning (ADR 005):
    only fields this gateway's ``runtime.describe`` lists (an older one gets none), and the model
    only while Hermes' own catalog (``model.options``) still lists it. A model it does not list,
    or a catalog that cannot be read, starts the chat on the Hermes default, and the saved
    reasoning goes with it (it was chosen for that model)."""
    from reminders_kanban import agent_settings

    launch = launch or {}
    out = {}
    effort = launch.get("reasoning")
    if launch.get("model"):
        model = {"model": launch["model"], "provider": launch.get("provider") or ""}
        if not {"model", "provider"} <= accepted:
            return {}
        try:
            catalog = call("model.options", _limit=CATALOG_LIMIT, explicit_only=True)
        except Exception as exc:
            logger.warning("reminders-kanban: Hermes' model list could not be read (%s)", exc)
            return {}
        if not agent_settings.available(catalog, model):
            logger.warning("reminders-kanban: %s is not available; using the Hermes default",
                           model["model"])
            return {}
        out = dict(model)
        if effort:
            effort = agent_settings.clamp(effort, model["provider"], model["model"], home=home)
    if effort and "reasoning" in accepted:
        out["reasoning"] = effort
    return out


def _staging(call, method, **params):
    """One staging call (``say``): a refusal is ``NotAttached``, before anything was submitted."""
    try:
        return call(method, **params)
    except (ChatMissing, NoReply, TooLate):
        raise
    except ChatUnavailable as exc:
        raise NotAttached(str(exc)) from exc


def _bare(data):
    """The base64 bytes of a ``data:`` URL, without the type it claims."""
    head, marker, body = data.partition(";base64,")
    return body if marker and head.startswith("data:") else data


def _staged_image(call, target, item):
    """A picture staged in the profile's image cache, as ``prompt.submit`` names it. Its bytes go
    bare: it is a picture by its bytes (``typed.checked``), whatever type its ``data:`` URL says
    (application/octet-stream for a pick with no extension), and Hermes refuses a URL that does
    not say ``image/``."""
    staged = _staging(call, "image.attach_bytes", session_id=target,
                      content_base64=_bare(item["data"]),
                      filename=item.get("filename") or item["name"])
    if not staged.get("attached") or not staged.get("path") or not staged.get("mime"):
        raise NotAttached("Hermes did not stage the picture.")
    return {"path": staged["path"], "mime": staged["mime"]}


def _staged_file(call, target, item):
    """A file staged for the chat from its bytes: the reference its text carries."""
    staged = _staging(call, "file.attach", session_id=target, name=item["name"],
                      data_url=item["data"])
    if not staged.get("attached") or not str(staged.get("ref_text") or "").startswith("@file:"):
        raise NotAttached("Hermes did not stage the file.")
    return staged["ref_text"]


class Chats:
    """The real chat surface for one profile home. Tests replace it (``tests/fake_chat.py``)."""

    def __init__(self, home):
        self.home = Path(home)

    # -- Hermes' surfaces: the gateway socket and its store, read-only -----------------------

    @contextmanager
    def _gateway(self, start=False, deadline=None):
        """The profile's gateway, started if ``start`` and none serves it. Yields ``call``: an
        error answer raises ``ChatUnavailable`` (or ``ChatMissing``), no answer ``NoReply``.

        ``deadline`` (``time.monotonic()``) bounds everything: attaching, connecting and each
        call's answer get only what is left of it, and no call is sent once it passed."""
        def budget(cap):
            if deadline is None:
                return cap
            left = deadline - time.monotonic()
            if left <= 0:
                raise TooLate("the stop ran out of time")
            return min(cap, left)

        command = ["gateway", "attach", "--json", "--timeout",
                   str(max(1, int(budget(120)))), *(["--start"] * start)]
        try:
            done = _hermes(self.home, *command, capture_output=True, text=True,
                           timeout=budget(180))
        except (OSError, subprocess.SubprocessError) as exc:
            raise ChatUnavailable("Hermes did not answer.") from exc
        try:
            verdict = json.loads(done.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError) as exc:
            said = (done.stderr or done.stdout or "").strip().splitlines()[-1:]
            raise ChatUnavailable("Hermes did not answer. " + " ".join(said)[-300:]) from exc
        if not verdict.get("url"):
            raise ChatUnavailable(verdict.get("message") or f"Hermes is {verdict.get('state')}.")
        from websockets.sync.client import connect

        try:
            socket = connect(verdict["url"], subprotocols=verdict["protocols"],
                             max_size=16 << 20, open_timeout=budget(30))
        except Exception as exc:
            raise ChatUnavailable("Hermes did not accept the connection") from exc
        calls = iter(range(1, 1 << 30))

        def call(method, _limit=CALL_LIMIT, **params):
            ident = next(calls)
            limit = budget(_limit)  # never sent once the deadline passed
            try:
                socket.send(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method,
                                        "params": params}))
            except Exception as exc:
                # Part of the frame may have left: never proof Hermes did not get it.
                raise NoReply(f"Hermes stopped answering ({method})") from exc
            ends = time.monotonic() + limit  # one deadline per call, not per event
            try:
                while True:
                    left = max(0.0, ends - time.monotonic())
                    frame = json.loads(socket.recv(timeout=left))
                    if frame.get("id") == ident:
                        break
            except Exception as exc:
                raise NoReply(f"Hermes stopped answering ({method})") from exc
            error = frame.get("error")
            if error:
                code = str(error.get("message") or error.get("code") or error)
                field = (error.get("data") or {}).get("field") if isinstance(
                    error.get("data"), dict) else None
                if field:  # which check refused (session.create names the launch field)
                    code = f"{code} field={field}"
                if "not_found" in code:
                    raise ChatMissing(code)
                raise ChatUnavailable(code[:300])
            return frame.get("result") or {}

        try:
            yield call
        finally:
            if deadline is not None:  # the closing handshake gets only what is left, or none
                socket.close_timeout = max(0.0, deadline - time.monotonic())
            socket.close()

    @contextmanager
    def _store(self):
        """One read-only handle on this profile. A missing store is distinct from a busy one."""
        from persistence_assembly import open_persistence_reader, profile_scope, store_exists

        scope = profile_scope(home=self.home)
        for attempt in range(3):
            if attempt:
                time.sleep(0.2)
            with open_persistence_reader(scope.profile_dir) as store:
                try:
                    store.ready()
                except Exception as exc:
                    if not store_exists(scope):
                        raise ChatMissing("not_found") from exc
                    if attempt == 2:
                        raise ChatUnavailable(
                            f"Hermes' store could not be read: {exc}"[:300]) from exc
                    continue
                yield store
                return

    def _read(self, read):
        try:
            with self._store() as store:
                return read(store)
        except ChatUnavailable:
            raise
        except Exception as exc:
            raise ChatUnavailable(f"Hermes' store could not be read: {exc}"[:300]) from exc

    def _title(self, title):
        """Use the reminder title, numbered by Hermes when another chat already holds it."""
        base = " ".join(str(title).split())[:TITLE_LIMIT] or "Reminder"
        try:
            return self._read(lambda store: store.sessions.next_title_in_lineage(base))
        except ChatMissing:
            return base
        except ChatUnavailable:
            return None  # Hermes names an untitled chat after the first message.

    def _keys(self, store, session_id):
        """Only this chat and its forward compression continuations, never a fork or reset."""
        if store.sessions.get(session_id) is None:
            raise ChatMissing("not_found")
        return list(store.lineage.chain(session_id) or (session_id,))

    def _lineage(self, store, session_id):
        """``(chain, lineage)``: the chat's compression continuations in order, and every id of
        its compression lineage. Only this chat: never ``resolve_resume_session_id``, which may
        walk into another chat forked from it. Raises ``ChatMissing`` for a deleted chat."""
        chain = self._keys(store, session_id)
        return chain, {*store.lineage.lineage(session_id), *chain}

    def keys(self, session_id):
        """``_keys``: every session id a turn in this chat runs under. Raises ``ChatMissing`` and
        ``ChatUnavailable``."""
        return self._read(lambda store: self._keys(store, session_id))

    def conversation(self, session_id):
        """The chat's conversation id, the first id of its compression lineage: the one a task
        is bound under, whichever id of the chat Desktop has open. A ``/new`` or ``/branch`` chat
        has its own. Raises ``ChatMissing`` and ``ChatUnavailable``."""
        def read(store):
            if store.sessions.get(session_id) is None:
                raise ChatMissing("not_found")
            return (store.lineage.lineage(session_id) or [session_id])[0]

        return self._read(read)

    def prompts(self, session_id, pending_only=False):
        """The chat's prompts (Hermes' admissions), oldest first; with ``pending_only`` only those
        queued, running or lost. Each claimed one carries ``turn`` (``newest``). The newest turn,
        once it completed, also carries ``intervened``: whether Hermes' own record of it says a
        person stepped into it while it ran (its stored result's ``user_intervened``: a steer or
        a redirect), the one way a redirect shows, since it leaves no prompt. Raises
        ``ChatMissing`` and ``ChatUnavailable``."""
        def read(store):
            rows = []
            for index, key in enumerate(self._keys(store, session_id)):
                for record in store.admissions.list(session_id=key, pending_only=pending_only):
                    row = asdict(record)
                    row["turn"] = None if row.get("generation") is None else [
                        index, row["generation"]]
                    rows.append(row)
            rows.sort(key=lambda row: row["seq"])
            last = None if pending_only else newest(rows)
            if last is not None and last["status"] == "terminal" \
                    and last.get("outcome") == "completed":
                last["intervened"] = self._result(store, last["admission_id"]).get(
                    "user_intervened") is True
            return rows

        return self._read(read)

    def parent(self, session_id):
        """The session this one continues or branched from, or None. Raises ``ChatUnavailable``."""
        def read(store):
            session = store.sessions.get(session_id)
            return session.parent_session_id if session is not None else None

        return self._read(read)

    @staticmethod
    def _result(store, admission_id):
        saved = store.admissions.settled_result(admission_id=admission_id)
        if saved is None or not saved.result:
            return {}
        return saved.result.get("result") or {}

    @staticmethod
    def _empty_reply(result):
        return result.get("turn_exit_reason") == "empty_response_exhausted"

    @staticmethod
    def _reply_text(result):
        text = result.get("final_response")
        return text.strip() if isinstance(text, str) and text.strip() else None

    def reply_status(self, admission_id):
        """Distinguish a saved answer from an empty-turn notice or an unverified record."""
        result = self._read(lambda store: self._result(store, admission_id))
        if self._empty_reply(result):
            return "empty"
        return "answered" if self._reply_text(result) and not result.get("failed") else "unknown"

    def reply(self, admission_id):
        """The final text saved for this turn, or None when the agent left none."""
        result = self._read(lambda store: self._result(store, admission_id))
        if self._empty_reply(result):
            return None  # Hermes puts its own empty-turn notice in final_response.
        return self._reply_text(result)

    def _admission(self, admission_id):
        """``(status, error)`` of one admission; error only once it ended badly."""
        def read(store):
            row = store.admissions.get(admission_id=admission_id)
            if row is None:
                return "gone", None
            if row.status != "terminal":
                return row.status, None
            result = self._result(store, admission_id)
            if row.outcome == "completed" and not result.get("failed"):
                return "terminal", None
            return "terminal", str(result.get("error") or "")[-500:] or (
                f"Hermes ended the turn ({row.outcome or 'failed'}).")

        return self._read(read)

    def _find(self, session_id, request):
        """The admission with this board submit's request id in this chat."""
        def read(store):
            for key in self._keys(store, session_id):
                rows = store.admissions.match(session_id=key, request_id=request)
                if rows:
                    return rows[0].admission_id
            return None

        return self._read(read)

    def _epoch(self):
        """The gateway owner's generation, zero before the first owner starts."""
        return self._read(lambda store: store.runtime.current_epoch() or 0)

    # -- What the runner uses ---------------------------------------------------------------

    def approval_gap(self):
        """``approval_gap`` for this profile, as the gateway reads it for a turn: Hermes' own
        readers, under the profile's own home and secrets (a ``${VAR}`` in the config resolves
        against its ``.env``). Raises ``ChatUnavailable`` when it cannot be read: no turn starts
        unchecked."""
        try:
            from agent.runtime_scope import bind_profile_scope
            from tools import approval_context as approvals

            with bind_profile_scope(self.home):
                return approval_gap(approvals._get_approval_mode(),
                                    approvals._get_cron_approval_mode(),
                                    approvals._get_single_query_approval_mode())
        except Exception as exc:
            raise ChatUnavailable(
                f"Hermes' approval settings could not be read: {exc}"[:300]) from exc

    def begin(self, text, *, title=None, session_id=None, request=None, ready=None,
              launch=None, creation=None, attachments=()):
        """Send one turn: in a new chat titled after ``title``, or in chat ``session_id``.

        ``ready(chat_id, submit)`` runs once the chat exists, right before the prompt is sent (the
        task binds a new chat and records the submit then). ``launch`` (``{"model", "provider",
        "reasoning"}``, ``agent_settings.launch``) is what a new chat asks to start with; it is
        never sent into an existing chat (``launch_overrides``). Automatic pickup supplies
        ``creation`` to save the exact session creation request until the task binds its chat.
        ``attachments``: the files and pictures of the replies the turn carries
        (``board.held_files``), staged after ``ready`` on this connection and named in the submit
        as ``say`` does. Each turn stages them anew: Hermes keeps a staged picture only a day.
        Returns the ``Turn``. Raises
        ``ChatUnavailable`` when Hermes refused or never got the prompt (``NotAttached`` when it
        refused a file); a prompt that went out without an answer still returns a ``Turn``
        (``admission`` None): Hermes may have it."""
        request = request or uuid.uuid4().hex
        with self._gateway(start=True) as call:
            if session_id:
                snapshot = call("session.resume", session_id=session_id, omit_messages=True)
            else:
                params = creation.request if creation else None
                if params is None:
                    contract = call("runtime.describe").get("session_create") or {}
                    accepted = set(contract.get("parameters") or [])
                    params = {"source": "cli", "request_id": uuid.uuid4().hex}
                    name = self._title(title)
                    if name:
                        params["title"] = name
                    if "cwd" in accepted:
                        params["cwd"] = str(Path.home())
                    params.update(launch_overrides(call, launch, accepted, self.home))
                    if creation:
                        creation.save(params)
                try:
                    snapshot = call("session.create", **params)
                except NoReply:
                    raise
                except ChatUnavailable as exc:
                    # Hermes refused the chosen model or level (its refusal names the field):
                    # the task starts on the Hermes default rather than not at all. A refused
                    # create made no chat, so a second one cannot duplicate it.
                    overrides = {"model", "provider", "reasoning"} & params.keys()
                    if not any(f"field={key}" in str(exc) for key in overrides):
                        raise
                    logger.warning("reminders-kanban: Hermes refused the task's model (%s); "
                                   "starting on the Hermes default", exc)
                    default = {k: v for k, v in params.items() if k not in overrides}
                    if creation:
                        creation.save(default)
                    else:
                        default["request_id"] = uuid.uuid4().hex
                    snapshot = call("session.create", **default)
            chat_id = snapshot["stored_session_id"]
            epoch = self._epoch()  # the owner answering this socket, or a later one
            turn = Turn(self, chat_id, request, epoch)
            if ready is not None:
                ready(chat_id, turn.submit)
            try:
                pictures = [_staged_image(call, chat_id, item) for item in attachments
                            if item["kind"] == "image"]
                refs = [_staged_file(call, chat_id, item) for item in attachments
                        if item["kind"] == "file"]
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was submitted
            try:
                receipt = call("prompt.submit", session_id=chat_id, submission_id=request,
                               text=composed(text, refs, bool(pictures)), finite=True,
                               **({"attachments": pictures} if pictures else {}))
            except NoReply:
                logger.warning("reminders-kanban: no answer to a prompt in chat %s", chat_id)
                return turn
            turn.admission = receipt.get("admission_id")
            if not turn.admission:
                raise ChatUnavailable("Hermes did not take the prompt.")
            return turn

    def exists(self, session_id):
        """False only when Hermes says the chat is gone. Unreadable counts as there: resuming it
        then reports a real problem as the turn's error."""
        try:
            self._read(lambda store: self._keys(store, session_id))
        except ChatMissing:
            return False
        except ChatUnavailable:
            return True
        return True

    def busy(self, session_id):
        """The chat's prompts that may still run (``pending``). Raises ``ChatMissing`` for a
        deleted chat and ``ChatUnavailable`` when Hermes cannot say."""
        return [p for p in self.prompts(session_id) if pending(p)]

    def admission(self, session_id, request):
        """The row a board submit made in the chat, by its request id, or None."""
        found = self._find(session_id, request)
        return next((p for p in self.prompts(session_id) if p["admission_id"] == found), None) \
            if found else None

    def transcript(self, session_id):
        """``(rows, pending, started, tip)`` for the task preview, read-only (never
        ``session.resume``, which would attach as a viewer), from one profile: the chat's
        messages across its compression lineage, oldest first; its queued, running or lost
        prompts and any being steered into the running turn (``pending``); the request ids
        Hermes handed to a turn and did not reject; and its newest compression tip. Reads use
        the same read-only handle and exclude forked conversations."""
        from agent.turn_failure_copy import untyped_failed_turn_display_kind
        from persistence.conversation.messages import TranscriptRead, TranscriptView

        def read(store):
            chain, lineage = self._lineage(store, session_id)
            request = TranscriptRead(view=TranscriptView.DISPLAY, include_lineage=True)
            rows = [row.as_wire_row() for row in store.messages.read_transcript(chain[-1], request)]
            if session_id not in lineage or any(r.get("session_id") not in lineage for r in rows):
                raise ChatUnavailable("Hermes did not give exactly this task's chat.")

            prompts = sorted((asdict(row) for key in lineage
                              for row in store.admissions.list(session_id=key, pending_only=False)),
                             key=lambda row: row["seq"])
            admitted = {}
            for prompt in prompts:
                if (claimed(prompt) and prompt.get("request_id")
                        and prompt.get("outcome") != "rejected"):
                    key = prompt["request_id"]
                    # Compression can move the message to a later segment. Only join a request
                    # that identifies one admission across the whole conversation.
                    admitted[key] = prompt if key not in admitted else None
            for row in rows:
                meta = row.get("display_metadata")
                if row.get("role") == "user" and isinstance(meta, dict):
                    prompt = admitted.get(meta.get("submission_id"))
                    row["admission_id"] = prompt["admission_id"] if prompt else None
                    # What was sent, as Hermes admitted it: the row's own text is what the turn
                    # made of it for the model (a picture described in words where the model
                    # cannot see, the board's standing instructions after it).
                    if prompt and isinstance((prompt.get("payload") or {}).get("text"), str):
                        row["admitted"] = {"text": said(prompt),
                                           "attachments": attachments(prompt)}
                # Hermes' own read-side typing (as session.resume): a failed-turn notice saved
                # before Hermes tagged it is still Hermes' notice, not the agent's reply.
                failed = not row.get("display_kind") and untyped_failed_turn_display_kind(
                    row.get("role"), row.get("content"))
                if failed:
                    row["display_kind"] = failed
                # And as Hermes' history shows it: a skill's expansion as the /skill words typed.
                if row.get("role") == "user" and (typed := invoked(row.get("content"))):
                    row["content"] = typed
            started = set(admitted)
            return rows, [p for p in prompts if pending(p)], started, chain[-1]

        return self._read(read)

    def lineage(self, session_id):
        """Every id of the chat's own compression lineage (``_lineage``). Raises ``ChatMissing``
        and ``ChatUnavailable``."""
        return self._read(lambda store: self._lineage(store, session_id)[1])

    def find(self, session_id, *, request=None, admission=None):
        """One prompt of this chat (its compression lineage only, as ``transcript``), by request
        id or admission id, or None. Raises ``ChatMissing`` and ``ChatUnavailable``."""
        def read(store):
            _, lineage = self._lineage(store, session_id)
            return next((row for key in sorted(lineage)
                         for row in map(asdict, store.admissions.list(session_id=key,
                                                                      pending_only=False))
                         if (request is not None and row.get("request_id") == request)
                         or (admission is not None and row.get("admission_id") == admission)),
                        None)

        return self._read(read)

    def say(self, session_id, text, request, *, segment=None, ready=None, deadline=None,
            attachments=(), refs=None):
        """Send a message the person wrote into the chat, as Desktop's composer does: attached as
        ``begin`` attaches (``session.resume`` with the chat's id), then an ordinary prompt (no
        ``finite``: a finite row refuses queued controls) under the id Hermes answers, queued
        behind a running turn. That id is the chat's receipt owner, which after compression need
        not be its newest segment. Nothing is sent (``Moved``) when it is not of this chat's own
        compression lineage, or, for a retry, not ``segment``, the id the first try went to.
        ``ready(submit)`` (``{"request", "epoch", "segment"}``) runs right before it goes out, so
        the board has it on record.

        ``attachments`` (``[{"kind": "image" | "file", "name", "filename", "data"}]``, ``data`` a
        base64 ``data:`` URL) go with it as Desktop's composer sends them: staged on this
        connection after the attach, in their order, then named in the submit. A picture goes
        through ``image.attach_bytes``, the explicit payload (never a chat's implicit slot for
        its next message), and rides as ``attachments``; a file through ``file.attach`` with its
        bytes and name only, never a path, so Hermes reads no file on this Mac for it, and its
        reference (``@file:…``) goes into the text (``composed``). ``refs`` are the references
        a first try staged, which ``ready`` was given (``submit["refs"]``): a retry sends them
        again instead of staging the files anew, so its text is the first try's. A picture is
        staged again, and Hermes takes it for the same one by its bytes.

        Returns the admission id, or None when it went out without an answer (Hermes may have
        it). Raises ``ChatMissing``, ``NotAttached`` when Hermes refused to stage an attachment,
        and ``ChatUnavailable`` when Hermes refused it or nothing was sent."""
        with self._gateway(deadline=deadline) as call:
            try:
                attached = call("session.resume", session_id=session_id,
                                omit_messages=True).get("stored_session_id")
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was submitted
            if segment is not None and attached != segment:
                raise Moved(f"Hermes attached {attached} instead of {segment}.")
            if attached not in self.lineage(session_id):
                raise Moved(f"Hermes attached {attached}, which is not this chat.")
            target = attached
            try:
                pictures = [_staged_image(call, target, item) for item in attachments
                            if item["kind"] == "image"]
                if refs is None:
                    refs = [_staged_file(call, target, item) for item in attachments
                            if item["kind"] == "file"]
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was submitted
            submit = {"request": request, "epoch": self._epoch(), "segment": target,
                      **({"refs": refs} if refs else {})}
            if ready is not None:
                ready(submit)
            try:
                receipt = call("prompt.submit", session_id=target, submission_id=request,
                               text=composed(text, refs, bool(pictures)),
                               **({"attachments": pictures} if pictures else {}))
            except NoReply:
                logger.warning("reminders-kanban: no answer to a message in chat %s", target)
                return None
            if not receipt.get("admission_id"):
                raise ChatUnavailable("Hermes did not take the message.")
            return receipt["admission_id"]

    def withdraw(self, segment, admission_id, deadline=None):
        """Remove one queued message, as Desktop's queue remove does: ``prompt.cancel`` in the
        segment it waits in. Hermes interrupts it instead when a turn claimed it meanwhile.
        Raises ``ChatMissing`` and ``ChatUnavailable`` (``NoReply``: Hermes may have done it;
        never for a lost attach, which sent nothing)."""
        with self._gateway(deadline=deadline) as call:
            try:
                call("session.resume", session_id=segment, omit_messages=True)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was cancelled
            call("prompt.cancel", session_id=segment, admission_id=admission_id)

    def replace(self, segment, admission_id, text, request, *, ready=None, deadline=None):
        """Put other words in place of one queued message, as Desktop's queue edit does:
        ``prompt.replace_queued`` in the segment it waits in. Hermes cancels the message and
        admits the edit at the back of the queue in one write, under ``request``; the same call
        again answers the same new message. ``ready(submit)`` (as ``say``) runs right before it
        goes out.

        Returns the new admission id. Raises ``ChatMissing``, ``ChatUnavailable`` when it did not
        happen (a refusal Hermes names, ``REPLACE_REFUSED``, in its text, or a call never sent)
        and ``NoReply`` when Hermes may have done it."""
        with self._gateway(deadline=deadline) as call:
            try:
                call("session.resume", session_id=segment, omit_messages=True)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was replaced
            if ready is not None:
                ready({"request": request, "epoch": self._epoch(), "segment": segment})
            try:
                receipt = call("prompt.replace_queued", session_id=segment,
                               admission_id=admission_id, submission_id=request, text=text)
            except (ChatMissing, NoReply, TooLate):
                raise
            except ChatUnavailable as exc:
                if any(refusal in str(exc) for refusal in REPLACE_REFUSED):
                    raise
                raise NoReply(f"Hermes could not say whether it took the edit: {exc}") from exc
            if not receipt.get("admission_id"):
                raise NoReply("Hermes answered the edit without a message.")
            return receipt["admission_id"]

    def steer(self, segment, admission_id, deadline=None, still=None):
        """Hand one queued message to the turn running now, as Desktop's queue steer does:
        ``prompt.steer_queued`` in the segment it waits in. Hermes commits the transfer, then
        delivers the words; one the turn never took goes back to its queue place.

        Hermes steers into whichever turn runs when the call arrives and takes no turn to
        expect, and attaching takes time. So ``still`` (when given) is asked after the attach:
        False means the turn it was meant for no longer runs, and nothing is sent
        (``TurnChanged``).

        Hermes also steers whatever that turn waits on, so a turn waiting on the person is
        never sent the message (``Waiting``), as ``redirect``: read from the attach, then from
        Hermes' live read once more after ``still`` (``_held``). The message keeps its place.
        That read takes time too, and a queued message ahead can start the next turn meanwhile,
        so ``still`` is asked once more after it, as the last look before the steer. Known
        limits remain: the turn ending and the next one starting between that last look and
        Hermes handling the call still steers the words into the next turn, and a prompt that
        opens after the live read does not stop it. Only Hermes could close them, with a steer
        that names its turn and refuses one while a prompt is open.

        Raises ``ChatMissing``, and ``ChatUnavailable`` when it did not happen: a refusal
        Hermes names (``STEER_REFUSED``, in its text), or a call that was never sent (a lost
        attach, no time left, ``TurnChanged``, ``Waiting``). ``NoReply`` when Hermes may have
        done it: no answer came, or it answered an error that can follow the commit. Only
        Hermes' record of the message says which then, so it is read, never asked for again: a
        repeat that arrives after the message went back to its queue would steer it into
        whichever turn runs by then."""
        with self._gateway(deadline=deadline) as call:
            try:
                attached = call("session.resume", session_id=segment, omit_messages=True)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was steered
            if waits_on_person(attached):
                raise Waiting("The turn waits on an answer from the person.")
            if still is not None:
                if not still():
                    raise TurnChanged("The turn this steer was for is no longer running.")
                if self._held(call, segment):
                    raise Waiting("The turn waits on an answer from the person.")
                if not still():  # the next turn may have started during that read
                    raise TurnChanged("The turn this steer was for is no longer running.")
            try:
                call("prompt.steer_queued", session_id=segment, admission_id=admission_id)
            except (ChatMissing, NoReply, TooLate):
                raise
            except ChatUnavailable as exc:
                if any(refusal in str(exc) for refusal in STEER_REFUSED):
                    raise
                raise NoReply(f"Hermes could not say whether it steered: {exc}") from exc

    def _revision(self, session_id):
        """The revision Hermes' store holds for the session (``runtime_revision``), the fence a
        rename of it goes under, as Hermes' own commands read it. Raises ``ChatMissing`` and
        ``ChatUnavailable``."""
        def read(store):
            row = store.sessions.get(session_id)
            if row is None:
                raise ChatMissing("not_found")
            return getattr(row, "runtime_revision", None)

        revision = self._read(read)
        if not isinstance(revision, int) or isinstance(revision, bool):
            raise ChatUnavailable("Hermes did not say which revision the chat is at.")
        return revision

    def command(self, session_id, plan, deadline=None, fence=None, ready=None):
        """One slash command for the chat: Hermes' command list for its newest segment
        (``commands.catalog``, which Hermes reads under the chat's own profile and workspace).
        Never attached (``session.resume``): reading a session restores it in the gateway
        without opening it, so no on_session_open hook runs for a list, an unknown name or a
        refusal. ``plan(catalog)`` decides what runs: None for nothing, or ``(method,
        params)``, one of ``COMMAND_METHODS``, sent to that same segment. Returns ``(catalog,
        answer)``.

        A ``session.mutate`` is a rename and nothing else: Desktop's ``/title`` on the same call,
        under ``fence`` (``{"request", "revision", "session"}``). None makes one: a request id of
        its own, on the revision the store holds for the segment now. ``ready(fence)`` runs
        right before it goes out, so the board has it on record. A rename asked again goes under
        its first try's fence: Hermes answers its receipt when that one landed, and refuses it
        when the chat changed since. A fence refusal is never sent again on a newer revision,
        which could put these words over a title set since.

        Raises ``ChatMissing``, ``Declined`` when Hermes refused that call (its words),
        ``ChatUnavailable`` when nothing ran, and ``NoReply`` when the call went out without an
        answer."""
        tip = self.keys(session_id)[-1]
        with self._gateway(deadline=deadline) as call:
            try:
                catalog = call("commands.catalog", session_id=tip)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing ran
            step = plan(catalog)
            if step is None:
                return catalog, None
            method, params = step
            if method not in COMMAND_METHODS or (
                    method == "session.mutate" and params.get("operation") != RENAME):
                raise ValueError(f"not a command call: {method}")
            sent = {**params, "session_id": tip}
            if method == "session.mutate":
                if fence is None:
                    fence = {"request": uuid.uuid4().hex, "revision": self._revision(tip),
                             "session": tip}
                if ready is not None:
                    ready(fence)
                sent.update(session_id=fence["session"], request_id=fence["request"],
                            expected_revision=fence["revision"])
            try:
                return catalog, call(method, **sent)
            except (ChatMissing, NoReply, TooLate):
                raise
            except ChatUnavailable as exc:
                raise Declined(str(exc)) from exc

    def redirect(self, segment, generation, text, deadline=None, still=None):
        """Send the person's words into the turn running now, as Desktop's Redirect does:
        ``session.redirect`` in the segment that turn runs in, fenced on its
        ``execution_generation`` (the generation Hermes claimed its prompt with), so Hermes
        refuses it (``stale_generation``) once that turn is not the one running. During a model
        request Hermes cancels only that request and the turn goes on with the words as the
        person's message; during tools they reach the agent with the next tool result. The turn
        is not ended and no new one starts. ``still`` as ``steer``: asked after the attach,
        right before the call.

        A turn waiting on the person is never sent the words: Hermes would hold them until the
        prompt is answered, and Desktop queues them then (``busy-submit-state.ts``). It is read
        from the attach (``waits_on_person``), and once more from Hermes' live read after
        ``still`` (``_held``), which can take long enough for a prompt to open. That raises
        ``Waiting``, with nothing sent. A known limit remains, for a steer too: a prompt that
        opens between that read's answer and Hermes handling the call does not stop it, as
        Hermes takes a redirect or a steer whatever the turn waits on. Only Hermes could close
        it, by refusing one while a prompt is open.

        Returns True when the turn took the words (``redirected``), False only when Hermes
        confirms they reached no agent (``rejected`` with ``delivered: false``: Desktop queues
        them as the next message then). Raises ``ChatMissing``; ``ChatUnavailable`` when it did
        not happen: a refusal Hermes names (``REDIRECT_REFUSED``, in its text), or a call never
        sent (a lost attach, no time left, ``TurnChanged``, ``Waiting``); ``NoReply`` when
        Hermes may have done it: no answer, an error it does not name, a live agent's
        ``rejected`` (which can follow a delivery whose reply timed out), or any other answer.
        Hermes keeps no receipt of a redirect, so the words are never sent again on a guess."""
        with self._gateway(deadline=deadline) as call:
            try:
                attached = call("session.resume", session_id=segment, omit_messages=True)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was sent
            if waits_on_person(attached):
                raise Waiting("The turn waits on an answer from the person.")
            if still is not None:
                if not still():
                    raise TurnChanged("The turn these words were for is no longer running.")
                if self._held(call, segment):
                    raise Waiting("The turn waits on an answer from the person.")
            try:
                answer = call("session.redirect", session_id=segment, text=text,
                              execution_generation=generation)
            except (ChatMissing, NoReply, TooLate):
                raise
            except ChatUnavailable as exc:
                if any(refusal in str(exc) for refusal in REDIRECT_REFUSED):
                    raise
                raise NoReply(f"Hermes could not say whether it redirected: {exc}") from exc
        if answer.get("status") == "redirected":
            return True
        if answer.get("status") == "rejected" and answer.get("delivered") is False:
            return False
        raise NoReply(f"Hermes did not say the redirect missed: {answer.get('status')!r}")

    def blocked(self, segment, deadline=None):
        """Whether the turn running in ``segment`` waits on the person, as Hermes' own live read
        says (``session.active_list``, Desktop's sidebar poll: ``waiting``, the definition
        ``waits_on_person`` reads from an attach). It never attaches to the chat. Raises
        ``ChatUnavailable``."""
        with self._gateway(deadline=deadline) as call:
            return self._held(call, segment)

    @staticmethod
    def _held(call, segment):
        """``blocked`` on an open gateway: whether Hermes' live read (``session.active_list``)
        calls the turn running in ``segment`` ``waiting``. A read is never a send, so no answer
        is ``ChatUnavailable``, never ``NoReply``."""
        try:
            rows = call("session.active_list").get("sessions") or ()
        except NoReply as exc:
            raise ChatUnavailable(str(exc)) from exc
        return any(row.get("id") == segment and row.get("status") == "waiting" for row in rows)

    def speed(self, session_id, tier, deadline=None, still=None):
        """Set the chat's speed, as Desktop's Fast switch does: Hermes' ``config.set`` with key
        ``fast`` and the session this chat attaches as, which keeps the tier on that session
        only and never writes Hermes' settings. Hermes checks it against the chat's route and
        refuses a fast tier the route does not support (``fast_unavailable``). ``tier`` is one of
        ``SPEEDS``. ``still`` (when given) runs after the attach, right before the call, and may
        raise to send nothing.

        Raises ``ChatMissing``, ``ChatUnavailable`` when it did not happen (``Declined`` when
        Hermes refused it) and ``NoReply`` when it may have."""
        if tier not in SPEEDS:
            raise ValueError(tier)
        with self._gateway(deadline=deadline) as call:
            try:
                attached = call("session.resume", session_id=session_id, omit_messages=True)
            except NoReply as exc:
                raise ChatUnavailable(str(exc)) from exc  # nothing was set
            target = attached.get("session_id") or session_id
            if still is not None:
                still()
            try:
                call("config.set", session_id=target, key="fast", value=tier)
            except (ChatMissing, NoReply, TooLate):
                raise
            except ChatUnavailable as exc:
                raise Declined(str(exc)) from exc

    def _slot(self, session_id):
        """The session's deferred slot in Hermes' store (``runtime.deferred_pick``), decoded,
        or None (none where there is no store). Raises ``ChatUnavailable``."""
        try:
            stored = self._read(lambda store: store.runtime.deferred_pick(session_id))
        except ChatMissing:
            return None
        return dict(stored.pick) if stored is not None else None

    def settings(self, session_id, deadline=None):
        """The chat's model and effort as Hermes reports them for it (``reported``), from
        ``session.info``, which reads the chat without opening it: ``session.resume`` would run
        Hermes' on_session_open hook, which the chat's next turn waits on, and ask again about a
        pick Hermes asked about at a turn boundary. Plus ``pending``: the pick Hermes keeps for
        its next turn (``waiting_pick``), from the deferred slot Hermes keys by the chat's own id,
        the one the task holds. Raises ``ChatMissing`` and ``ChatUnavailable``."""
        with self._gateway(deadline=deadline) as call:
            info = call("session.info", session_id=session_id)
        return {**reported(info), "pending": waiting_pick(self._slot(session_id))}

    def complete(self, session_id, word, *, listable, deadline=None):
        """Hermes' ``@`` suggestions for ``word`` in this chat, as Desktop's composer asks for
        them: ``complete.path``, which the gateway roots in the chat's own folder (its policy
        cwd, where the chat's references resolve when a turn runs), never in one the caller
        names. It lists names only and never opens the chat.

        First, on the same connection, ``session.info`` names that folder (the same policy's
        cwd; None when it names none): ``listable(folder)`` judges it, and when it says no,
        nothing is listed. Returns ``(folder, items)``, Hermes' items being
        ``{"text", "display", "meta"}``. Raises ``ChatMissing`` and ``ChatUnavailable``."""
        with self._gateway(deadline=deadline) as call:
            info = call("session.info", session_id=session_id)
            cwd = info.get("cwd") if isinstance(info, dict) else None
            folder = cwd if isinstance(cwd, str) and cwd else None
            if not listable(folder):
                return folder, []
            found = call("complete.path", session_id=session_id, word=word)
        items = found.get("items") if isinstance(found, dict) else None
        return folder, items if isinstance(items, list) else []

    def configure(self, session_id, *, model=None, provider=None, reasoning=None, confirm=None,
                  deadline=None, still=None):
        """Pick the chat's model (with its provider, and its level when ``reasoning`` names one)
        or its effort, as Desktop's composer pills do: Hermes' ``session.mutate`` (operation
        ``model`` or ``reasoning``) on the session this chat attaches as, which changes that
        chat's own settings and never Hermes' default. It is fenced on the revision and
        execution generation the attach reported; Hermes refuses a write of the model through
        ``config.set`` (``use_session_mutation_model``).

        A turn that starts or settles between the attach and the pick moves those fences: that
        refusal changed nothing, so the chat is read again and the pick sent once more, as
        Desktop retries a value pick. ``confirm`` is the token of a confirmation Hermes asked for
        and the person said yes to: it goes back with the model, and Hermes applies the model only
        while that token still binds it (the same target over the same model, at the same chat
        revision). Never a token Hermes names in this call: one it asks with here is returned, for
        the person to answer. ``still`` (when given) runs after each attach, right before each
        ``session.mutate`` goes out, and may raise to send nothing.

        Returns ``{"deferred", "confirm_required", "confirm_message", "confirm_token"}``.
        ``deferred``: a turn runs, and Hermes applies the pick when the next one starts, unless it
        then refuses it or asks to confirm it (``waiting_pick``). Raises ``ChatMissing``,
        ``ChatUnavailable`` when it did not happen (``Declined`` when Hermes refused it) and
        ``NoReply`` when it may have."""
        if model is not None:
            operation = "model"
            payload = {"model": model, "provider": provider,
                       **({"reasoning": reasoning} if reasoning else {}),
                       **({"confirm": confirm} if confirm else {})}
        else:
            operation, payload = "reasoning", {"effort": reasoning}
        with self._gateway(deadline=deadline) as call:

            def attach():
                try:
                    attached = call("session.resume", session_id=session_id, omit_messages=True)
                except NoReply as exc:
                    raise ChatUnavailable(str(exc)) from exc  # nothing was picked
                if still is not None:
                    still()
                revision = attached.get("revision")
                generation = attached.get("execution_generation")
                if not (isinstance(revision, int) and isinstance(generation, int)):
                    raise ChatUnavailable("Hermes did not say which revision the chat is at.")
                return attached

            attached = attach()
            fenced = False
            while True:
                try:
                    # A request of its own each time: Hermes answers a reused id with its receipt.
                    answer = call("session.mutate",
                                  session_id=attached.get("session_id") or session_id,
                                  request_id=uuid.uuid4().hex,
                                  expected_revision=attached["revision"],
                                  expected_generation=attached["execution_generation"],
                                  operation=operation, payload=payload)
                except (ChatMissing, NoReply, TooLate):
                    raise
                except ChatUnavailable as exc:
                    moved = any(fence in str(exc) for fence in ("revision_conflict",
                                                                "stale_generation"))
                    if moved and not fenced:
                        fenced = True
                        attached = attach()
                        continue
                    raise Declined(str(exc)) from exc
                break
        guarded = answer.get("status") == "confirmation_required"
        return {"deferred": answer.get("status") == "deferred",
                "confirm_required": guarded,
                "confirm_message": (answer.get("confirm_message") or "") if guarded else "",
                "confirm_token": (_text(answer.get("confirm")) or "") if guarded else ""}

    def account(self, session_id, submits):
        """Which of these board submits (``{"request", "epoch"}``) are still unaccounted for: not
        in Hermes' store, and Hermes has not restarted since, so they may still land."""
        if not submits:
            return []
        epoch = self._epoch()
        return [s for s in submits
                if self._find(session_id, s["request"]) is None and epoch <= s.get("epoch", 0)]

    def clear(self, session_id, deadline=None, withdrawn=None, spare=None, seen=None):
        """One round of a stop, with Desktop's own calls: withdraw each queued prompt and interrupt
        the running one (``prompt.cancel``), resolve a lost one (``prompt.resolve_unknown``), then
        end the chat's background processes and async delegations (``process.stop``). Returns
        what Hermes did not acknowledge (empty once it took every call): a call it refused, one
        whose answer never came, or one not sent because ``deadline`` passed (``Unsent`` when
        the round sent no stop call at all). A deleted chat has nothing left to stop. Each queued
        prompt Hermes acknowledged withdrawing is added to ``withdrawn``. A prompt ``spare(row)``
        names is left alone (an automatic stop's: a message the person typed after it was asked).
        Every other prompt the round read is added to ``seen``, as it read then.

        A steer in transfer gets no call: Hermes refuses to cancel one (``cancel_session_input``)
        and settles it with the running turn. If that turn never took it, Hermes queues it again
        and may start it at once, so ``settle`` comes back for it.

        The queue goes first: Hermes starts the next queued prompt as soon as the running or lost
        one ends, so ending that first would let a queued prompt run."""
        try:
            rows = [row for row in self.busy(session_id) if not (spare and spare(row))]
        except ChatMissing:
            return []
        except ChatUnavailable as exc:
            return [Unsent(exc)]
        rows.sort(key=lambda row: row["status"] != "queued")
        if seen is not None:
            seen.extend(rows)
        refused, stopping = [], False
        try:
            with self._gateway(deadline=deadline) as call:
                # Attaching a live chat reuses it. A chat holding a pending prompt is about to run
                # it anyway, so attaching cannot start anything else.
                current = call("session.resume", session_id=session_id,
                               omit_messages=True).get("stored_session_id") or session_id
                attached = {session_id, current}
                for row in rows:
                    if fate(row) == STEERING:
                        continue  # it settles with the running turn, interrupted here
                    segment = row["target_session_id"]
                    if segment not in attached:
                        call("session.resume", session_id=segment, omit_messages=True)
                        attached.add(segment)
                    stopping = True
                    try:
                        if row["status"] == "unknown":
                            call("prompt.resolve_unknown", session_id=segment,
                                 admission_id=row["admission_id"],
                                 execution_generation=row.get("generation"))
                        else:
                            call("prompt.cancel", session_id=segment,
                                 admission_id=row["admission_id"])
                            if row["status"] == "queued" and withdrawn is not None:
                                withdrawn.append(row)
                    except ChatUnavailable as exc:
                        # Refused, or no answer: Hermes did not acknowledge this stop call, so
                        # the stop cannot be verified, even if the prompt ends on its own.
                        logger.warning("reminders-kanban: could not cancel %s in chat %s: %s",
                                       row["admission_id"], session_id, exc)
                        refused.append(f"Hermes did not take the stop of prompt "
                                       f"{row['admission_id']}: {exc}"[:300])
                stopping = True
                call("process.stop", session_id=current)
        except ChatMissing:
            return []  # deleted meanwhile
        except ChatUnavailable as exc:
            logger.warning("reminders-kanban: could not stop chat %s: %s", session_id, exc)
            said = f"Hermes did not take the stop: {exc}"[:300]
            return [*refused, said if stopping else Unsent(said)]
        return refused

    def settle(self, session_id, submits=(), limit=None, withdrawn=None, spare=None,
               seen=None, before=(), ran=None):
        """A stop: ``clear`` the chat, then wait until Hermes' store shows nothing queued, running
        or lost in it and every board submit in ``submits`` accounted for. Up to ``STOP_PASSES``
        rounds share ``limit``: a round sends the calls again as soon as a prompt shows up that no
        round has sent a call for (queued, or already running: Hermes starts a steer the
        interrupted turn never took, or a late board prompt, as soon as the chat is free), or when
        the chat is still not quiet at its end. ``limit`` bounds the whole stop: every call gets
        only what is left of it, and none is sent after it. A call Hermes refused or never answered
        keeps the stop unverified for good: later rounds still send theirs, but only Hermes'
        acknowledgement of every call counts, never the chat going quiet on its own. A round that
        sent no stop call at all (``Unsent``: Hermes could not be reached) is only tried again.
        A round Hermes did not take in full keeps watching the chat like any other: a prompt that
        shows up, or changes (a steer put back, a waiting one started), gets the next round at
        once, and the refusal is still reported.
        A chat that went quiet because a message that waited ran to its end is not stopped
        either (``_ran``): nothing sent before the stop may run after it. That is checked
        against ``before`` (what Hermes showed busy when the stop was asked for) as well as what
        the rounds read, so one that ran before the first round looked is named too.
        Returns ``(verified, left)``: what Hermes still showed (or did not take) when it gave up.
        ``withdrawn`` (a list) gathers the queued prompts Hermes acknowledged withdrawing, and
        ``seen`` every prompt a round read (``clear``), and ``ran`` what ``_ran`` read of each
        prompt that waited, as it read them (the newest read of one last). A prompt
        ``spare(row)`` names gets no stop call and does not keep the stop from counting."""
        limit = STOP_LIMIT if limit is None else limit
        seen = [] if seen is None else seen
        deadline = time.monotonic() + limit
        left = ["Hermes was not asked"]
        refused = []
        for _ in range(STOP_PASSES):
            if time.monotonic() >= deadline:
                break  # no stop call goes out after the deadline
            ends = min(deadline, time.monotonic() + limit / STOP_PASSES)
            first = len(seen)
            missed = self.clear(session_id, deadline=deadline, withdrawn=withdrawn, spare=spare,
                                seen=seen)
            refused += [m for m in missed if not isinstance(m, Unsent) and m not in refused]
            unsent = [m for m in missed if isinstance(m, Unsent)]
            # What this round read, and every prompt a round has sent a call for.
            read = {(row["admission_id"], fate(row)) for row in seen[first:]}
            asked = {row["admission_id"] for row in seen if row["status"] in PENDING}
            while True:
                left, rows = self._left(session_id, submits, spare)
                live = [row for row in rows if row["status"] in PENDING]
                if missed:
                    # Hermes did not take a call: the round is tried again at its end, or as soon
                    # as a prompt shows that this round did not read as it is now. One it refused
                    # and that still waits as it did is not worth a round.
                    left = [*refused, *unsent]
                    again = any((row["admission_id"], fate(row)) not in read for row in live)
                else:
                    left = [*left, *refused]
                    again = any(row["status"] == "queued" or row["admission_id"] not in asked
                                for row in live)
                if not left:
                    late = self._ran(session_id, [*before, *seen], ran)
                    if late:  # quiet, but a message from before the stop ran: no round undoes that
                        logger.warning("reminders-kanban: chat %s stopped too late: %s",
                                       session_id, "; ".join(late))
                    return not late, late
                if again or time.monotonic() >= ends:
                    break
                time.sleep(min(WATCH, max(0.0, ends - time.monotonic())))
        # Given up: a message that waited and ran meanwhile is named with what is left.
        left = [*left, *(said for said in self._ran(session_id, [*before, *seen], ran)
                         if said not in left)]
        logger.warning("reminders-kanban: could not prove chat %s stopped: %s", session_id,
                       "; ".join(left))
        return False, left

    def _ran(self, session_id, seen, rows=None):
        """The messages read waiting (queued, or being steered into the running turn), when the
        stop was asked for or by one of its rounds, that Hermes then ran to their end as a turn
        of their own, by its store now. Hermes has
        no call that withdraws a steer in transfer together with the interrupt (0.23.6:
        ``cancel_session_input`` refuses one, ``settle_steer_transfers`` queues an unread one
        again in the interrupted turn's own write, and the drain claims it at once), so a stop
        can only come back for it. One it came back too late for is said here: a message sent
        before the stop ran after it, which the chat going quiet does not make untrue.
        ``rows`` (a list) gathers every prompt that waited, as read here: the stop's own
        evidence of what became of each (withdrawn, run, still there), should no later read of
        Hermes' store answer."""
        waited = {row["admission_id"] for row in seen if fate(row) in ("queued", STEERING)}
        if not waited:
            return []
        try:
            now = self.prompts(session_id)
        except ChatMissing:
            return []
        except ChatUnavailable as exc:
            return [str(exc)]
        after = [row for row in now if row["admission_id"] in waited]
        if rows is not None:
            rows.extend(after)
        ended = [row for row in after if claimed(row) and fate(row) in ("completed", "failed")]
        return [f"Hermes ran prompt {row['admission_id']} to its end before the stop could take "
                "it back" for row in ended]

    def _left(self, session_id, submits, spare=None):
        """``(left, rows)``: what keeps a stop from counting yet (board submits that may still
        land, prompts that may still run), and those prompts as read. Submits are read first:
        one Hermes shows by then is in the prompts read after."""
        left = []
        try:
            if self.account(session_id, list(submits)):
                left.append("a board prompt Hermes has not shown yet")
        except ChatMissing:
            pass
        except ChatUnavailable as exc:
            left.append(str(exc))
        try:
            rows = [row for row in self.busy(session_id) if not (spare and spare(row))]
        except ChatMissing:
            return [], []  # deleted: its prompts went with it, and nothing can land in it
        except ChatUnavailable as exc:
            return [*left, str(exc)], []
        return [f"{row['status']} prompt {row['admission_id']}" for row in rows] + left, rows


class Turn:
    """One board prompt in a chat. ``admission`` is Hermes' id for it once known."""

    def __init__(self, chats, session_id, request, epoch, admission=None):
        self.chats, self.session_id, self.request = chats, session_id, request
        self.epoch, self.admission = epoch, admission

    @property
    def submit(self):
        """How the run records it: enough to account for it later from any process."""
        return {"request": self.request, "epoch": self.epoch, "admission": self.admission}

    def state(self):
        """``(status, error)``: ``queued``/``started``; ``terminal`` (with Hermes' error if it
        failed); ``unknown`` (Hermes lost track of the turn); ``never`` (Hermes never took it);
        ``unconfirmed`` (no answer yet). Raises ``ChatUnavailable`` when Hermes cannot say."""
        if self.admission is None:
            if self.chats.account(self.session_id, [self.submit]):
                return "unconfirmed", None
            self.admission = self.chats._find(self.session_id, self.request)
            if self.admission is None:
                return "never", "Hermes restarted before it took this turn."
        status, error = self.chats._admission(self.admission)
        return ("terminal", error) if status in ("terminal", "gone") else (status, None)
