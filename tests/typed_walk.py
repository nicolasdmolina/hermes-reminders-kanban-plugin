"""A walk over everything that can happen to the messages a person sends from a task's popup,
checked after every step (composer parity, ticket 05).

``Walk`` drives one task through the real backend against the stand-in for Hermes
(``fake_chat``), one operation a step: the popup (send, the same key again, edit, remove,
steer), Hermes (its answer to the next first prompt or message, a late commit, a restart, an
outage, a deleted chat, a turn that hands back, asks, fails or ends, a turn Hermes lost track
of, a message typed in Desktop, a message landing as a stop begins), the board (an admission
pass) and the person's decisions (pause, stop, resume, accept, ask for changes, retry the
result, a reply on the card, a check-off in Reminders and taking it back).

Every message carries a word of its own (``[m3]``, ``[m3.1]`` once edited), so what Hermes got
is read from its inbox: the text of every prompt in every chat. After every step the walk holds
the backend to four rules, judged from that inbox, never from the board's records:

1. A popup message reaches Hermes only as a message of its own, in a chat the task has, and
   never inside a board prompt. A reply on the card reaches it only inside a board prompt.
2. A send refused ``not_yet`` or ``closed`` on its first try leaves nothing: no reply on the
   task, nothing in Hermes, nothing on its way there. A task with no chat takes no message
   (typing before Hermes starts is #254). And the popup puts nothing in Hermes while the
   attempt's first prompt has not shown up there, so the task's own words come first.
3. Each popup request is one entry in Hermes at most, in every chat together, and one message
   is one live entry at most however often it was edited.
4. Nothing from the popup lands while a decision stands: a pause or stop once asked for, an
   accepted result, a recognized check-off.

And of a stop the board calls verified: nothing of the board's or the popup's that was not over
at the press ran in Hermes after it.

A step list replays (``run``), and a seed makes one (``wander``). A broken rule raises
``Broken`` with the seed and every step so far.
"""

import json
import random
import re
import time

from reminders_kanban.api import task_chat
from reminders_kanban.execution import (
    AcceptRefused,
    OperationConflict,
    ResultChanged,
    TaskControl,
    UnsupportedControl,
    board,
    tools,
    typed,
)
from reminders_kanban.execution import chat as chat_module
from reminders_kanban.execution import runner as runner_module
from reminders_kanban.execution.admission import Admission
from reminders_kanban.links import Links
from reminders_kanban.runtime import board_for

REFUSALS = (typed.Refused, UnsupportedControl, AcceptRefused, ResultChanged, OperationConflict)
# What Hermes does with the next first prompt (``no-chat``: it cannot create or continue the
# chat), and with the next popup message.
FIRST = ("refuse", "lost", "late", "never", "no-chat")
ANSWER = ("refuse", "lost", "late", "never", "too_late")
WORD = re.compile(r"\[[mcd]\d+(?:\.\d+)?\]")
# A definite refusal of a message the board never tried before: nothing of it is anywhere.
NOTHING = ("not_yet", "closed")


class Broken(AssertionError):
    """A rule did not hold."""


