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
- Watching: Hermes' ``state.db`` read through ``hermes_state`` opened read-only: the turn's
  admission (queued, started, terminal), and the chat's queue.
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
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import ExitStack, contextmanager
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

def pending(prompt):
    """Whether a prompt may still run or hand back: queued, running, lost, or steered into the
    running turn and not settled with it yet."""
    return prompt["status"] in PENDING or prompt.get("outcome") == STEERING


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


def standing(prompts, handback):
    """A handback (``mark`` when it was made) against the chat now. The one rule for settling and
    for Accept, by identity only (never by queue order):

    - ``waiting``: another prompt is queued, running, lost or being steered (it may still answer).
    - ``running``: its own turn still runs, and nothing else waits or ran since.
    - ``stale``: a prompt claimed after the handback (it ran, or may have, after it).
    - ``unproven``: Hermes cannot show this result answers the chat's newest message: its turn is
      unknown, did not complete, or took a steered message (which may have reached the agent
      after the handback).
    - ``current``: its turn completed, and it was the newest prompt the chat ran."""
    claim = handback.get("claim") or {}
    own = next((p for p in prompts if p["admission_id"] == claim.get("admission")
                and p.get("generation") == claim.get("generation")), None)
    if any(pending(p) for p in prompts if p is not own):
        return "waiting"
    if own is None:
        return "unproven"
    seen = {tuple(pair) for pair in handback.get("seen") or ()}
    turn = (own["target_session_id"], own["generation"])
    for p in prompts:
        if p is own or not claimed(p):
            continue
        if (p["target_session_id"], p["generation"]) == turn:
            return "unproven"  # steered into its turn
        if (p["admission_id"], p["generation"]) not in seen:
            return "stale"
    if own["status"] == "started":
        return "running"
    if own["status"] != "terminal":
        return "waiting"
    return "current" if own.get("outcome") == "completed" else "unproven"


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


