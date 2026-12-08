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
``steer(entry)`` hands a queued prompt to the running turn (Desktop's Steer): it turns terminal
``steering`` with that turn's generation, and settles with it (``steered``, ``interrupted``, or
back to ``queued`` with no generation if the turn never took it: ``steer(..., taken=False)``).
``next_up(entry)`` makes the queue run that prompt next, out of ``seq`` order. ``interrupt`` stops
the running turn the way Desktop's Stop does. A stop (``clear``) records its ``process.stop`` in
``stops``.

``submit`` decides what ``prompt.submit`` does: ``ok`` (committed, answered), ``refuse`` (an
error answer), ``lost`` (no answer; committed at once), ``late`` (no answer; committed only when
the test calls ``commit_late``), ``never`` (no answer, never committed).
"""

import itertools
import json
import threading
import time

from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution.chat import ChatMissing, ChatUnavailable, Turn


def _pending(entry):
    """Like ``chat.pending``: may still run (a steer in transfer settles with its turn)."""
    return entry["status"] in chat_module.PENDING or entry.get("outcome") == "steering"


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
        self.parents = {}  # session id -> the session it continues (compression) or branched from

    # -- Hermes' surfaces -----------------------------------------------------------------

    def approval_gap(self):
        if self.down:
            raise ChatUnavailable("Hermes did not answer.")
        return self.gap

    def create(self, title):
        chat_id = f"local-chat{next(self._ids)}"
        self.chats[chat_id] = {"title": title, "messages": [], "queue": [], "deleted": False,
                               "generations": itertools.count(1), "next": None}
        threading.Thread(target=self._drain, args=(chat_id,), daemon=True).start()
        return chat_id

    def begin(self, text, *, title=None, session_id=None, request=None, ready=None,
              launch=None, creation=None):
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
        elif self.fail_resume:
            raise ChatUnavailable("Hermes did not answer.")
        self.begun.append(session_id)
        if self.on_begin is not None:
            self.on_begin(session_id)
        turn = Turn(self, session_id, request, self.epoch)
        if ready is not None:
            ready(session_id, turn.submit)
        if self.submit == "refuse":
            raise ChatUnavailable("queue_full")
        if self.submit in ("lost", "late", "never"):
            if self.submit == "lost":
                self._admit(session_id, text, request)
            elif self.submit == "late":
                self._late.append((session_id, text, request))
            return turn
        turn.admission = self._admit(session_id, text, request)["admission_id"]
        return turn

    def commit_late(self):
        """The gateway finally commits the prompts whose submit got no answer."""
        for args in self._late:
            self._admit(*args)
        self._late.clear()

    def _admit(self, chat_id, text, request=None, typed=False, principal="uid:501"):
        with self.lock:
            seq = next(self._ids)
            entry = {"admission_id": f"adm-{seq}", "seq": seq,
                     "request_id": request or f"desktop-{seq}", "principal_id": principal,
                     "payload": {"text": text}, "target_session_id": chat_id,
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
                chat["next"] = None
                if head is not None:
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
                self._settle_steers(chat, head)

    def _settle_steers(self, chat, head):
        """Steers handed to ``head`` settle with it, as Hermes' claim settlement does."""
        for e in chat["queue"]:
            if e["outcome"] == "steering" and e["generation"] == head["generation"]:
                if not e.get("taken", True):
                    e.update(status="queued", outcome=None, generation=None, turn=None)
                else:
                    e["outcome"] = "steered" if head["outcome"] == "completed" else "interrupted"

    def _chat(self, chat_id):
        if self.down:
            raise ChatUnavailable("restarting")
        chat = self.chats.get(chat_id)
        if self.missing or chat is None or chat["deleted"]:
            raise ChatMissing("not_found")
        return chat

    def prompts(self, session_id, pending_only=False):
        with self.lock:
            return [dict(e) for e in self._chat(session_id)["queue"]
                    if not pending_only or e["status"] in chat_module.PENDING]

    def _admission(self, admission_id):
        if self.down:
            raise ChatUnavailable("restarting")
        with self.lock:
            for chat in self.chats.values():
                for e in chat["queue"]:
                    if e["admission_id"] == admission_id:
                        return e["status"], e["error"] if e["status"] == "terminal" else None
        return "gone", None

    def steer(self, entry, taken=True):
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

    def withdraw(self, entry):
        """The person removes a queued message from the chat (Desktop, ``/queue rm``)."""
        with self.lock:
            assert entry["status"] == "queued"
            entry.update(status="terminal", outcome="cancelled")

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

    def clear(self, session_id, deadline=None, withdrawn=None, spare=None):
        if self.down:
            return [chat_module.Unsent("Hermes did not answer.")]  # no stop call reached it
        with self.lock:
            chat = self.chats.get(session_id)
            if chat is None or chat["deleted"]:
                return []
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
                    self._settle_steers(chat, entry)
            if hit:
                self.cancelled.append(session_id)
            self.stops.append(session_id)
            return []

    # -- Test helpers ---------------------------------------------------------------------

    def compress(self, chat_id, segment):
        """Hermes compressed the chat: its turns now run under ``segment``, which continues it."""
        self.chats[chat_id].setdefault("segments", []).append(segment)
        self.parents[segment] = chat_id

    def branch(self, chat_id):
        """``/branch`` (or ``/new``) in the chat: another conversation, with its own session."""
        new = self.create(self.chats[chat_id]["title"])
        self.parents[new] = chat_id
        return new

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
