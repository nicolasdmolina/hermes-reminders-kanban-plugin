"""Stand-in for Hermes chats, plus a stand-in for the legacy scheduled-job drain, shaped like
``runner.LegacyCron``.

``FakeChat`` subclasses the real ``chat.Chats`` and replaces only Hermes itself: the gateway
calls (create, resume, submit, cancel) and the store reads (queue, admissions, owner epoch).
So the plugin's own logic (``busy``, ``account``, ``settle``, ``Turn``) runs for real.

Like Hermes, each chat has a FIFO queue drained by its own thread: one prompt runs at a time,
in order, whoever sent it. A prompt the person typed is ``type(chat_id, text)``. A running
prompt blocks until a test ends it (``finish``) or a stop cancels it. With ``on_turn`` it plays
a scripted agent instead: ``on_turn(chat_id, text)`` runs inside the turn, where ``text`` is the
whole chat so far; its return value, if any, is the turn's error. Hand back with ``handback``.
``answer(chat_id, text)`` sets what the running turn replies (Hermes' ``final_response``); a turn
replies nothing unless told. ``notify(chat_id, text)`` is Hermes waking the chat on its own (a
background process's completion notice), not a person.

Like Hermes, a claim gets the chat's next ``generation`` (its own counter, apart from ``seq``).
``steer_in_desktop(entry)`` hands a queued prompt to the running turn (Desktop's Steer): it turns
terminal ``steering`` with that turn's generation, and settles with it (``steered``,
``interrupted``, or back to ``queued`` with no generation if the turn never took it:
``steer_in_desktop(..., taken=False)``). ``steer`` is the popup's Steer (``Chats.steer``), answered
as Hermes' ``prompt.steer_queued`` answers: ``steer_answer`` is ``ok``, ``lost`` (Hermes did it,
no answer came), ``unheard`` (no answer, nothing done), a refusal Hermes names, or any other
error (``storage_unavailable``: it may follow the commit, which ``steer_commits`` decides, and
the real client raises it as ``NoReply``); ``steer_taken``
says whether the running turn takes the words before it ends. ``returned`` says what a stop finds
of a steer the turn it interrupted never took, which Hermes puts back in the queue and may claim
at once: ``starts`` (its turn is running when the stop looks again, as Hermes' drain does),
``runs`` (its turn already finished) or ``waits`` (still queued).
``settings``/``configure`` are the chat's model and effort, as Desktop's composer pills read and
pick them (``session.mutate``): a chat starts on its ``launch`` (else ``DEFAULT``); a model or an
effort picked while a turn runs is ``deferred``: Hermes keeps it in the chat's slot
(``chat["pending"]``, shaped as Hermes stores it) and resolves it at the next turn boundary, the
end of the running turn (``ran_on`` records what each turn ran on). A model keeps the chat's level
unless the pick names one. ``settings`` reports the applied model only, with the waiting pick as
``pending``, and never opens the chat (``session.info``). ``configured`` records each pick that
reached Hermes as ``(chat, operation, payload, confirm token or None)``; ``configure_answer`` is
``ok``, ``confirm`` (every model is guarded: Hermes asks with a token bound to the target, the
chat's model and its ``revision``, and applies the model only when that token comes back),
``refuse`` (Hermes refuses the pick) or ``lost`` (done, no answer). At the boundary a guarded
waiting model is asked (the slot's ``awaiting_confirm``, asked again after a pick's attach,
``session.resume``) and stays; ``boundary_answer = "refuse"`` drops it instead (a pick that no
longer resolves).
``redirect`` is the popup's Redirect (``Chats.redirect``), answered as Hermes' ``session.redirect``
answers: ``redirect_answer`` is ``ok`` (the running turn takes the words: they join the chat and
the turn is marked ``intervened``, as Hermes' stored result marks it), ``rejected`` (nothing live
could take them: ``delivered: false``), ``ambiguous`` (a live agent's ``rejected``, which can
follow delivery: here the words did go in), a refusal Hermes names, ``lost`` (taken, no answer)
or ``unheard`` (no answer, nothing done). A redirect fenced on a generation that is not the
running turn's is refused ``stale_generation``, as Hermes refuses it. ``asking``: the running
turn waits on the person (an approval): ``blocked`` says so, and a redirect or a steer sends
nothing (``Waiting``), read at the attach and again after ``still``; ``on_live_read`` runs
during that second read, and a steer then looks at its turn once more. ``speed`` is the Fast
switch (``config.set`` key ``fast`` on the session): ``fast_models`` are the models whose route
supports a fast tier (else
``fast_unavailable``), and ``speed_answer`` is ``ok`` or ``lost``; ``speeds`` records each that
reached Hermes. ``settings`` reports the chat's ``fast`` and ``tier``.
``next_up(entry)`` makes the queue run that prompt next, out of ``seq`` order. ``interrupt`` stops
the running turn the way Desktop's Stop does. A stop (``clear``) records its ``process.stop`` in
``stops``.

``command`` is a slash command from the popup (``Chats.command``): the chat's command list
(``catalog``, shaped as Hermes' ``commands.catalog`` answers, a copy of ``CATALOG`` to start),
read for its newest segment without attaching it (recorded in ``catalogs``), then the one call the
plan asks for, recorded in ``commanded`` as ``(session, method, params as sent)`` and answered from
``command_answers`` (by method: a result, an exception to raise, or a function of the chat and the
params). By default ``slash.exec`` answers ``{"output": "<command> for <segment>"}`` and
``session.mutate`` renames the chat as Hermes does: a request id it answered before gets that
receipt again, a revision the chat moved past is refused (``revision_conflict``), and so is a
title another chat holds (Hermes' words). ``renamed`` lists the renames that landed;
``rename(chat, title)`` is the person renaming the chat in Desktop.

``submit`` decides what ``prompt.submit`` does: ``ok`` (committed, answered), ``refuse`` (an
error answer), ``lost`` (no answer; committed at once), ``late`` (no answer; committed only when
the test calls ``commit_late``), ``never`` (no answer, never committed). It governs a message sent
from the task popup (``say``) too, which also takes ``too_late`` (the deadline passed after the
board recorded it and before it went out); ``take_back(entry)`` is the person removing one in
Desktop.
"""