def _title(home, base):
    """A title no other chat holds, so the chat is easy to tell apart in Recents."""
    base = " ".join(str(base).split())[:TITLE_LIMIT] or "Reminder"
    db = Path(home) / "state.db"
    if not db.exists():
        return base
    try:
        from hermes_state_titles import next_title_in_lineage

        with sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True) as conn:
            return next_title_in_lineage(conn, base)
    except (ImportError, sqlite3.Error):
        return None  # untitled: Hermes names it after the first message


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
                raise ChatUnavailable("the stop ran out of time")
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
        """Hermes' ``state.db``, read-only. Raises ``ChatMissing`` when there is none and
        ``ChatUnavailable`` when it cannot be opened (it may be mid-write)."""
        from hermes_state import SessionDB

        db = self.home / "state.db"
        if not db.exists():
            raise ChatMissing("not_found")
        failure = None
        for attempt in range(3):
            if attempt:
                time.sleep(0.2)
            try:
                store = SessionDB(db, read_only=True)
            except Exception as exc:
                failure = exc
                continue
            try:
                yield store
                return
            finally:
                store.close()
        raise ChatUnavailable(f"Hermes' store could not be read: {failure}"[:300]) from failure

    def _read(self, read):
        try:
            with self._store() as store:
                return read(store)
        except ChatUnavailable:
            raise
        except Exception as exc:
            raise ChatUnavailable(f"Hermes' store could not be read: {exc}"[:300]) from exc

    def _keys(self, store, session_id):
        """The ids the chat goes by, in the order its turns ran: its own, every segment
        compression started after it, and the one its messages land in now. ``/new`` and
        ``/branch`` children are not among them. Raises ``ChatMissing`` for a deleted chat."""
        if not store.get_session(session_id):
            raise ChatMissing("not_found")
        keys = [session_id]
        for key in (*store.get_compression_chain(session_id),
                    store.resolve_resume_session_id(session_id) or session_id):
            if key not in keys:
                keys.append(key)
        return keys

    def keys(self, session_id):
        """``_keys``: every session id a turn in this chat runs under. Raises ``ChatMissing`` and
        ``ChatUnavailable``."""
        return self._read(lambda store: self._keys(store, session_id))

    def conversation(self, session_id):
        """The chat's conversation id, the first id of its compression lineage: the one a task
        is bound under, whichever id of the chat Desktop has open. A ``/new`` or ``/branch`` chat
        has its own. Raises ``ChatMissing`` and ``ChatUnavailable``."""
        def read(store):
            if not store.get_session(session_id):
                raise ChatMissing("not_found")
            return (store.get_compression_lineage(session_id) or [session_id])[0]

        return self._read(read)

    def prompts(self, session_id, pending_only=False):
        """The chat's prompts (Hermes' admissions), oldest first; with ``pending_only`` only those
        queued, running or lost. Each claimed one carries ``turn`` (``newest``). Raises
        ``ChatMissing`` and ``ChatUnavailable``."""
        from hermes_state_runtime import list_session_admissions

        def read(store):
            rows = []
            for index, key in enumerate(self._keys(store, session_id)):
                for row in list_session_admissions(store, session_id=key,
                                                   pending_only=pending_only):
                    row["turn"] = None if row.get("generation") is None else [
                        index, row["generation"]]
                    rows.append(row)
            return sorted(rows, key=lambda row: row["seq"])

        return self._read(read)

    def parent(self, session_id):
        """The session this one continues or branched from, or None. Raises ``ChatUnavailable``."""
        return self._read(lambda store: (store.get_session(session_id) or {}).get(
            "parent_session_id"))

    def reply(self, admission_id):
        """What the agent answered in this prompt's turn (Hermes' stored ``final_response``), or
        None if Hermes kept none. Raises ``ChatUnavailable``."""
        from gateway.session_results import admission_result

        def read(store):
            result = (admission_result(store, admission_id) or {}).get("result") or {}
            text = result.get("final_response")
            return text.strip() if isinstance(text, str) and text.strip() else None

        return self._read(read)

    def _admission(self, admission_id):
        """``(status, error)`` of one admission; error only once it ended badly."""
        from hermes_state_runtime import get_session_admission

        def read(store):
            row = get_session_admission(store, admission_id=admission_id)
            if row is None:
                return "gone", None
            if row["status"] != "terminal":
                return row["status"], None
            from gateway.session_results import admission_result

            result = ((admission_result(store, admission_id) or {}).get("result")) or {}
            if row.get("outcome") == "completed" and not result.get("failed"):
                return "terminal", None
            return "terminal", str(result.get("error") or "")[-500:] or (
                f"Hermes ended the turn ({row.get('outcome') or 'failed'}).")

        return self._read(read)

    def _find(self, session_id, request):
        """The admission a submit made, by its request id, or None if Hermes has none."""
        def read(store):
            keys = self._keys(store, session_id)
            with store._read_ctx() as conn:
                row = conn.execute(
                    "SELECT admission_id FROM session_admissions WHERE request_id=? AND "
                    f"target_session_id IN ({','.join('?' * len(keys))})",
                    (request, *keys)).fetchone()
            return row[0] if row else None

        return self._read(read)

    def _epoch(self):
        """The gateway owner's generation; it moves on every Hermes restart. A submit made under
        an older one that left no row can never land: Hermes refuses writes from a stale owner."""
        def read(store):
            with store._read_ctx() as conn:
                row = conn.execute("SELECT epoch FROM runtime_epoch WHERE singleton=1").fetchone()
            return row[0] if row else 0

        return self._read(read)

    # -- What the runner uses ---------------------------------------------------------------

    def approval_gap(self):
        """``approval_gap`` for this profile, as the gateway reads it for a turn: Hermes' own
        readers, under the profile's own home and secrets (a ``${VAR}`` in the config resolves
        against its ``.env``). Raises ``ChatUnavailable`` when it cannot be read: no turn starts
        unchecked.

        Hermes 0.23.1 has no ``agent.runtime_scope``: there the profile is bound as its gateway
        binds a turn (``gateway.run._profile_runtime_scope``)."""
        try:
            from tools import approval_context as approvals

            with ExitStack() as scope:
                try:
                    from agent.runtime_scope import bind_profile_scope
                except ModuleNotFoundError as missing:
                    if missing.name != "agent.runtime_scope":
                        raise
                    from agent.secret_scope import reset_secret_scope, set_secret_scope
                    from hermes_cli.env_loader import hydrate_profile_secret_sources
                    from hermes_constants import (
                        reset_hermes_home_override,
                        set_hermes_home_override,
                    )
                    from tui_gateway.launch_profile_policy import owner_secret_scope

                    home = str(self.home)
                    scope.callback(reset_hermes_home_override, set_hermes_home_override(home))
                    hydrate_profile_secret_sources(self.home)
                    scope.callback(reset_secret_scope, set_secret_scope(
                        owner_secret_scope(self.home), profile_home=home))
                else:
                    scope.enter_context(bind_profile_scope(self.home))
                return approval_gap(approvals._get_approval_mode(),
                                    approvals._get_cron_approval_mode(),
                                    approvals._get_single_query_approval_mode())
        except Exception as exc:
            raise ChatUnavailable(
                f"Hermes' approval settings could not be read: {exc}"[:300]) from exc

    def begin(self, text, *, title=None, session_id=None, request=None, ready=None,
              launch=None, creation=None):
        """Send one turn: in a new chat titled after ``title``, or in chat ``session_id``.

        ``ready(chat_id, submit)`` runs once the chat exists, right before the prompt is sent (the
        task binds a new chat and records the submit then). ``launch`` (``{"model", "provider",
        "reasoning"}``, ``agent_settings.launch``) is what a new chat asks to start with; it is
        never sent into an existing chat (``launch_overrides``). Automatic pickup supplies
        ``creation`` to save the exact session creation request until the task binds its chat.
        Returns the ``Turn``. Raises
        ``ChatUnavailable`` when Hermes refused or never got the prompt; a prompt that went out
        without an answer still returns a ``Turn`` (``admission`` None): Hermes may have it."""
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
                    name = _title(self.home, title)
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
                receipt = call("prompt.submit", session_id=chat_id, submission_id=request,
                               text=text, finite=True)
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
        ``session.resume``, which would attach as a viewer), all in one store snapshot: the chat's
        messages across its compression lineage, oldest first, as ``SessionDB.get_messages`` gives
        them; its queued, running or lost prompts, oldest first; the request ids of the prompts
        Hermes handed to a turn and did not reject (``Runner._sent_through``'s rule); and the id of
        the chat's newest compression continuation, the one these messages were read from (what
        Desktop opens for Open in Hermes).

        Only this chat: its compression continuations (``get_compression_chain``), never
        ``resolve_resume_session_id``, which may walk into another chat forked from it. Raises
        ``ChatMissing`` for a deleted chat, ``ChatUnavailable`` when Hermes cannot say, or would
        give messages from any other chat."""
        from agent.turn_failure_copy import untyped_failed_turn_display_kind
        from hermes_state_runtime import list_session_admissions

        def read(store):
            if not store.get_session(session_id):
                raise ChatMissing("not_found")
            chain = store.get_compression_chain(session_id) or [session_id]
            lineage = {*store.get_compression_lineage(session_id), *chain}
            rows = store.get_messages(chain[-1], include_compacted=True, include_ancestors=True)
            if session_id not in lineage or any(r.get("session_id") not in lineage for r in rows):
                raise ChatUnavailable("Hermes did not give exactly this task's chat.")

            def admissions(pending_only):
                return sorted((row for key in sorted(lineage)
                               for row in list_session_admissions(store, session_id=key,
                                                                  pending_only=pending_only)),
                              key=lambda row: row["seq"])

            admitted = {}
            for prompt in admissions(False):
                if (claimed(prompt) and prompt.get("request_id")
                        and prompt.get("outcome") != "rejected"):
                    key = prompt["request_id"]
                    # Compression can move the message to a later segment. Only join a request
                    # that identifies one admission across the whole conversation.
                    admitted[key] = prompt["admission_id"] if key not in admitted else None
            for row in rows:
                meta = row.get("display_metadata")
                if row.get("role") == "user" and isinstance(meta, dict):
                    row["admission_id"] = admitted.get(meta.get("submission_id"))
                # Hermes' own read-side typing (as session.resume): a failed-turn notice saved
                # before Hermes tagged it is still Hermes' notice, not the agent's reply.
                failed = not row.get("display_kind") and untyped_failed_turn_display_kind(
                    row.get("role"), row.get("content"))
                if failed:
                    row["display_kind"] = failed
            started = set(admitted)
            return rows, admissions(True), started, chain[-1]

        return self._read(read)

    def account(self, session_id, submits):
        """Which of these board submits (``{"request", "epoch"}``) are still unaccounted for: not
        in Hermes' store, and Hermes has not restarted since, so they may still land."""
        if not submits:
            return []
        epoch = self._epoch()
        return [s for s in submits
                if self._find(session_id, s["request"]) is None and epoch <= s.get("epoch", 0)]

    def clear(self, session_id, deadline=None, withdrawn=None, spare=None):
        """One round of a stop, with Desktop's own calls: withdraw each queued prompt and interrupt
        the running one (``prompt.cancel``), resolve a lost one (``prompt.resolve_unknown``), then
        end the chat's background processes and async delegations (``process.stop``). Returns
        what Hermes did not acknowledge (empty once it took every call): a call it refused, one
        whose answer never came, or one not sent because ``deadline`` passed (``Unsent`` when
        the round sent no stop call at all). A deleted chat has nothing left to stop. Each queued
        prompt Hermes acknowledged withdrawing is added to ``withdrawn``. A prompt ``spare(row)``
        names is left alone (an automatic stop's: a message the person typed after it was asked).

        The queue goes first: Hermes starts the next queued prompt as soon as the running or lost
        one ends, so ending that first would let a queued prompt run."""
        try:
            rows = [row for row in self.busy(session_id) if not (spare and spare(row))]
        except ChatMissing:
            return []
        except ChatUnavailable as exc:
            return [Unsent(exc)]
        rows.sort(key=lambda row: row["status"] != "queued")
        refused, stopping = [], False
        try:
            with self._gateway(deadline=deadline) as call:
                # Attaching a live chat reuses it. A chat holding a pending prompt is about to run
                # it anyway, so attaching cannot start anything else.
                current = call("session.resume", session_id=session_id,
                               omit_messages=True).get("stored_session_id") or session_id
                attached = {session_id, current}
                for row in rows:
                    if row.get("outcome") == STEERING:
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

    def settle(self, session_id, submits=(), limit=None, withdrawn=None, spare=None):
        """A stop: ``clear`` the chat, then wait until Hermes' store shows nothing queued,
        running or lost in it and every board submit in ``submits`` accounted for. Up to
        ``STOP_PASSES`` rounds share ``limit``: a round sends the calls again when a prompt shows
        up queued, or when the chat is still not quiet at its end (a late board prompt may have
        started). ``limit`` bounds the whole stop: every call gets only what is left of it, and
        none is sent after it. A call Hermes refused or never answered keeps the stop unverified
        for good: later rounds still send theirs, but only Hermes' acknowledgement of every call
        counts, never the chat going quiet on its own. A round that sent no stop call at all
        (``Unsent``: Hermes could not be reached) is only tried again. Returns ``(verified,
        left)``: what Hermes still showed (or did not take) when it gave up. ``withdrawn`` (a
        list) gathers the queued prompts Hermes acknowledged withdrawing (``clear``). A prompt
        ``spare(row)`` names gets no stop call and does not keep the stop from counting."""
        limit = STOP_LIMIT if limit is None else limit
        deadline = time.monotonic() + limit
        left = ["Hermes was not asked"]
        refused = []
        for _ in range(STOP_PASSES):
            if time.monotonic() >= deadline:
                break  # no stop call goes out after the deadline
            ends = min(deadline, time.monotonic() + limit / STOP_PASSES)
            missed = self.clear(session_id, deadline=deadline, withdrawn=withdrawn, spare=spare)
            refused += [m for m in missed if not isinstance(m, Unsent) and m not in refused]
            if missed:  # Hermes did not take a call: the round is tried again shortly
                left = [*refused, *(m for m in missed if isinstance(m, Unsent))]
                time.sleep(max(0.0, ends - time.monotonic()))
                continue
            while True:
                left, queued = self._left(session_id, submits, spare)
                left = [*left, *refused]
                if not left:
                    return True, []
                if queued or time.monotonic() >= ends:
                    break
                time.sleep(min(WATCH, max(0.0, ends - time.monotonic())))
        logger.warning("reminders-kanban: could not prove chat %s stopped: %s", session_id,
                       "; ".join(left))
        return False, left

    def _left(self, session_id, submits, spare=None):
        """``(left, queued)``: what keeps a stop from counting yet (board submits that may still
        land, prompts that may still run), and whether a prompt waits queued. Submits are read
        first: one Hermes shows by then is in the prompts read after."""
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
            return [], False  # deleted: its prompts went with it, and nothing can land in it
        except ChatUnavailable as exc:
            return [*left, str(exc)], False
        left = [f"{row['status']} prompt {row['admission_id']}" for row in rows] + left
        return left, any(row["status"] == "queued" for row in rows)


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