class Walk:
    def __init__(self, world, monkeypatch, *, seed=None):
        monkeypatch.setattr(chat_module, "STOP_LIMIT", 0.4)
        monkeypatch.setattr(runner_module, "POLL", 0.002)
        self.world, self.chats, self.seed = world, world.chats, seed
        self.admission = Admission(world.home, chats=world.chats)
        self.steps, self.problems = [], []
        self.units, self.words = [], {}  # every message the walk made; word -> its message
        self.count = 0
        self.first, self.answer = [], []  # Hermes' next answers, in turn
        self.landing = False  # a message lands as the next stop begins
        self.checked = False  # the reminder is checked off in Reminders
        self.shut = None  # the decision that stands, by the walk's own account
        # The attempt whose first prompt went out and Hermes has not shown: (how, its run).
        self.limbo = None
        self.pressed = None  # what was over in Hermes when a stop was last asked for
        self.own = set()  # every chat the task has had
        self.seen, self.landed = set(), set()  # prompts seen; Desktop ones that landed so
        self.task = world.control.create("walk", "title", "Paint it", assignee="default")
        self.admission.ready(self.task)
        self.link = Links(world.home).bind("r", "o-walk", board_for(world.home), self.task,
                                           "default")

    # -- What the walk knows --------------------------------------------------------------

    def _new(self, kind, key=None):
        """A message of the walk's: ``popup`` (m), a reply on the ``card`` (c), or one typed
        in ``desktop`` (d)."""
        self.count += 1
        unit = {"kind": kind, "name": {"popup": "m", "card": "c", "desktop": "d"}[kind]
                + str(self.count), "keys": [key] if key else [], "texts": [], "gone": False,
                "tried": False}
        self.units.append(unit)
        return unit

    def _wording(self, unit):
        """The next wording for ``unit``: taken (``_took``) only if the backend takes it."""
        word = f"[{unit['name']}{'.' + str(len(unit['texts'])) if unit['texts'] else ''}]"
        self.words[word] = unit
        return f"Use {word}"

    def _took(self, unit, text):
        """The backend took ``text`` as the unit's wording: the one before it is no more."""
        unit["texts"].append(text)

    def _entries(self):
        """Hermes' inbox: every prompt in every chat, in the order it got them."""
        with self.chats.lock:
            found = [dict(e, chat=chat_id) for chat_id, chat in self.chats.chats.items()
                     for e in chat["queue"]]
        return sorted(found, key=lambda e: e["seq"])

    def _state(self):
        return self.world.control.observe(self.task)["state"]

    def _limbo(self):
        """Whether the attempt whose first prompt Hermes has not shown is still the open one."""
        task = board.get_task(self.world.conn, self.task)
        return self.limbo is not None and task.status == "running" \
            and task.current_run_id == self.limbo[1]

    def _chat(self):
        """The task's chat while Hermes still has it, else None."""
        chat_id = board.get_task(self.world.conn, self.task).session_id
        chat = self.chats.chats.get(chat_id) if chat_id else None
        return chat_id if chat is not None and not chat["deleted"] else None

    def _control(self, conn):
        return TaskControl(conn, self.admission.kb)

    def _read(self):
        """The popup's own read of the task's chat."""
        return task_chat.read_chat(self.world.home, *self.link, chats=self.chats)

    def _rows(self):
        """Every row the popup lists: the person's messages in Hermes' queue."""
        return (self._read().get("chat") or {}).get("queue") or []

    def _of(self, row):
        """The walk's message behind a row, or None for one it never made."""
        found = WORD.search(row.get("text") or "")
        return self.words.get(found.group()) if found else None

    # -- The popup --------------------------------------------------------------------------

    def say(self):
        unit = self._new("popup", f"walk-{self.count + 1:04d}")
        unit["text"] = self._wording(unit)
        return self._send(unit)

    def _send(self, unit):
        mode = self.answer.pop(0) if self.answer else "ok"
        key, self.chats.submit = unit["keys"][0], mode
        first, chat_id = not unit["tried"], self._chat()
        try:
            row = typed.send(self.admission, self.task, key=key, text=unit["text"])
        except typed.Refused as refusal:
            if refusal.reason in NOTHING and first:
                self._nothing(unit, refusal.reason)
            elif refusal.reason not in NOTHING:
                unit["tried"] = True  # it may have gone out
            raise
        finally:
            self.chats.submit = "ok"
        unit["tried"] = True
        if not unit["texts"]:
            self._took(unit, unit["text"])
        if first and chat_id is None:
            self.problems.append(f"rule 2: {unit['text']} was taken for a task with no chat")
        return row

    def _nothing(self, unit, reason):
        """Rule 2: a message refused outright is nowhere."""
        key, request = unit["keys"][0], typed.PREFIX + unit["keys"][0]
        comments = [c for c in board.list_comments(self.world.conn, self.task)
                    if key in c.author or unit["text"] in c.body]
        landed = [e for e in self._entries() if e["request_id"] == request]
        coming = [late for late in self.chats._late if late[2] == request]
        if comments or landed or coming:
            self.problems.append(
                f"rule 2: {key} was refused ({reason}) and left {len(comments)} replies, "
                f"{len(landed)} prompts in Hermes and {len(coming)} on their way")

    def replay(self, which=0):
        """The same key again, as a popup that got no answer sends it, or a second popup."""
        mine = [u for u in self.units if u["kind"] == "popup" and not u["gone"]]
        if not mine:
            return "nothing"
        return self._send(mine[which % len(mine)])

    def _pick(self, control, which):
        rows = [row for row in self._rows() if control in row["can"]]
        return rows[which % len(rows)] if rows else None

    def edit(self, which=0):
        row = self._pick("edit", which)
        if row is None:
            return "nothing"
        unit = self._of(row) or self._new("desktop")
        if not unit["texts"]:
            unit["texts"].append(row["text"])
        key, text = f"edit-{len(self.steps):04d}", self._wording(unit)
        answer = typed.edit(self.admission, self.task, row["id"], key=key, text=text)
        self._took(unit, text)
        unit["keys"].append(key)
        return answer

    def remove(self, which=0):
        row = self._pick("remove", which)
        if row is None:
            return "nothing"
        unit = self._of(row)
        typed.withdraw(self.admission, self.task, row["id"])
        if unit is not None and unit["texts"]:
            unit["gone"] = True
        return "removed"

    def steer(self, which=0):
        row = self._pick("steer", which)
        if row is None:
            return "nothing"
        typed.steer(self.admission, self.task, row["id"], key=f"press-{len(self.steps):04d}",
                    turn=row["turn"])
        return "steered"

    # -- Hermes ---------------------------------------------------------------------------

    def hermes(self, what, mode):
        (self.first if what == "first" else self.answer).append(mode)

    def late(self):
        self.chats.commit_late()
        self.limbo = None if self.limbo and self.limbo[0] == "late" else self.limbo

    def restart(self):
        self.chats.restart()
        self._never()

    def _never(self):
        """Hermes restarted: what it had not committed, it never will."""
        self.limbo = ("never", self.limbo[1]) if self.limbo else None

    def down(self):
        self.chats.down = True

    def up(self):
        self.chats.down = False

    def delete(self):
        chat_id = self._chat()
        if chat_id is None:
            return "nothing"
        self.chats.delete(chat_id)
        for entry in self.chats.chats[chat_id]["queue"]:
            entry["release"].set()

    def _turn(self):
        chat_id = self._chat()
        return chat_id if chat_id and any(
            e["status"] == "started" for e in self.chats.chats[chat_id]["queue"]) else None

    def finish(self, how="result"):
        """The chat's running turn ends: with a result, a question, an error, or nothing."""
        chat_id = self._turn()
        if chat_id is None:
            return "nothing"
        answer = None
        if how in ("result", "question"):
            name, field = ((tools.FINISH, "summary") if how == "result"
                           else (tools.ASK, "question"))
            answer = json.loads(tools.handle(
                name, {field: f"{how} {len(self.steps)}"}, home=self.world.home,
                chats=self.chats, conversation_id=chat_id, session_id=chat_id))["ok"]
        self.chats.finish(chat_id, "boom" if how == "error" else None)
        return answer

    def lose(self):
        """Hermes restarts under a running turn and no longer knows what became of it: that
        turn holds the chat's queue until a stop resolves it."""
        chat_id = self._turn()
        if chat_id is None:
            return "nothing"
        self._never()
        return self.chats.lose(chat_id)

    def type(self):
        """The person types into the chat in Desktop."""
        chat_id = self._chat()
        if chat_id is None:
            return "nothing"
        return self._typed(chat_id)["admission_id"]

    def _typed(self, chat_id):
        unit = self._new("desktop")
        text = self._wording(unit)
        self._took(unit, text)
        entry = self.chats.type(chat_id, text)
        if self.pressed is not None:
            self.pressed.add(entry["seq"])  # the person's own act after the stop, in Desktop
        return entry

    # -- The board and the person's decisions ---------------------------------------------

    def tick(self):
        """One pass of the workflows: a check-off in Reminders is read, then tasks start."""
        if self.checked:
            self._recognize()
        mode = self.first.pop(0) if self.first else "ok"
        self.chats.submit = "ok" if mode == "no-chat" else mode
        self.chats.fail_create = self.chats.fail_resume = mode == "no-chat"
        try:
            started = self.admission.admit()["started"]
        finally:
            self.chats.submit = "ok"
            self.chats.fail_create = self.chats.fail_resume = False
        if started:
            self.shut = None if self.shut == "pause" else self.shut
            self.pressed = None
            task = board.get_task(self.world.conn, self.task)
            self.limbo = (mode, task.current_run_id) if mode in ("late", "never") else None
        return f"started {len(started)}"

    def _card(self, act):
        unit = self._new("card")
        text = self._wording(unit)
        key = f"card-{self.count:04d}"
        try:
            with self.admission.serialized() as conn:
                return act(self._control(conn), key, text)
        finally:
            # The reply is written before the task is asked to go on: a refusal can leave it.
            if any(c.author == runner_module.REPLY + key
                   for c in board.list_comments(self.world.conn, self.task)):
                self._took(unit, text)

    def reply(self):
        """A reply on the card, and the task goes back to Hermes with it."""
        self._card(lambda control, key, text: control.comment(self.task, key, text))
        return self.resume()

    def changes(self):
        self._card(lambda control, key, text: control.request_changes(self.task, key, text))
        self.admission.ready(self.task)

    def again(self):
        with self.admission.serialized() as conn:
            self._control(conn).retry_result(self.task)
        self.admission.ready(self.task)

    def resume(self):
        with self.admission.serialized() as conn:
            self._control(conn).resume(self.task)
        self.admission.ready(self.task)

    def land(self):
        """Arm the next stop: as it begins, after its snapshot at the press, the gateway
        commits what it had not answered for and the person's Desktop message lands."""
        self.landing = True

    def _stopping(self, act, why):
        chat_id = self._chat()
        # A press on a stop already verified only reads that verdict again.
        if self.pressed is None or not self.world.control._workers_stopped(self.task):
            self.pressed = {e["seq"] for e in self._entries() if not chat_module.pending(e)}
        if self.landing and chat_id:
            def between():
                self.chats.commit_late()
                seq = self._typed(chat_id)["seq"]
                self.pressed.discard(seq)
                self.landed.add(seq)

            self.chats.on_clear = between
        self.landing = False
        try:
            answer = act()
        finally:
            self.chats.on_clear = None
        self.shut = why if self.shut != "done" else self.shut
        return f"verified {answer['worker_stop_verified']}"

    def pause(self):
        return self._stopping(lambda: self.admission.pause(self.task), "pause")

    def stop(self):
        def act():
            with self.admission.serialized() as conn:
                return self._control(conn).stop(self.task)

        return self._stopping(act, "stop")

    def accept(self, **how):
        with self.admission.serialized() as conn:
            done = self._control(conn).accept(self.task, **how)
        if done:
            self.shut = "done"
        return done

    def _recognize(self):
        """What both workflows do on a tick that finds the reminder checked off: a result is
        accepted, or waits for the chat; a follow-up the person typed is waited for."""
        with self.admission.serialized() as conn:
            recognized = self._control(conn).checked_off(self.task)
        if not recognized:
            self.shut = None if self.shut == "check-off" else self.shut  # no mark stands
            return "not for this state"
        self.shut = self.shut or "check-off"
        try:
            return self.accept(checked_off=True) if self._state() == "result" else "waits"
        except REFUSALS as refusal:
            return f"waits: {refusal}"

    def check_off(self):
        self.checked = True
        return self._recognize()

    def uncheck(self):
        self.checked = False
        with self.admission.serialized() as conn:
            self._control(conn).unchecked(self.task)
        self.shut = None if self.shut == "check-off" else self.shut

    # -- Steps -----------------------------------------------------------------------------

    def step(self, name, *args):
        before = {"shut": self.shut, "limbo": self._limbo(),
                  "sent": len(self.chats.steers) + len(self.chats.replaced),
                  "landing": self.landing}
        try:
            outcome = getattr(self, name)(*args)
        except REFUSALS as refusal:
            outcome = f"refused: {getattr(refusal, 'reason', None) or refusal}"
        if isinstance(outcome, dict):
            outcome = f"{outcome.get('state')} {outcome.get('can')}"
        self.steps.append((name, args, outcome))
        self._quiet()
        self._check(name, before)
        return outcome

    def run(self, steps):
        for name, *args in steps:
            self.step(name, *args)
        return self

    def _print(self):
        conn = self.world.conn
        task = board.get_task(conn, self.task)
        return json.dumps({
            "task": (task.status, task.block_kind, task.current_run_id, self._state()),
            "stop": self.world.control.stop_progress(self.task),
            "hermes": [(e["chat"][-1], e["text"][-24:].replace("\n", " "), e["status"],
                        e["outcome"]) for e in self._entries()],
            "runs": [(run.id, run.outcome, run.ended_at is not None, sorted(run.metadata or {}))
                     for run in board.list_runs(conn, self.task)]}, default=str)

    def _quiet(self):
        """Wait until nothing moves on its own: Hermes claimed what it would claim, a stop
        gave its verdict, and the attempt's watcher changed nothing for a while. So a walk is
        the same walk every time it is made."""
        deadline, last, same = time.monotonic() + 8, None, 0
        while time.monotonic() < deadline:
            busy = self.world.control.stop_progress(self.task) == "stopping"
            with self.chats.lock:
                for chat in self.chats.chats.values():
                    states = [entry["status"] for entry in chat["queue"]]
                    busy = busy or (not chat["deleted"] and not chat["hold"]
                                    and "queued" in states and "started" not in states
                                    and "unknown" not in states)
            now = None if busy else self._print()
            same = same + 1 if now is not None and now == last else 0
            if same >= 8:
                return
            last = now
            time.sleep(0.004)
        self.problems.append("the walk never came to rest")

    # -- The rules, after every step ------------------------------------------------------

    def _check(self, name, before):
        entries = self._entries()
        new = [e for e in entries if e["seq"] not in self.seen]
        self.seen |= {e["seq"] for e in entries}
        popup = [e for e in entries if e["request_id"].startswith(typed.PREFIX)]
        say = self.problems.append

        # Rule 1: a popup message is a message of its own, a card reply is in a board prompt.
        for entry in entries:
            for word in WORD.findall(entry["text"]):
                card = self.words[word]["kind"] == "card"
                if entry["typed"] and card:
                    say(f"rule 1: {word} is a reply on the card, and Hermes got it as a "
                        "message of its own")
                if not entry["typed"] and not card:
                    say(f"rule 1: {word} was sent as a message, and a board prompt carries it")
        self.own.add(board.get_task(self.world.conn, self.task).session_id)
        for entry in popup:
            if entry["chat"] not in self.own:
                say(f"rule 1: {entry['text'][-12:]!r} landed in {entry['chat']}, which is no "
                    "chat of the task")

        # Rule 2: nothing from the popup before Hermes shows the attempt's first prompt.
        sent = len(self.chats.steers) + len(self.chats.replaced) - before["sent"]
        fresh = [e for e in new if e["request_id"].startswith(typed.PREFIX)]
        if before["limbo"] and name in ("say", "replay", "edit", "steer") and (fresh or sent):
            say(f"rule 2: {name} put something in Hermes before it showed the attempt's "
                "first prompt")
        # Rule 3: one entry a request, and one live entry a message.
        requests = [e["request_id"] for e in popup]
        twice = sorted({r for r in requests if requests.count(r) > 1})
        if twice:
            say(f"rule 3: Hermes took {twice} more than once")
        for unit in self.units:
            live = [e for e in popup if typed.key_of(e["request_id"]) in unit["keys"]
                    and chat_module.fate(e) != "cancelled"]
            if len(live) > 1:
                say(f"rule 3: {unit['name']} is {len(live)} live prompts in Hermes")
        # Rule 4: nothing lands while a decision stands.
        if before["shut"] and name not in ("late", "type") and not before["landing"] \
                and (fresh or sent):
            say(f"rule 4: {name} put something in Hermes while {before['shut']} stood")

        # A stop the board calls verified: nothing that was not over at the press ran.
        if self.pressed is not None and self.world.control._workers_stopped(self.task):
            for entry in entries:
                if entry["seq"] not in self.pressed and chat_module.claimed(entry) \
                        and (not entry["typed"] or entry in popup or entry["seq"] in self.landed) \
                        and chat_module.fate(entry) in ("started", "completed", "failed",
                                                        "steered", "steering"):
                    say(f"stop: the board calls it verified, and {entry['text'][-12:]!r} "
                        f"({chat_module.fate(entry)}) was not over when it was asked for")
        if self.problems:
            raise Broken(self.report())

    def report(self):
        lines = [f"seed {self.seed}" if self.seed is not None else "a scripted walk"]
        lines += [f"  {n + 1:>3}. {name}{args if args else ''} -> {outcome}"
                  for n, (name, args, outcome) in enumerate(self.steps)]
        return "\n".join([*lines, *self.problems, self._print()])

    # -- A walk from a seed ---------------------------------------------------------------

    def wander(self, steps):
        """``steps`` operations drawn from the seed. Any operation can come at any time; the
        ones that mean something where the task is now come more often."""
        rng = random.Random(self.seed)
        answers = [("hermes", "answer", mode) for mode in ANSWER]
        stops = [("land",)] * 3 + [("lose",), ("down",)]
        # What can go wrong around each operation.
        faults = {"tick": [("hermes", "first", mode) for mode in FIRST],
                  "say": answers, "replay": answers, "pause": stops, "stop": stops}
        anytime = [
            ("say",), ("tick",), ("replay", None), ("late",), ("up",), ("restart",), ("pause",),
            ("stop",), ("resume",), ("accept",), ("changes",), ("again",), ("reply",),
            ("check_off",), ("uncheck",), ("type",), ("delete",), ("finish", "result")]
        likely = {
            "ready": [("say",)] * 2 + [("tick",)] * 5 + [("pause",)],
            "active": [("say",)] * 4 + [("finish", "result")] * 5 + [("tick",)] * 3
            + [("finish", how) for how in ("question", "error", "end")]
            + [("type",), ("pause",), ("pause",), ("stop",), ("restart",), ("check_off",),
               ("delete",), ("lose",), ("late",), ("late",)],
            "result": [("say",)] * 3 + [("tick",)] * 3 + [("type",)] * 2
            + [("accept",), ("changes",), ("changes",), ("changes",), ("check_off",),
               ("delete",), ("pause",), ("again",), ("uncheck",), ("stop",)],
            "question": [("reply",)] * 4 + [("say",), ("type",), ("tick",), ("pause",)],
            "failed": [("resume",)] * 5 + [("tick",)] * 2 + [("say",), ("replay", None)],
            "paused": [("resume",)] * 5 + [("tick",)] * 2 + [("say",), ("replay", None)],
            "stopped": [("replay", None), ("say",), ("tick",), ("resume",)],
            "done": [("replay", None), ("say",), ("tick",)],
        }
        for _ in range(steps):
            task = board.get_task(self.world.conn, self.task)
            state = self._state()
            # Waiting for its start (parked for a free slot reads paused), or its chat is not
            # bound yet: what is likely is that it starts.
            if task.status in ("ready", "todo") or self.admission._parked(self.world.conn, task) \
                    or (task.status == "running" and not task.session_id):
                state = "ready"
            moves = anytime + likely.get(state, []) * 3
            for control in sorted({c for row in self._rows() for c in row["can"]}):
                moves = moves + [(control, None)] * 5
            if self.chats.down:
                moves = moves + [("up",)] * 12
            if self.checked:
                moves = moves + [("tick",)] * 6 + [("uncheck",)] * 2
            name, *args = moves[rng.randrange(len(moves))]
            around = faults.get(name)
            if around and rng.random() < 0.4:  # something goes wrong around it
                self.step(*around[rng.randrange(len(around))])
            self.step(name, *[rng.randrange(8) if arg is None else arg for arg in args])
        self.step("up")
        return self