import base64
import copy
import hashlib
import itertools
import json
import threading
import time
import uuid

from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution.chat import ChatMissing, ChatUnavailable, Turn

# Hermes' ``commands.catalog`` for a chat, cut to what the popup reads (0.23.6's shapes and words).
CATALOG = {
    "pairs": [
        ["/new", "Start a new session (fresh session ID + history) (usage: /new [name])"],
        ["/branch", "Branch the current session (usage: /branch [--here] [name])"],
        ["/title", "Set a title for the current session (usage: /title [name])"],
        ["/stop", "Interrupt the running turn and stop this session's background subagents and "
                  "processes"],
        ["/queue", "Queue a prompt for the next turn, or list/edit/rm/move/clear queued prompts "
                   "(usage: /queue [<prompt>|list|edit N <prompt>|rm N|move A B|clear])"],
        ["/steer", "Inject a message after the next tool call without interrupting "
                   "(usage: /steer <prompt>)"],
        ["/compress", "Compress the conversation context (usage: /compress [here [N]])"],
        ["/status", "Show session, model, token, and context info"],
        ["/context", "Show detailed context window view with usage gauge, category breakdown, "
                     "compression stats, and throughput (usage: /context [all])"],
        ["/usage", "Show token usage and rate limits; `reset` redeems a banked Codex limit reset "
                   "(usage: /usage [reset [--force]])"],
        ["/help", "Show available commands (/help skills lists skill commands, /help <text> "
                  "filters) (usage: /help [<page>|skills|<filter>])"],
        ["/model", "Switch model (session-scoped; --global to persist) (usage: /model [model])"],
        ["/reasoning", "Manage reasoning effort and display (usage: /reasoning [level])"],
        ["/plan", "Write a plan before changing anything"],
        ["/tidy", "Tidy a folder"],
    ],
    "canon": {name: name for name in ("/new", "/branch", "/title", "/stop", "/queue", "/steer",
                                      "/compress", "/status", "/context", "/usage", "/help",
                                      "/model", "/reasoning")}
    | {"/q": "/queue", "/s": "/steer", "/ctx": "/context", "/fork": "/branch"},
    "commands": {
        "/status": {"argument_mode": None, "desktop": None, "slash_exec": True},
        "/context": {"argument_mode": "options", "desktop": None, "slash_exec": True},
        "/ctx": {"argument_mode": "options", "desktop": None, "slash_exec": True},
        "/usage": {"argument_mode": "text", "desktop": None, "slash_exec": True},
        "/title": {"argument_mode": "text", "desktop": None, "slash_exec": True},
        "/new": {"argument_mode": "text", "desktop": None, "slash_exec": False},
    },
    # Hermes lists each command once more under its category (``cat_map``), skills under "Skills".
    "categories": [
        {"name": "Session", "pairs": [["/new", "Start a new session"], ["/branch", "Branch"],
                                      ["/title", "Set a title"], ["/stop", "Interrupt"],
                                      ["/queue", "Queue"], ["/steer", "Steer"],
                                      ["/compress", "Compress"]]},
        {"name": "Info", "pairs": [["/status", "Status"], ["/context", "Context"],
                                   ["/usage", "Usage"], ["/help", "Help"]]},
        {"name": "Configuration", "pairs": [["/model", "Model"], ["/reasoning", "Reasoning"]]},
        {"name": "Skills", "pairs": [["/plan", "Plan"], ["/tidy", "Tidy"]]},
    ],
    "sub": {"/queue": ["list", "edit", "rm", "move", "clear", "add"], "/context": ["all"]},
    "skills": {"/plan": {"usage": 2, "origin": "user"}, "/tidy": {"usage": 5, "origin": "user"}},
    "skill_count": 2, "warning": "", "plugin_discovery_error": "",
    "plugin_commands": {}, "plugin_busy_commands": [],
    "retired": {"/export": "`/export` is now `/backup export`."},
}


def _pending(entry):
    """Like ``chat.pending``: may still run (a steer in transfer settles with its turn)."""
    return entry["status"] in chat_module.PENDING or entry.get("outcome") == "steering"


# What a chat runs on when nothing picked another model for it.
DEFAULT = {"model": "hermes-default", "provider": "nous", "reasoning": "medium"}


class FakeChat(chat_module.Chats):
    def __init__(self, *, fail_create=False, on_turn=None, missing=False):
        super().__init__("/nonexistent")
        self.fail_create, self.on_turn, self.missing = fail_create, on_turn, missing
        self.fail_resume = False  # Hermes refuses to continue a chat
        self.down = False  # Hermes cannot be reached: nothing about its queue can be proven
        self.gap = None  # approval_gap's answer for this profile
        self.submit = "ok"
        self.epoch = 1
        self.on_begin = None  # called with the chat id once the chat exists
        self.chats = {}  # chat id -> {"title", "messages", "queue"}
        self.create_requests = {}
        self.cancelled, self.begun, self.turns, self.launches = [], [], [], []
        self.started = threading.Event()
        self.lock = threading.RLock()
        self._late = []
        self._ids = itertools.count(1)
        self.stops = []  # chats a stop sent ``process.stop`` for (Desktop's /stop)
        self.said, self.withdrew = [], []  # popup sends and removes that reached Hermes
        # Files and pictures a send staged (``(kind, chat, name)``), what each send submitted,
        # the names the profile's attachments hold, and what staging answers (``ok`` or the
        # refusal Hermes names).
        self.staged, self.submitted, self.attachment_names = [], [], set()
        self.stage_answer = "ok"
        self.cancel = "ok"  # what ``withdraw``'s ``prompt.cancel`` does: ``ok`` or ``lost``
        self.steers = []  # popup steers that reached Hermes
        self.replaced = []  # popup edits that reached Hermes: (old admission, text, request)
        # What ``prompt.replace_queued`` does: ``ok``; ``lost`` (done, no answer); ``never`` (no
        # answer, nothing done); ``old`` (a Hermes from before the verb); ``full`` (Hermes' queue
        # is full: refused, nothing changed); ``too_late`` (the deadline passed before it went out).
        self.replace_answer = "ok"
        self.on_attach = None  # called while a steer or a pick attaches, before it is sent
        self.on_live_read = None  # called during Hermes' live read after a steer's last look
        # Called once, as a stop's first round begins: what happens in the chat between the
        # stop's snapshot at the press and that round's own read.
        self.on_clear = None
        self.steer_answer, self.steer_taken, self.steer_commits = "ok", True, True
        self.returned = "starts"  # an unread steer a stop put back: ``starts``, ``runs``, ``waits``
        # chat id -> the id ``session.resume`` answers for it (default: the chat's own id, its
        # receipt owner, which compression keeps)
        self.resumes = {}
        self.parents = {}  # session id -> the session it continues (compression) or branched from
        # (session id, operation, payload, confirmed): picks that reached Hermes
        self.configured = []
        self.configure_answer = "ok"
        self.boundary_answer = "ok"  # or ``refuse``: a waiting model no longer resolves
        self.ran_on = []  # (chat id, model, provider, reasoning) as each turn started
        self.catalog = copy.deepcopy(CATALOG)
        self.catalogs = []  # the sessions a command list was read for
        self.commanded = []  # (session, method, params): popup commands' calls that reached Hermes
        self.command_answers = {}
        self.receipts = {}  # a rename's request id -> (what it asked, Hermes' answer)
        self.renamed = []  # titles a popup rename set

        self.redirects = []  # (segment, generation, text): redirects that reached Hermes
        self.redirect_answer = "ok"
        self.asking = False  # the running turn waits on the person (an approval)
        self.speeds = []  # (session id, key, value): speed picks that reached Hermes
        self.speed_answer = "ok"
        self.fast_models = set()

        # word -> what ``complete.path`` lists for it; (chat id, word) for each one asked
        self.completions, self.completed = {}, []
        self.folders = {}  # chat id -> the folder ``session.info`` names for it (its cwd)

    # -- Hermes' surfaces -----------------------------------------------------------------

    def approval_gap(self):
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        return self.gap

    def create(self, title):
        chat_id = f"local-chat{next(self._ids)}"
        self.chats[chat_id] = {"title": title, "messages": [], "queue": [], "deleted": False,
                               "generations": itertools.count(1), "next": None, "hold": False,
                               "runtime": dict(DEFAULT), "pending": None, "revision": 1,
                               "reask": False, "tier": None}
        threading.Thread(target=self._drain, args=(chat_id,), daemon=True).start()
        return chat_id

    def begin(self, text, *, title=None, session_id=None, request=None, ready=None,
              launch=None, creation=None, attachments=()):
        self.launches.append((session_id, launch))
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        if session_id is None:
            if self.fail_create:
                raise ChatUnavailable("chats are off")
            if creation:
                if creation.request is None:
                    creation.save(dict(request_id=request, title=title, launch=launch))
                key = creation.request["request_id"]
                if key not in self.create_requests:
                    self.create_requests[key] = self.create(creation.request["title"])
                session_id = self.create_requests[key]
            else:
                session_id = self.create(title)
            self.chats[session_id]["runtime"].update(
                {k: v for k, v in (launch or {}).items() if k in DEFAULT})
        elif self.fail_resume:
            raise ChatUnavailable("Hermes did not answer.")
        self.begun.append(session_id)
        if self.on_begin is not None:
            self.on_begin(session_id)
        turn = Turn(self, session_id, request, self.epoch)
        if ready is not None:
            ready(session_id, turn.submit)
        # Staged after ``ready`` on the same connection, as ``Chats.begin`` does.
        pictures = [self._stage("image", session_id, item)
                    for item in attachments if item["kind"] == "image"]
        refs = [self._stage("file", session_id, item)
                for item in attachments if item["kind"] == "file"]
        text = chat_module.composed(text, refs, bool(pictures))
        media = {"media": [{"path": f"/native/{sha}.{ext}", "size": 1} for sha, ext in pictures]} \
            if pictures else None
        if attachments:
            self.submitted.append({"session": session_id, "request": request, "text": text,
                                   "pictures": [sha for sha, _ in pictures], "refs": list(refs),
                                   "finite": True})
        if self.submit == "refuse":
            raise ChatUnavailable("queue_full")
        if self.submit in ("lost", "late", "never"):
            if self.submit == "lost":
                self._admit(session_id, text, request, media=media)
            elif self.submit == "late":
                self._late.append((session_id, text, request))
            return turn
        turn.admission = self._admit(session_id, text, request, media=media)["admission_id"]
        return turn

    def commit_late(self):
        """The gateway finally commits the prompts whose submit got no answer (one admission per
        request id, as Hermes keeps it)."""
        for args in self._late:
            chat_id, request = args[0], args[2]
            if not any(e["request_id"] == request for e in self.chats[chat_id]["queue"]):
                self._admit(*args)
        self._late.clear()

    def _admit(self, chat_id, text, request=None, typed=False, principal="uid:501", media=None):
        with self.lock:
            seq = next(self._ids)
            entry = {"admission_id": f"adm-{seq}", "seq": seq,
                     "request_id": request or f"desktop-{seq}", "principal_id": principal,
                     # A board turn is a finite run; a message a person sent is plain text.
                     "payload": {"text": text, **({} if typed else {"finite": True}),
                                 **({"attachments_v1": media} if media else {})},
                     "target_session_id": chat_id,
                     "status": "queued", "outcome": None, "generation": None, "turn": None,
                     "text": text, "typed": typed, "error": None, "reply": None,
                     "release": threading.Event()}
            self.chats[chat_id]["queue"].append(entry)
            return entry

    def type(self, chat_id, text):
        """The person types a message into the chat (Desktop): it queues like any prompt."""
        return self._admit(chat_id, text, typed=True)

    def notify(self, chat_id, text="Background process finished."):
        """Hermes wakes the chat on its own (a background process's completion notice)."""
        return self._admit(chat_id, text, typed=True, principal="automation:agent:main:local")

    def answer(self, chat_id, text):
        """What the chat's running turn replies (Hermes' stored ``final_response``)."""
        with self.lock:
            for entry in self.chats[chat_id]["queue"]:
                if entry["status"] == "started":
                    entry["reply"] = text

    def reply(self, admission_id):
        if self.down:
            raise ChatUnavailable("restarting")
        with self.lock:
            for chat in self.chats.values():
                for e in chat["queue"]:
                    if e["admission_id"] == admission_id and e["status"] == "terminal":
                        return e["reply"]
        return None

    def parent(self, session_id):
        if self.down:
            raise ChatUnavailable("restarting")
        return self.parents.get(session_id)

    def keys(self, session_id):
        with self.lock:
            self._chat(session_id)
            return [session_id, *self.chats[session_id].get("segments", [])]

    def _drain(self, chat_id):
        chat = self.chats[chat_id]
        while not chat["deleted"]:
            with self.lock:
                head = chat["next"] if (chat["next"] or {}).get("status") == "queued" else next(
                    (e for e in chat["queue"] if e["status"] == "queued"), None)
                if chat["hold"] or any(e["status"] == "unknown" for e in chat["queue"]):
                    # ``returned = "waits"``: nothing is claimed before the stop looks. And a
                    # turn Hermes lost track of holds the chat's queue until it is resolved.
                    head = None
                else:
                    chat["next"] = None
                if not any(e["status"] == "started" for e in chat["queue"]):
                    self._boundary(chat)  # a pick made mid-turn resolves before the next claim
                if head is not None:
                    self.ran_on.append((chat_id, *(chat["runtime"][k] for k in DEFAULT)))
                    generation = next(chat["generations"])
                    head.update(status="started", generation=generation, turn=[0, generation])
                    chat["messages"].append(head["text"])
            if head is None:
                time.sleep(0.01)
                continue
            self.turns.append(chat_id)
            self.started.set()
            error = None
            if self.on_turn is not None and not head["release"].is_set():
                error = self.on_turn(chat_id, "\n\n".join(chat["messages"]))
            else:
                head["release"].wait(30)
            with self.lock:
                if head["status"] == "started":
                    head["status"] = "terminal"
                    head["error"] = head["error"] or error
                    head["outcome"] = "failed" if head["error"] else "completed"
                    chat["revision"] += 1  # a settled turn moves the chat's revision
                self._settle_steers(chat, head)

    @staticmethod
    def _token(chat, payload):
        """Hermes' confirm token: bound to the target, the model it replaces and the revision."""
        binding = [payload["model"], payload["provider"], chat["runtime"]["model"],
                   chat["runtime"]["provider"], chat["revision"]]
        return hashlib.sha256(json.dumps(binding).encode()).hexdigest()

    def _guard(self, chat, payload):
        """None when the model may apply, else the token Hermes asks with."""
        if self.configure_answer != "confirm":
            return None
        token = self._token(chat, payload)
        return None if payload.get("confirm") == token else token

    def _commit(self, chat, operation, payload):
        """A committed pick, with what it does to the slot (``_runtime_picks``): a model supersedes
        the waiting model, and the waiting level unless it names none; a level the waiting level."""
        slot = chat["pending"] or {}
        if operation == "model":
            chat["runtime"].update(model=payload["model"], provider=payload["provider"],
                                   **({"reasoning": payload["reasoning"]}
                                      if payload.get("reasoning") else {}))
            level = slot.get("reasoning") if "reasoning" not in payload else None
            chat["pending"] = {"reasoning": level} if level else None
        else:
            chat["runtime"]["reasoning"] = payload["effort"]
            slot = {k: v for k, v in slot.items() if k != "reasoning"}
            if "payload" in slot:
                slot["payload"] = {k: v for k, v in slot["payload"].items() if k != "reasoning"}
            chat["pending"] = slot if "application_id" in slot else None
        chat["revision"] += 1

    def _defer(self, chat, operation, payload):
        """A pick kept for the next boundary (``defer_pick``): the latest wins, and a level kept
        beside a model pick stays unless the model pick names its own."""
        slot = dict(chat["pending"] or {})
        if operation == "model":
            level = slot.get("reasoning") if "reasoning" not in payload else None
            slot = {"payload": dict(payload), "application_id": uuid.uuid4().hex,
                    **({"reasoning": level} if level else {})}
        else:
            slot["reasoning"] = {"payload": dict(payload), "application_id": uuid.uuid4().hex}
            if "payload" in slot:
                slot["payload"] = {k: v for k, v in slot["payload"].items() if k != "reasoning"}
        chat["pending"] = slot

    def _boundary(self, chat):
        """``apply_deferred_pick``: the level first, then the model, which Hermes may refuse
        (dropped) or ask to confirm (kept, asked)."""
        slot = chat["pending"]
        if not slot:
            return
        if "reasoning" in slot:
            self._commit(chat, "reasoning", slot["reasoning"]["payload"])
            slot = chat["pending"]
            if not slot:
                return
        if "awaiting_confirm" in slot and not chat["reask"]:
            return
        chat["reask"] = False
        if self.boundary_answer == "refuse":
            chat["pending"] = None
            return
        token = self._guard(chat, slot["payload"])
        if token is not None:
            chat["pending"] = {**slot, "awaiting_confirm": token}
            return
        self._commit(chat, "model", {k: v for k, v in slot["payload"].items() if k != "confirm"})

    def _settle_steers(self, chat, head):
        """Steers handed to ``head`` settle with it, as Hermes' claim settlement does. Returns
        those it never took, back in the queue."""
        back = []
        for e in chat["queue"]:
            if e["outcome"] == "steering" and e["generation"] == head["generation"]:
                if not e.get("taken", True):
                    e.update(status="queued", outcome=None, generation=None, turn=None)
                    back.append(e)
                else:
                    e["outcome"] = "steered" if head["outcome"] == "completed" else "interrupted"
        return back

    def _chat(self, chat_id):
        if self.down:
            raise ChatUnavailable("restarting")
        chat = self.chats.get(chat_id)
        if self.missing or chat is None or chat["deleted"]:
            raise ChatMissing("not_found")
        return chat

    def prompts(self, session_id, pending_only=False):
        with self.lock:
            rows = [dict(e) for e in self._chat(session_id)["queue"]
                    if not pending_only or e["status"] in chat_module.PENDING]
        for row in rows:
            # Hermes says a person stepped into a turn only in its stored result, once it
            # completed (``user_intervened``, ``Chats.prompts``).
            if not (row["status"] == "terminal" and row.get("outcome") == "completed"):
                row.pop("intervened", None)
        return rows

    def transcript(self, session_id):
        """The chat read's snapshot, without message rows: what waits or runs, the request ids
        a turn took and Hermes did not reject, and the chat's newest segment."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        with self.lock:
            chat = self._chat(session_id)
            queue = [dict(e) for e in chat["queue"]]
        # Compression opens the chat at its newest segment; its admissions stay on the chat.
        return ([], [e for e in queue if chat_module.pending(e)],
                {e["request_id"] for e in queue
                 if chat_module.claimed(e) and e.get("outcome") != "rejected"},
                (chat.get("segments") or [session_id])[-1])

    def _admission(self, admission_id):
        if self.down:
            raise ChatUnavailable("restarting")
        with self.lock:
            for chat in self.chats.values():
                for e in chat["queue"]:
                    if e["admission_id"] == admission_id:
                        return e["status"], e["error"] if e["status"] == "terminal" else None
        return "gone", None

    def steer_in_desktop(self, entry, taken=True):
        """The person steers a queued message into the running turn (Desktop's Steer)."""
        with self.lock:
            chat = self.chats[entry["target_session_id"]]
            head = next(e for e in chat["queue"] if e["status"] == "started")
            assert entry["status"] == "queued"
            entry.update(status="terminal", outcome="steering", generation=head["generation"],
                         turn=list(head["turn"]), taken=taken)
            if taken:
                chat["messages"].append(entry["text"])

    def next_up(self, entry):
        """The queue runs ``entry`` next, whatever its ``seq``."""
        with self.lock:
            self.chats[entry["target_session_id"]]["next"] = entry

    def interrupt(self, chat_id):
        """The person stops the running turn in Desktop."""
        with self.lock:
            for entry in self.chats[chat_id]["queue"]:
                if entry["status"] == "started":
                    entry.update(status="terminal", outcome="interrupted")
                    entry["release"].set()
                    self._settle_steers(self.chats[chat_id], entry)

    def take_back(self, entry):
        """The person removes a queued message from the chat (Desktop, ``/queue rm``)."""
        with self.lock:
            assert entry["status"] == "queued"
            entry.update(status="terminal", outcome="cancelled")

    # -- Messages from the task popup (``Chats.say``, ``withdraw``, ``find``, ``lineage``) --

    def lineage(self, session_id):
        return set(self.keys(session_id))

    def find(self, session_id, *, request=None, admission=None):
        with self.lock:
            entry = next((e for e in self._chat(session_id)["queue"]
                          if (request is not None and e["request_id"] == request)
                          or (admission is not None and e["admission_id"] == admission)), None)
            return dict(entry) if entry else None

    def say(self, session_id, text, request, *, segment=None, ready=None, deadline=None,
            attachments=(), refs=None):
        self.said.append((session_id, text, request, segment))
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        with self.lock:
            self._chat(session_id)
            attached = self.resumes.get(session_id, session_id)
        if segment is not None and attached != segment:
            raise chat_module.Moved(f"Hermes attached {attached} instead of {segment}.")
        if attached not in self.lineage(session_id):
            raise chat_module.Moved(f"Hermes attached {attached}, which is not this chat.")
        pictures = [self._stage("image", session_id, item)
                    for item in attachments if item["kind"] == "image"]
        if refs is None:
            refs = [self._stage("file", session_id, item)
                    for item in attachments if item["kind"] == "file"]
        if ready is not None:
            ready({"request": request, "epoch": self.epoch, "segment": attached,
                   **({"refs": refs} if refs else {})})
        if self.submit == "too_late":
            raise chat_module.TooLate("No time was left to send it.")
        if self.submit == "refuse":
            raise ChatUnavailable("queue_full")
        text = chat_module.composed(text, refs, bool(pictures))
        # Hermes commits a picture by its bytes: the same bytes staged again are the same media.
        media = {"media": [{"path": f"/native/{sha}.{ext}", "size": 1} for sha, ext in pictures]} \
            if pictures else None
        self.submitted.append({"session": session_id, "request": request, "text": text,
                               "pictures": [sha for sha, _ in pictures], "refs": list(refs)})
        with self.lock:
            same = next((e for e in self.chats[session_id]["queue"]
                         if e["request_id"] == request), None)
        if same is not None:  # Hermes keeps one admission per request id
            if same["text"] != text or same["payload"].get("attachments_v1") != media:
                raise ChatUnavailable("admission_conflict")
            return same["admission_id"]
        if self.submit in ("lost", "late", "never"):
            if self.submit == "lost":
                self._admit(session_id, text, request, True, media=media)
            elif self.submit == "late":
                self._late.append((session_id, text, request, True))
            return None  # it went out without an answer
        return self._admit(session_id, text, request, True, media=media)["admission_id"]

    def _stage(self, kind, session_id, item):
        """Hermes staging a file (``file.attach``: a reference under the profile's attachments,
        renamed when the name is taken) or a picture (``image.attach_bytes``) from its bytes."""
        self.staged.append((kind, session_id, item["name"]))
        if self.stage_answer != "ok":
            raise chat_module.NotAttached(self.stage_answer)
        raw = base64.b64decode(item["data"].partition(",")[2])
        if kind == "image":
            return hashlib.sha256(raw).hexdigest()[:12], item["filename"].rpartition(".")[2]
        stem, dot, ext = item["name"].rpartition(".")
        stem, ext = (stem, dot + ext) if dot else (item["name"], "")
        name, n = item["name"], 1
        while name in self.attachment_names:
            n += 1
            name = f"{stem}-{n}{ext}"
        self.attachment_names.add(name)
        return f"@file:attachments/{name}"

    def withdraw(self, session_id, admission_id, deadline=None):
        self.withdrew.append(admission_id)
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        if self.cancel == "lost":
            raise chat_module.NoReply("Hermes stopped answering (prompt.cancel)")
        with self.lock:
            entry = next(e for e in self.chats[session_id]["queue"]
                         if e["admission_id"] == admission_id)
            if entry["status"] == "queued":
                entry.update(status="terminal", outcome="cancelled")
            elif entry["status"] == "started":  # Hermes' cancel interrupts a claimed prompt
                entry.update(status="terminal", outcome="interrupted")
            entry["release"].set()

    def replace(self, session_id, admission_id, text, request, *, ready=None, deadline=None):
        """``prompt.replace_queued`` as Hermes answers it (``gateway/session_queued_controls.py``):
        the old admission cancelled and the edit admitted at the tail in one write, and an exact
        retry answered with the same new admission."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        if self.on_attach is not None:
            self.on_attach()  # what happens in the chat while the call attaches
        if ready is not None:
            ready({"request": request, "epoch": self.epoch, "segment": session_id})
        if self.replace_answer == "too_late":
            raise chat_module.TooLate("No time was left to send it.")
        self.replaced.append((admission_id, text, request))
        if self.replace_answer == "full":
            raise ChatUnavailable("queue_full")
        if self.replace_answer == "old":
            raise ChatUnavailable("unknown method: prompt.replace_queued — not available on "
                                  "this Hermes backend")
        with self.lock:
            chat = self._chat(session_id)
            entry = next((e for e in chat["queue"] if e["admission_id"] == admission_id), None)
            if entry is None:
                raise ChatMissing("not_found")
            made = next((e for e in chat["queue"] if e["request_id"] == request), None)
            if made is None:
                if entry["status"] != "queued":
                    raise ChatUnavailable("admission_started")
                if set(entry["payload"]) - {"text"}:
                    raise ChatUnavailable("unsupported_control")
                if self.replace_answer == "never":
                    raise chat_module.NoReply("Hermes stopped answering (prompt.replace_queued)")
                entry.update(status="terminal", outcome="cancelled")
                entry["release"].set()
                made = self._admit(session_id, text, request, True)
            elif (entry["status"], entry["outcome"]) != ("terminal", "cancelled"):
                raise ChatUnavailable("admission_conflict")
        if self.replace_answer == "lost":
            raise chat_module.NoReply("Hermes stopped answering (prompt.replace_queued)")
        return made["admission_id"]

    def steer(self, session_id, admission_id, deadline=None, still=None):
        """``prompt.steer_queued`` as Hermes answers it (``gateway/session_queued_controls.py``)."""
        if self.on_attach is not None:
            self.on_attach()  # what happens in the chat while the call attaches
        if self.asking and not self.down:
            raise chat_module.Waiting("The turn waits on an answer from the person.")
        if still is not None and not self.down:
            if not still():
                raise chat_module.TurnChanged("The turn this steer was for is no longer running.")
            if self.on_live_read is not None:
                self.on_live_read()  # what happens in the chat during Hermes' live read
            if self.asking:  # Hermes' live read, once more after the last look
                raise chat_module.Waiting("The turn waits on an answer from the person.")
            if not still():  # that read takes time too: the turn, looked at once more
                raise chat_module.TurnChanged("The turn this steer was for is no longer running.")
        self.steers.append(admission_id)
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        named = any(refusal in self.steer_answer for refusal in chat_module.STEER_REFUSED)
        if self.steer_answer == "unheard" or not (
                named or self.steer_commits or self.steer_answer in ("ok", "lost")):
            raise chat_module.NoReply("Hermes stopped answering (prompt.steer_queued)")
        if named:
            raise ChatUnavailable(self.steer_answer)
        with self.lock:
            chat = self._chat(session_id)
            entry = next((e for e in chat["queue"] if e["admission_id"] == admission_id), None)
            if entry is None:
                raise ChatMissing("not_found")
            replay = entry["status"] == "terminal" and entry["outcome"] in ("steering", "steered")
            if not replay:  # an exact retry replays the committed transfer
                if entry["status"] != "queued":
                    raise ChatUnavailable("admission_started")
                if set(entry["payload"]) - {"text"}:
                    raise ChatUnavailable("unsupported_control")
                if not any(e["status"] == "started" for e in chat["queue"]):
                    raise ChatUnavailable("session_idle")
                self.steer_in_desktop(entry, taken=self.steer_taken)
        if self.steer_answer != "ok":
            raise chat_module.NoReply("Hermes stopped answering (prompt.steer_queued)")

    def settings(self, session_id, deadline=None):
        """``session.info`` and the deferred slot: a read that never opens the chat."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        with self.lock:
            chat = self._chat(session_id)
            tier = chat.get("tier")
            return {**chat["runtime"], "wire": None,
                    "fast": tier in ("priority", "ultrafast")
                    and chat["runtime"]["model"] in self.fast_models, "tier": tier,
                    "pending": chat_module.waiting_pick(chat["pending"])}

    def complete(self, session_id, word, *, listable, deadline=None):
        """``session.info``'s folder, then ``complete.path`` when ``listable`` allows it: names
        only, rooted in the chat's folder; never opens the chat."""
        with self.lock:
            self._chat(session_id)
            folder = self.folders.get(session_id)
            if not listable(folder):
                return folder, []
            self.completed.append((session_id, word))
            return folder, [dict(item) if isinstance(item, dict) else item
                            for item in self.completions.get(word, [])]

    def _attach(self, session_id):
        """``session.resume``: it opens the chat, so a pick asked about at a boundary is asked
        again (``reask_on_attach``). Whether a turn runs."""
        with self.lock:
            chat = self._chat(session_id)
            if "awaiting_confirm" in (chat["pending"] or {}):
                chat["reask"] = True
            return any(e["status"] == "started" for e in chat["queue"])

    def configure(self, session_id, *, model=None, provider=None, reasoning=None, confirm=None,
                  deadline=None, still=None):
        """``session.mutate`` as Hermes answers a pick (``gateway/session_mutations.py``,
        ``gateway/session_deferred_pick.py``)."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        running = self._attach(session_id)
        if self.on_attach is not None:
            self.on_attach()  # what happens in the chat while the call attaches
        if still is not None:
            still()
        if model is not None:
            operation = "model"
            payload = {"model": model, "provider": provider,
                       **({"reasoning": reasoning} if reasoning else {})}
        else:
            operation, payload = "reasoning", {"effort": reasoning}
        confirm = confirm if operation == "model" and confirm else None
        self.configured.append((session_id, operation, payload, confirm))
        if self.configure_answer == "refuse":
            raise chat_module.Declined("model switch failed")
        answer = {"deferred": False, "confirm_required": False, "confirm_message": "",
                  "confirm_token": ""}
        sent = {**payload, **({"confirm": confirm} if confirm else {})}
        with self.lock:
            chat = self._chat(session_id)
            if running:
                self._defer(chat, operation, sent)  # Hermes keeps it for the next turn
                answer["deferred"] = True
            else:
                token = self._guard(chat, sent) if operation == "model" else None
                if token is not None:
                    return {**answer, "confirm_required": True, "confirm_token": token,
                            "confirm_message": f"{model} costs more. Switch anyway?"}
                self._commit(chat, operation, payload)
        if self.configure_answer == "lost":
            raise chat_module.NoReply("Hermes stopped answering (session.mutate)")
        return answer

    def command(self, session_id, plan, deadline=None, fence=None, ready=None):
        """``Chats.command``: the command list for the chat's newest segment, never attached,
        then the call the plan asks for there; a rename under ``fence`` (made from the chat's
        revision when None), handed to ``ready`` before it goes out."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        tip = self.keys(session_id)[-1]
        self.catalogs.append(tip)
        catalog = copy.deepcopy(self.catalog)
        step = plan(catalog)
        if step is None:
            return catalog, None
        method, params = step
        assert method in chat_module.COMMAND_METHODS, method
        sent, target = dict(params), tip
        if method == "session.mutate":
            assert params["operation"] == chat_module.RENAME, params
            if fence is None:
                with self.lock:
                    fence = {"request": uuid.uuid4().hex,
                             "revision": self._chat(session_id)["revision"], "session": tip}
            if ready is not None:
                ready(fence)
            sent.update(request_id=fence["request"], expected_revision=fence["revision"])
            target = fence["session"]
        self.commanded.append((target, method, sent))
        answer = self.command_answers.get(method, getattr(self, "_" + method.replace(".", "_")))
        if isinstance(answer, ChatMissing | chat_module.NoReply | chat_module.TooLate):
            raise answer
        if isinstance(answer, ChatUnavailable):
            raise chat_module.Declined(str(answer))  # Hermes' error answer to the call
        if isinstance(answer, Exception):
            raise answer
        return catalog, answer(session_id, sent) if callable(answer) else answer

    def _slash_exec(self, session_id, params):
        return {"output": f"{params['command']} for {self.keys(session_id)[-1]}"}

    def _session_mutate(self, session_id, params):
        """As Hermes: the receipt of a request it took before, else the rename fenced on the
        chat's revision."""
        assert params["operation"] == chat_module.RENAME, params
        title = params["payload"]["title"]
        asked = (params["operation"], title, params["expected_revision"])
        with self.lock:
            chat = self._chat(session_id)
            if params["request_id"] in self.receipts:
                before, answer = self.receipts[params["request_id"]]
                if before != asked:
                    raise chat_module.Declined("idempotency_conflict")
                return answer
            if params["expected_revision"] != chat["revision"]:
                raise chat_module.Declined(
                    f"revision_conflict: expected {params['expected_revision']}, "
                    f"at {chat['revision']}")
            holder = next((other for other, held in self.chats.items() if other != session_id
                           and not held["deleted"] and held["title"] == title), None)
            if holder is not None:
                raise chat_module.Declined(f"Title '{title}' is already in use by session {holder}")
            chat["title"] = title
            chat["revision"] += 1
            answer = {"session_id": session_id, "operation": "rename",
                      "revision": chat["revision"], "title": title}
            self.receipts[params["request_id"]] = (asked, answer)
            self.renamed.append(title)
            return answer

    def redirect(self, segment, generation, text, deadline=None, still=None):
        """``session.redirect`` as Hermes answers it (``gateway/session_busy_controls.py``)."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        self._attach(segment)
        if self.on_attach is not None:
            self.on_attach()  # what happens in the chat while the call attaches
        if self.asking:
            raise chat_module.Waiting("The turn waits on an answer from the person.")
        if still is not None:
            if not still():
                raise chat_module.TurnChanged("The turn these words were for is no longer running.")
            if self.asking:  # Hermes' live read, once more after the last look
                raise chat_module.Waiting("The turn waits on an answer from the person.")
        self.redirects.append((segment, generation, text))
        if self.redirect_answer == "unheard":
            raise chat_module.NoReply("Hermes stopped answering (session.redirect)")
        if any(refusal in self.redirect_answer for refusal in chat_module.REDIRECT_REFUSED):
            raise ChatUnavailable(self.redirect_answer)
        with self.lock:
            chat = self._chat(segment)
            head = next((e for e in chat["queue"] if e["status"] == "started"
                         and e["target_session_id"] == segment), None)
            if head is None or head["generation"] != generation:
                raise ChatUnavailable("stale_generation")
            if self.redirect_answer == "rejected":
                return False
            head["intervened"] = True
            chat["messages"].append(text)
        if self.redirect_answer == "lost":
            raise chat_module.NoReply("Hermes stopped answering (session.redirect)")
        if self.redirect_answer == "ambiguous":
            raise chat_module.NoReply("Hermes could not say whether it redirected: rejected")
        return True

    def blocked(self, segment, deadline=None):
        """``session.active_list``: whether the turn running in ``segment`` waits on the
        person."""
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        with self.lock:
            chat = self._chat(segment)
            return self.asking and any(
                e["status"] == "started" and e["target_session_id"] == segment
                for e in chat["queue"])

    def speed(self, session_id, tier, deadline=None, still=None):
        """``config.set`` key ``fast`` on the session, as Hermes answers it
        (``gateway/session_tui_config.py``: ``_set_fast``)."""
        if tier not in chat_module.SPEEDS:
            raise ValueError(tier)
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        self._attach(session_id)
        if self.on_attach is not None:
            self.on_attach()
        if still is not None:
            still()
        self.speeds.append((session_id, "fast", tier))
        with self.lock:
            chat = self._chat(session_id)
            if tier != "normal" and chat["runtime"]["model"] not in self.fast_models:
                raise chat_module.Declined("fast_unavailable")
            chat["tier"] = None if tier == "normal" else (
                "priority" if tier == "fast" else "ultrafast")
        if self.speed_answer == "lost":
            raise chat_module.NoReply("Hermes stopped answering (config.set)")

    def _find(self, session_id, request):
        with self.lock:
            return next((e["admission_id"] for e in self._chat(session_id)["queue"]
                         if e["request_id"] == request), None)

    def _epoch(self):
        if self.down:
            raise ChatUnavailable("restarting")
        return self.epoch

    def restart(self):
        """Hermes restarts: the owner generation moves on, and the running turn ends."""
        self.epoch += 1
        self._late.clear()  # an old owner can never commit any more

    def exists(self, chat_id):
        return not self.missing and chat_id in self.chats and not self.chats[chat_id]["deleted"]

    def clear(self, session_id, deadline=None, withdrawn=None, spare=None, seen=None):
        if self.on_clear is not None:
            between, self.on_clear = self.on_clear, None
            between()
        if self.down:
            return [chat_module.Unsent("Hermes did not answer.")]  # no stop call reached it
        back = []
        with self.lock:
            chat = self.chats.get(session_id)
            if chat is None or chat["deleted"]:
                return []
            chat["hold"] = False
            if seen is not None:  # what ``busy`` shows the real round: a steer in transfer too
                seen.extend(dict(e) for e in chat["queue"]
                            if _pending(e) and not (spare and spare(e)))
            hit = [e for e in chat["queue"] if e["status"] in chat_module.PENDING
                   and not (spare and spare(e))]
            for entry in sorted(hit, key=lambda e: e["status"] != "queued"):
                if entry["status"] == "queued" and withdrawn is not None:
                    withdrawn.append(dict(entry))
                # Like Hermes: a queued prompt is withdrawn, a running one interrupted.
                entry.update(status="terminal", error="Operation interrupted",
                             outcome="cancelled" if entry["status"] == "queued" else "interrupted")
                entry["release"].set()
                if entry["outcome"] == "interrupted":
                    back += self._settle_steers(chat, entry)
            if hit:
                self.cancelled.append(session_id)
            self.stops.append(session_id)
            if back and self.returned == "waits":
                chat["hold"] = True  # until the stop's next round
            elif back and self.returned == "runs":
                back[0]["release"].set()  # its turn ends as soon as it starts
        if back and self.returned != "waits":
            # Hermes' drain claims the first one put back before the stop looks again.
            done = ("terminal",) if self.returned == "runs" else ("started", "terminal")
            deadline = time.monotonic() + 5
            while back[0]["status"] not in done and time.monotonic() < deadline:
                time.sleep(0.005)
        return []

    # -- Test helpers ---------------------------------------------------------------------

    def compress(self, chat_id, segment):
        """Hermes compressed the chat: its turns now run under ``segment``, which continues it."""
        self.chats[chat_id].setdefault("segments", []).append(segment)
        self.parents[segment] = chat_id

    def rename(self, chat_id, title):
        """The person renames the chat in Desktop: its revision moves."""
        with self.lock:
            self.chats[chat_id]["title"] = title
            self.chats[chat_id]["revision"] += 1

    def branch(self, chat_id):
        """``/branch`` (or ``/new``) in the chat: another conversation, with its own session."""
        new = self.create(self.chats[chat_id]["title"])
        self.parents[new] = chat_id
        return new

    def lose(self, chat_id):
        """Hermes restarted while a turn ran in the chat and recovered it as ``unknown``: it no
        longer knows what became of it. That row holds the chat's queue (nothing behind it is
        claimed) until a stop resolves it (``prompt.resolve_unknown``, here ``clear``). Returns
        whether a turn ran."""
        with self.lock:
            self.epoch += 1
            self._late.clear()  # an old owner can never commit any more
            head = next((e for e in self.chats[chat_id]["queue"] if e["status"] == "started"),
                        None)
            if head is not None:
                head["status"] = "unknown"
                head["release"].set()
            return head is not None

    def delete(self, chat_id):
        """The person deleted the chat in Hermes."""
        self.chats[chat_id]["deleted"] = True

    def entries(self, chat_id, *, typed=None):
        return [e for e in self.chats[chat_id]["queue"]
                if typed is None or e["typed"] == typed]

    def statuses(self, chat_id, *, typed=None):
        return [e["status"] + ("/" + e["outcome"] if e["outcome"] else "")
                for e in self.entries(chat_id, typed=typed)]

    def finish(self, chat_id, error=None):
        """End the chat's running prompt (with ``error``, as if it failed)."""
        with self.lock:
            for entry in self.chats[chat_id]["queue"]:
                if entry["status"] == "started":
                    entry["error"] = error
                    entry["release"].set()

    def last(self, chat_id):
        return self.chats[chat_id]["messages"][-1]

    def release_all(self):
        for chat in self.chats.values():
            chat["deleted"] = True
            for entry in chat["queue"]:
                entry["release"].set()


class FakeCron:
    """Scheduled jobs left from before chats."""

    def __init__(self, jobs=None):
        self.store = dict(jobs or {})
        self.cancels, self.removed = [], []
        self.live = set()  # jobs Hermes' scheduler still runs (its live-execution lookup)
        self.fail_remove = False

    def cancel(self, job_id, reason):
        self.cancels.append((job_id, reason))
        if job_id in self.store:
            self.store[job_id]["last_status"] = "cancelled"
        self.live.discard(job_id)

    def running(self, job_id):
        return job_id in self.live

    def remove(self, job_id):
        from reminders_kanban.execution.runner import CronUnavailable

        if self.fail_remove:
            raise CronUnavailable("cron store is locked")
        self.removed.append(job_id)
        self.store.pop(job_id, None)

    def jobs(self):
        return {k: dict(v) for k, v in self.store.items()}


def handback(home, chat_id, chats, *, summary=None, question=None, choices=None):
    """What the agent's tool call does inside chat ``chat_id``; returns the tool's answer."""
    from reminders_kanban.execution import tools

    name, args = ((tools.FINISH, {"summary": summary}) if question is None
                  else (tools.ASK, {"question": question}))
    if choices is not None:
        args["choices"] = choices
    return json.loads(tools.handle(name, args, home=home, conversation_id=chat_id,
                                   session_id=chat_id, chats=chats))
